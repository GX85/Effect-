/**
 * Effect Server: the studio's backend, self-hostable with `docker compose up`.
 * Projects live as real folders under DATA_DIR/projects; each has one agent session
 * shared by every open tab over WebSocket.
 *
 * People: the server owner signs in with EFFECT_TOKEN; anyone else signs up with an email and
 * a password (unless EFFECT_SIGNUP=closed). Each person has their own projects, keys,
 * connectors and limits; a project can be shared with others as editor or viewer, or by a
 * read-only link.
 */
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { serve, upgradeWebSocket } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative, resolve, sep } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Session } from '../engine/agent.ts';
import { lineup, findModel } from '../engine/models.ts';
import { PROVIDERS, activeCooldowns, isConfigured, shortRef, usableRefs, type ContentPart } from '../engine/providers.ts';
import { McpHub, type McpServerConfig } from '../engine/mcp.ts';
import { inside, walk, type AgentEvent, type ExecPolicy } from '../engine/tools.ts';
import { AccountError, Accounts, LIMITS, type User } from './accounts.ts';
import { SANDBOX, execFor } from './sandbox.ts';

const VERSION = '2.1.0';
const STARTED_AT = Date.now();
const PORT = Number(process.env.PORT || 8787);
const DATA = resolve(process.env.DATA_DIR || './data');
const PROJECTS = join(DATA, 'projects');
const META = join(DATA, 'meta');
const STATIC = resolve(process.env.EFFECT_STATIC || './dist/client');
const PREVIEW_PORTS = process.env.EFFECT_PREVIEW_PORTS || '5100-5110';
const SIGNUP_OPEN = process.env.EFFECT_SIGNUP !== 'closed';
/** Off by default: other people bring their own (free) keys instead of spending the owner's. */
const SHARE_KEYS = process.env.EFFECT_SHARE_KEYS === '1';
for (const d of [PROJECTS, join(META, 'sessions')]) mkdirSync(d, { recursive: true });

const accounts = new Accounts(META);
const OWNER = () => accounts.get('owner')!;

class HttpError extends Error {
  status: 400 | 401 | 403 | 404 | 413 | 429;
  constructor(status: 400 | 401 | 403 | 404 | 413 | 429, message: string) {
    super(message);
    this.status = status;
  }
}

// ── settings & keys, per person ─────────────────────────────────────────────
type Settings = { keys: Record<string, string>; mcpServers: Record<string, McpServerConfig> };
const SETTINGS_FILE = join(META, 'settings.json');
const settingsCache = new Map<string, Settings>();
function settingsOf(uid: string): Settings {
  let s = settingsCache.get(uid);
  if (!s) settingsCache.set(uid, (s = accounts.settings<Settings>(uid, SETTINGS_FILE)));
  return s;
}
const KEY_NAMES = PROVIDERS.map((p) => p.key).filter(Boolean) as string[];
const URL_NAMES = ['OLLAMA_URL', 'OPENAI_COMPAT_URL'];
const SECRET_ENV = new Set([...KEY_NAMES, 'OPENAI_COMPAT_KEY', 'EFFECT_TOKEN', 'EFFECT_SECRET']);

/** What the model router sees for one person. The owner's own keys never override the
 *  operator's environment; other people get the operator's keys only with EFFECT_SHARE_KEYS=1. */
function envFor(uid: string): Record<string, string> {
  const mine = settingsOf(uid).keys;
  const fromEnv = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v && (uid === 'owner' || SHARE_KEYS || !SECRET_ENV.has(k)))) as Record<string, string>;
  return uid === 'owner' ? { ...mine, ...fromEnv } : { ...fromEnv, ...mine };
}
const keyFromEnv = (uid: string, k: string) => Boolean(process.env[k]) && (uid === 'owner' || SHARE_KEYS || !SECRET_ENV.has(k));

// ── owner token ─────────────────────────────────────────────────────────────
const TOKEN_FILE = join(META, 'token');
const TOKEN =
  process.env.EFFECT_TOKEN ||
  (existsSync(TOKEN_FILE)
    ? readFileSync(TOKEN_FILE, 'utf8').trim()
    : (() => {
        const t = randomBytes(18).toString('base64url');
        writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
        return t;
      })());

function tokenOk(t: string | undefined | null): boolean {
  if (!t) return false;
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function sameOrigin(c: Context): boolean {
  const origin = c.req.header('origin');
  const host = c.req.header('host');
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

/** Who is asking. A bearer (or ?token=) is the owner token or a sign-in session. A cookie is
 *  sent by the browser on its own, so it only counts for reads (CORS keeps their responses
 *  private) and, for changes and sockets, only from the studio's own origin. */
function identify(c: Context): User | null {
  const h = c.req.header('authorization');
  const bearer = h?.startsWith('Bearer ') ? h.slice(7) : c.req.query('token');
  if (bearer) return tokenOk(bearer) ? OWNER() : accounts.sessionUser(bearer);
  const user = accounts.sessionUser(getCookie(c, 'effect_session')) ?? (tokenOk(getCookie(c, 'effect_token')) ? OWNER() : null);
  if (!user) return null;
  if (c.req.method === 'GET' && c.req.header('upgrade')?.toLowerCase() !== 'websocket') return user;
  return sameOrigin(c) ? user : null;
}

function signIn(c: Context, user: User) {
  const token = accounts.startSession(user.id);
  const https = c.req.header('x-forwarded-proto') === 'https' || c.req.url.startsWith('https:');
  setCookie(c, 'effect_session', token, { httpOnly: true, sameSite: 'Lax', path: '/', secure: https, maxAge: 30 * 24 * 3600 });
  return token;
}

/** Sign-in attempts per address: 20 per 10 minutes. */
const attempts = new Map<string, { n: number; reset: number }>();
function throttle(c: Context) {
  const ip = c.req.header('x-forwarded-for')?.split(',')[0].trim() || 'local';
  const now = Date.now();
  const a = attempts.get(ip);
  if (!a || a.reset < now) attempts.set(ip, { n: 1, reset: now + 600_000 });
  else if (++a.n > 20) throw new HttpError(429, 'Слишком много попыток входа. Подождите 10 минут.');
}

/** Unguessable per-project path segment for previews, so they need no cookie. */
function previewKey(id: string): string {
  return createHmac('sha256', TOKEN).update('preview:' + id).digest('base64url').slice(0, 22);
}

// ── projects ────────────────────────────────────────────────────────────────
type Access = 'owner' | 'editor' | 'viewer';
type Project = { id: string; name: string; created: number; updated: number; repo?: string; owner?: string; members?: Record<string, 'editor' | 'viewer'>; share?: string };
const PROJECTS_FILE = join(META, 'projects.json');
let projects: Project[] = existsSync(PROJECTS_FILE) ? JSON.parse(readFileSync(PROJECTS_FILE, 'utf8')) : [];
const saveProjects = () => writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2));
const projectDir = (id: string) => join(PROJECTS, id);
const findProject = (id: string) => projects.find((p) => p.id === id);
/** Projects made before accounts belong to the server owner. */
const ownerOf = (p: Project) => p.owner ?? 'owner';
const RANK: Record<Access, number> = { viewer: 1, editor: 2, owner: 3 };
function roleIn(u: User, p: Project): Access | null {
  if (ownerOf(p) === u.id) return 'owner';
  return p.members?.[u.id] ?? null;
}
const touch = (id: string) => {
  const p = findProject(id);
  if (p) {
    p.updated = Date.now();
    saveProjects();
  }
};

/** The project in the route, if the person has at least `need` on it. */
function projectFor(c: Context, need: Access): { user: User; p: Project; role: Access } {
  const user = c.get('user') as User;
  const p = findProject(c.req.param('id') ?? '');
  const role = p ? roleIn(user, p) : null;
  if (!p || !role) throw new HttpError(404, 'Нет проекта');
  if (RANK[role] < RANK[need]) throw new HttpError(403, need === 'owner' ? 'Это может только владелец проекта' : 'У вас доступ только для просмотра');
  return { user, p, role };
}

function safePath(id: string, p: string): string {
  return p === '' ? projectDir(id) : inside(projectDir(id), p);
}

// ── limits ──────────────────────────────────────────────────────────────────
const diskCache = new Map<string, { mb: number; at: number }>();
function diskMb(uid: string, fresh = false): number {
  const hit = diskCache.get(uid);
  if (!fresh && hit && Date.now() - hit.at < 30_000) return hit.mb;
  const dirs = projects.filter((p) => ownerOf(p) === uid).map((p) => projectDir(p.id)).filter(existsSync);
  let kb = 0;
  if (dirs.length) {
    const r = spawnSync('du', ['-sk', '-c', ...dirs], { encoding: 'utf8' });
    kb = Number(r.stdout.trim().split('\n').pop()?.split('\t')[0]) || 0;
  }
  const mb = Math.round(kb / 1024);
  diskCache.set(uid, { mb, at: Date.now() });
  return mb;
}
function checkDisk(uid: string) {
  if (uid === 'owner') return;
  if (diskMb(uid) >= LIMITS.diskMb) throw new HttpError(413, `Место закончилось: ${LIMITS.diskMb} МБ на все проекты. Удалите ненужные проекты или файлы.`);
}

// ── connectors, per person ──────────────────────────────────────────────────
const hubs = new Map<string, McpHub>();
function hubFor(uid: string): McpHub {
  let h = hubs.get(uid);
  if (!h) {
    hubs.set(uid, (h = new McpHub()));
    h.connectAll(settingsOf(uid).mcpServers).catch((e) => console.error('MCP:', e));
  }
  return h;
}
async function reconnectMcp(uid: string) {
  const h = hubFor(uid);
  await h.close();
  await h.connectAll(settingsOf(uid).mcpServers);
}
hubFor('owner');

// ── agent sessions ──────────────────────────────────────────────────────────
type Live = { session: Session; sockets: Set<{ send: (s: string) => void }>; transcript: AgentEvent[]; actor: User | null };
const live = new Map<string, Live>();
/** An Effect model id, or a raw "provider:model" ref for power users. */
const validModel = (m: unknown): m is string => typeof m === 'string' && (Boolean(findModel(m)) || /^[a-z]+:[\w./:@-]+$/.test(m));
const sessionFile = (id: string) => join(META, 'sessions', id + '.json');

const EXTRA = `Server notes: this project is served by Effect Server. Static files of the project (index.html, or dist/ after a build) are previewed automatically. Dev servers must listen on 0.0.0.0 and use a port from ${PREVIEW_PORTS} (e.g. \`npm run dev -- --host 0.0.0.0 --port 5100\`); the person opens them from the preview panel.`;

function liveFor(p: Project): Live {
  const id = p.id;
  let l = live.get(id);
  if (l) return l;
  // The project's owner pays for it: their keys and their connectors.
  const session = new Session({ root: projectDir(id), env: envFor(ownerOf(p)), mcp: hubFor(ownerOf(p)), extraPrompt: EXTRA });
  let transcript: AgentEvent[] = [];
  if (existsSync(sessionFile(id))) {
    const saved = JSON.parse(readFileSync(sessionFile(id), 'utf8'));
    session.load(saved.state ?? {});
    transcript = saved.transcript ?? [];
  }
  l = { session, sockets: new Set(), transcript, actor: null };
  const lv = l;
  session.onEvent = (e) => {
    record(lv.transcript, e);
    const msg = JSON.stringify(e);
    for (const s of lv.sockets) s.send(msg);
    if (e.type === 'tool_start' && lv.actor) accounts.audit(id, lv.actor, 'tool:' + String(e.name), JSON.stringify(e.args ?? {}));
    if (e.type === 'turn_end') persist(id);
  };
  live.set(id, l);
  return l;
}

/** Keeps a replayable transcript: streamed deltas are merged into whole messages. */
function record(t: AgentEvent[], e: AgentEvent) {
  const last = t[t.length - 1];
  if (e.type === 'text' || e.type === 'reasoning') {
    const kind = e.type === 'text' ? 'assistant' : 'thinking';
    if (last?.type === kind) last.text = String(last.text) + e.delta;
    else t.push({ type: kind, text: String(e.delta) });
    return;
  }
  if (e.type === 'text_reset') {
    if (last?.type === 'assistant') t.pop();
    return;
  }
  if (e.type === 'message_end' || e.type === 'model' || e.type === 'process') return;
  t.push(e);
  if (t.length > 4000) t.splice(0, t.length - 4000);
}

function persist(id: string) {
  const l = live.get(id);
  if (!l) return;
  writeFileSync(sessionFile(id), JSON.stringify({ state: l.session.state(), transcript: l.transcript }));
  touch(id);
}

function transcriptOf(p: Project): AgentEvent[] {
  const l = live.get(p.id);
  if (l) return l.transcript;
  if (!existsSync(sessionFile(p.id))) return [];
  return JSON.parse(readFileSync(sessionFile(p.id), 'utf8')).transcript ?? [];
}

async function dropProject(p: Project) {
  const l = live.get(p.id);
  l?.session.stop();
  for (const proc of l?.session.processes.values() ?? []) proc.child.kill('SIGTERM');
  live.delete(p.id);
  projects = projects.filter((x) => x.id !== p.id);
  saveProjects();
  await fs.rm(projectDir(p.id), { recursive: true, force: true });
  await fs.rm(sessionFile(p.id), { force: true });
  accounts.dropAudit(p.id);
}

// ── terminal ────────────────────────────────────────────────────────────────
const PTY_HELPER = fileURLToPath(new URL('./shell-pty.py', import.meta.url));
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

/** A login shell on a real pseudo-terminal, under the person's exec policy. With python3
 *  the helper also resizes it silently (fd 3); otherwise `script` gives a fixed-size pty. */
function spawnShell(cwd: string, exec: ExecPolicy): ChildProcess {
  const env = { ...(exec.env ?? process.env), TERM: 'xterm-256color', COLUMNS: '120', LINES: '30' };
  const argv = HAS_PYTHON ? ['python3', '-I', '-u', PTY_HELPER] : ['script', '-qfc', 'bash -l', '/dev/null'];
  const [cmd, ...args] = exec.wrap ? exec.wrap(argv, cwd) : argv;
  return spawn(cmd, args, { cwd, env: env as unknown as NodeJS.ProcessEnv, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
}

function resizeShell(sh: ChildProcess, cols: number, rows: number) {
  const ctrl = sh.stdio[3] as NodeJS.WritableStream | null | undefined;
  if (ctrl) ctrl.write(`${cols} ${rows}\n`);
}

// ── app ─────────────────────────────────────────────────────────────────────
const app = new Hono<{ Variables: { user: User } }>();
// Other origins (a studio hosted elsewhere) authenticate with a bearer token, never with cookies.
app.use('/api/*', cors({ origin: '*', allowHeaders: ['authorization', 'content-type'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }));

app.onError((err, c) => {
  if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
  if (err instanceof AccountError) return c.json({ error: err.message }, 400);
  console.error(err);
  return c.json({ error: 'Внутренняя ошибка сервера' }, 500);
});

const body = async <T>(c: Context): Promise<Partial<T>> => (await c.req.json<T>().catch(() => ({}))) as Partial<T>;

// Public routes: health, sign-in and read-only shared projects.
app.get('/api/health', (c) => c.json({ ok: true, version: VERSION }));
app.get('/api/auth/config', (c) => c.json({ signup: SIGNUP_OPEN, sandbox: SANDBOX }));

app.post('/api/login', async (c) => {
  throttle(c);
  const { token } = await body<{ token: string }>(c);
  if (!tokenOk(token)) return c.json({ error: 'Неверный токен' }, 401);
  signIn(c, OWNER());
  return c.json({ ok: true });
});

app.post('/api/auth/signup', async (c) => {
  throttle(c);
  if (!SIGNUP_OPEN) throw new HttpError(403, 'Регистрация на этом сервере закрыта. Попросите владельца.');
  const b = await body<{ email: string; password: string; name: string }>(c);
  const user = accounts.signup(b.email ?? '', b.password ?? '', b.name);
  return c.json({ user: Accounts.public(user), token: signIn(c, user) });
});

app.post('/api/auth/login', async (c) => {
  throttle(c);
  const b = await body<{ email: string; password: string }>(c);
  const user = accounts.checkPassword(b.email ?? '', b.password ?? '');
  if (!user) return c.json({ error: 'Неверная почта или пароль' }, 401);
  return c.json({ user: Accounts.public(user), token: signIn(c, user) });
});

app.post('/api/auth/logout', (c) => {
  const h = c.req.header('authorization');
  accounts.endSession(h?.startsWith('Bearer ') ? h.slice(7) : getCookie(c, 'effect_session'));
  deleteCookie(c, 'effect_session', { path: '/' });
  deleteCookie(c, 'effect_token', { path: '/' });
  return c.json({ ok: true });
});

const sharedProject = (key: string) => {
  const p = key.length >= 20 ? projects.find((x) => x.share === key) : undefined;
  if (!p) throw new HttpError(404, 'Ссылка не найдена или её отключили');
  return p;
};
app.get('/api/shared/:key', (c) => {
  const p = sharedProject(c.req.param('key'));
  return c.json({ id: p.id, name: p.name, updated: p.updated, preview: `/p/${p.id}/${previewKey(p.id)}/`, transcript: transcriptOf(p) });
});
app.get('/api/shared/:key/tree', async (c) => c.json(await treeOf(sharedProject(c.req.param('key')).id)));
app.get('/api/shared/:key/file', async (c) => readFileRoute(c, sharedProject(c.req.param('key')).id));

app.use('/api/*', async (c, next) => {
  const user = identify(c);
  if (!user) return c.json({ error: 'Нужно войти', auth: false }, 401);
  c.set('user', user);
  return next();
});

app.get('/api/me', (c) => {
  const u = c.get('user');
  const owner = u.role === 'owner';
  return c.json({
    user: Accounts.public(u),
    limits: owner ? null : LIMITS,
    usage: { turnsToday: accounts.turnsToday(u.id), diskMb: diskMb(u.id), projects: projects.filter((p) => ownerOf(p) === u.id).length },
    sandbox: SANDBOX,
    commands: owner || SANDBOX,
    signup: SIGNUP_OPEN,
  });
});

app.delete('/api/account', async (c) => {
  const u = c.get('user');
  if (u.role === 'owner') throw new HttpError(400, 'Аккаунт владельца сервера удалить нельзя');
  const { password } = await body<{ password: string }>(c);
  if (!accounts.checkPassword(u.email ?? '', password ?? '')) throw new HttpError(403, 'Неверный пароль');
  for (const p of projects.filter((x) => ownerOf(x) === u.id)) await dropProject(p);
  for (const p of projects) if (p.members?.[u.id]) delete p.members[u.id];
  saveProjects();
  await hubs.get(u.id)?.close();
  hubs.delete(u.id);
  settingsCache.delete(u.id);
  accounts.remove(u.id);
  deleteCookie(c, 'effect_session', { path: '/' });
  return c.json({ ok: true });
});

/** Everything of one person: their projects' files and an account.json (keys left out). */
app.get('/api/account/export', (c) => {
  const u = c.get('user');
  const mine = projects.filter((p) => ownerOf(p) === u.id);
  const tmp = mkdtempSync(join(tmpdir(), 'effect-export-'));
  const s = settingsOf(u.id);
  const info = { user: Accounts.public(u), exportedAt: new Date().toISOString(), projects: mine, settings: { keys: Object.keys(s.keys), mcpServers: s.mcpServers }, note: 'Ключи провайдеров не выгружаются: здесь только их названия.' };
  writeFileSync(join(tmp, 'account.json'), JSON.stringify(info, null, 2));
  const tar = spawn('tar', ['-czf', '-', '--exclude=node_modules', '--exclude=.git', '-C', tmp, 'account.json', '-C', PROJECTS, ...mine.map((p) => p.id).filter((id) => existsSync(projectDir(id)))]);
  tar.on('close', () => rmSync(tmp, { recursive: true, force: true }));
  return new Response(Readable.toWeb(tar.stdout) as ReadableStream, { headers: { 'content-type': 'application/gzip', 'content-disposition': 'attachment; filename="effect-account.tar.gz"' } });
});

app.get('/api/status', (c) => {
  const u = c.get('user');
  const e = envFor(u.id);
  const paused = new Map(activeCooldowns().map((x) => [x.ref, x]));
  return c.json({
    version: VERSION,
    startedAt: STARTED_AT,
    memoryMb: Math.round(process.memoryUsage().rss / 1048576),
    // Each model's configured routes, in try order, with any pause after a limit or an error.
    models: lineup(e).map((m) => ({
      id: m.id,
      name: m.name,
      tag: m.tag,
      blurb: m.blurb,
      free: m.free,
      caps: m.caps,
      available: usableRefs(m.id, e).length > 0,
      routes: usableRefs(m.id, e).map((ref) => ({ ref: shortRef(ref), provider: ref.slice(0, ref.indexOf(':')), pausedUntil: paused.get(ref)?.until ?? null, pausedStatus: paused.get(ref)?.status ?? null })),
    })),
    providers: PROVIDERS.map((p) => ({ id: p.id, name: p.name, key: p.key, configured: isConfigured(p, e), fromEnv: Boolean(p.key && keyFromEnv(u.id, p.key)) })),
    mcp: hubFor(u.id).status(),
    previewPorts: PREVIEW_PORTS,
    sandbox: SANDBOX,
  });
});

app.get('/api/settings', (c) => {
  const u = c.get('user');
  const s = settingsOf(u.id);
  return c.json({
    keys: Object.fromEntries([...KEY_NAMES, ...URL_NAMES].map((k) => [k, s.keys[k] ? (URL_NAMES.includes(k) ? s.keys[k] : '••••' + s.keys[k].slice(-4)) : keyFromEnv(u.id, k) ? '(из окружения)' : ''])),
    mcpServers: s.mcpServers,
    localConnectors: u.role === 'owner',
  });
});

app.put('/api/settings', async (c) => {
  const u = c.get('user');
  const b = await body<{ keys: Record<string, string>; mcpServers: Record<string, McpServerConfig> }>(c);
  const s = settingsOf(u.id);
  if (b.keys) {
    for (const [k, v] of Object.entries(b.keys)) {
      if (![...KEY_NAMES, ...URL_NAMES].includes(k) || typeof v !== 'string') continue;
      if (v === '') delete s.keys[k];
      else if (!v.startsWith('••••')) s.keys[k] = v.trim();
    }
  }
  if (b.mcpServers) {
    // A local connector is a command on this server: only its owner may start one.
    if (u.role !== 'owner' && Object.values(b.mcpServers).some((m) => m && (m as McpServerConfig).command)) {
      throw new HttpError(403, 'Локальные коннекторы (command) может добавлять только владелец сервера. Подключите коннектор по адресу (url).');
    }
    s.mcpServers = b.mcpServers;
  }
  accounts.saveSettings(u.id, s, SETTINGS_FILE);
  for (const [id, l] of live) {
    const p = findProject(id);
    if (p && ownerOf(p) === u.id) l.session.setEnv(envFor(u.id));
  }
  if (b.mcpServers) await reconnectMcp(u.id);
  return c.json({ ok: true, mcp: hubFor(u.id).status() });
});

app.get('/api/projects', (c) => {
  const u = c.get('user');
  return c.json(
    projects
      .map((p) => ({ p, role: roleIn(u, p) }))
      .filter((x) => x.role)
      .sort((a, b) => b.p.updated - a.p.updated)
      .map(({ p, role }) => ({ id: p.id, name: p.name, created: p.created, updated: p.updated, repo: p.repo, role, shared: Boolean(p.share), running: live.get(p.id)?.session.running ?? false })),
  );
});

app.post('/api/projects', async (c) => {
  const u = c.get('user');
  if (u.role !== 'owner') {
    if (projects.filter((p) => ownerOf(p) === u.id).length >= LIMITS.projects) throw new HttpError(400, `Лимит проектов: ${LIMITS.projects}. Удалите ненужные.`);
    checkDisk(u.id);
  }
  const b = await body<{ name: string; repo: string }>(c);
  const id = Date.now().toString(36) + randomBytes(3).toString('hex');
  const dir = projectDir(id);
  if (b.repo) {
    // Only the owner may clone over SSH: that would use the server's own SSH keys.
    const pattern = u.role === 'owner' ? /^(https:\/\/|git@)[\w.@:/~-]+$/ : /^https:\/\/[\w.@:/~-]+$/;
    if (!pattern.test(b.repo)) return c.json({ error: u.role === 'owner' ? 'Неверный адрес репозитория' : 'Нужен адрес репозитория https://…' }, 400);
    const ok = await new Promise<{ code: number | null; out: string }>((done) => {
      const p = spawn('git', ['-c', 'protocol.file.allow=never', 'clone', '--depth', '50', b.repo!, dir], { env: { PATH: process.env.PATH, HOME: tmpdir(), GIT_TERMINAL_PROMPT: '0' } as unknown as NodeJS.ProcessEnv });
      let out = '';
      p.stderr.on('data', (x) => (out += x));
      p.on('close', (code) => done({ code, out }));
    });
    if (ok.code !== 0) return c.json({ error: 'git clone не удался: ' + ok.out.slice(-400) }, 400);
  } else mkdirSync(dir, { recursive: true });
  const name = (b.name || (b.repo ? b.repo.split('/').pop()!.replace(/\.git$/, '') : 'Новый проект')).slice(0, 80);
  const p: Project = { id, name, created: Date.now(), updated: Date.now(), repo: b.repo, owner: u.id };
  projects.push(p);
  saveProjects();
  accounts.audit(id, u, 'create', b.repo);
  return c.json({ id, name, created: p.created, updated: p.updated, repo: p.repo, role: 'owner' });
});

app.patch('/api/projects/:id', async (c) => {
  const { user, p } = projectFor(c, 'editor');
  const { name } = await body<{ name: string }>(c);
  if (name) {
    p.name = String(name).slice(0, 80);
    accounts.audit(p.id, user, 'rename', p.name);
  }
  saveProjects();
  return c.json({ id: p.id, name: p.name });
});

app.delete('/api/projects/:id', async (c) => {
  const { p } = projectFor(c, 'owner');
  await dropProject(p);
  return c.json({ ok: true });
});

async function treeOf(id: string) {
  const root = projectDir(id);
  const files: { path: string; dir: boolean }[] = [];
  for await (const e of walk(root)) {
    files.push({ path: relative(root, e.abs).split(sep).join('/'), dir: e.dir });
    if (files.length >= 3000) break;
  }
  return files;
}
async function readFileRoute(c: Context, id: string) {
  try {
    const abs = safePath(id, c.req.query('path') ?? '');
    const st = await fs.stat(abs);
    if (st.size > 2_000_000) return c.json({ error: 'Файл слишком большой для редактора' }, 413);
    return c.json({ content: await fs.readFile(abs, 'utf8') });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 404);
  }
}

app.get('/api/projects/:id/tree', async (c) => c.json(await treeOf(projectFor(c, 'viewer').p.id)));
app.get('/api/projects/:id/file', async (c) => readFileRoute(c, projectFor(c, 'viewer').p.id));

app.put('/api/projects/:id/file', async (c) => {
  const { user, p } = projectFor(c, 'editor');
  checkDisk(ownerOf(p));
  const { path, content } = await body<{ path: string; content: string }>(c);
  let abs: string;
  try {
    abs = safePath(p.id, String(path ?? ''));
  } catch (e) {
    throw new HttpError(400, (e as Error).message);
  }
  await fs.mkdir(resolve(abs, '..'), { recursive: true });
  await fs.writeFile(abs, String(content ?? ''));
  touch(p.id);
  accounts.audit(p.id, user, 'edit', path);
  return c.json({ ok: true });
});

app.get('/api/projects/:id/session', (c) => {
  const { p, role } = projectFor(c, 'viewer');
  const l = liveFor(p);
  return c.json({ preview: `/p/${p.id}/${previewKey(p.id)}/`, role, transcript: l.transcript, running: l.session.running, mode: l.session.mode, model: l.session.model, usage: l.session.usage, processes: [...l.session.processes.values()].map((x) => ({ id: x.id, command: x.command, running: x.exit === null })) });
});

app.get('/api/projects/:id/archive', (c) => {
  const { p } = projectFor(c, 'viewer');
  const tar = spawn('tar', ['-czf', '-', '--exclude=node_modules', '--exclude=.git', '--exclude=.effect', '-C', projectDir(p.id), '.']);
  return new Response(Readable.toWeb(tar.stdout) as ReadableStream, { headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${encodeURIComponent(p.name)}.tar.gz"` } });
});

// Sharing: members and a read-only link.
app.get('/api/projects/:id/members', (c) => {
  const { p } = projectFor(c, 'viewer');
  const owner = accounts.get(ownerOf(p));
  const list = [{ id: ownerOf(p), email: owner?.email ?? null, name: owner?.name ?? '—', role: 'owner' as Access }];
  for (const [uid, role] of Object.entries(p.members ?? {})) {
    const m = accounts.get(uid);
    if (m) list.push({ id: uid, email: m.email, name: m.name, role });
  }
  return c.json({ members: list, share: p.share ?? null });
});

app.post('/api/projects/:id/members', async (c) => {
  const { user, p } = projectFor(c, 'owner');
  const b = await body<{ email: string; role: 'editor' | 'viewer' }>(c);
  const role = b.role === 'viewer' ? 'viewer' : 'editor';
  const m = accounts.byEmail(String(b.email ?? ''));
  if (!m) throw new HttpError(404, 'Человек с такой почтой не зарегистрирован на этом сервере');
  if (m.id === ownerOf(p)) throw new HttpError(400, 'Это владелец проекта');
  p.members = { ...(p.members ?? {}), [m.id]: role };
  saveProjects();
  accounts.audit(p.id, user, 'member', `${m.email}: ${role}`);
  return c.json({ ok: true });
});

app.delete('/api/projects/:id/members/:uid', (c) => {
  const user = c.get('user');
  const uid = c.req.param('uid');
  // The owner removes anyone; a member may leave.
  const { p } = projectFor(c, uid === user.id ? 'viewer' : 'owner');
  if (p.members?.[uid]) {
    delete p.members[uid];
    saveProjects();
    accounts.audit(p.id, user, 'member-removed', accounts.get(uid)?.email ?? uid);
  }
  return c.json({ ok: true });
});

app.post('/api/projects/:id/share', (c) => {
  const { user, p } = projectFor(c, 'owner');
  if (!p.share) {
    p.share = randomBytes(18).toString('base64url');
    saveProjects();
    accounts.audit(p.id, user, 'share-on');
  }
  return c.json({ key: p.share });
});

app.delete('/api/projects/:id/share', (c) => {
  const { user, p } = projectFor(c, 'owner');
  delete p.share;
  saveProjects();
  accounts.audit(p.id, user, 'share-off');
  return c.json({ ok: true });
});

app.get('/api/projects/:id/audit', (c) => c.json(accounts.auditLog(projectFor(c, 'viewer').p.id)));

// Agent session socket.
app.get(
  '/api/projects/:id/agent',
  upgradeWebSocket((c) => {
    const id = c.req.param('id')!;
    const user = c.get('user') as User;
    let l: Live | null = null;
    let sock: { send: (s: string) => void } | null = null;
    return {
      onOpen(_e, ws) {
        const p = findProject(id);
        if (!p || !roleIn(user, p)) return ws.close(4404, 'no project');
        l = liveFor(p);
        sock = { send: (s) => ws.send(s) };
        l.sockets.add(sock);
        ws.send(JSON.stringify({ type: 'hello', running: l.session.running, mode: l.session.mode, model: l.session.model, role: roleIn(user, p) }));
      },
      async onMessage(e, ws) {
        const p = findProject(id);
        if (!l || !p) return;
        let m: any;
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        const role = roleIn(user, p);
        if (!role || role === 'viewer') return ws.send(JSON.stringify({ type: 'error', message: 'У вас доступ только для просмотра.' }));
        const s = l.session;
        const broadcast = (ev: AgentEvent) => {
          record(l!.transcript, ev);
          for (const x of l!.sockets) x.send(JSON.stringify(ev));
        };
        /** A turn runs with the rights of whoever started it. */
        const startTurn = () => {
          if (user.role !== 'owner') checkDisk(ownerOf(p));
          accounts.spendTurn(user);
          l!.actor = user;
          s.setExec(execFor(user, projectDir(id), DATA));
        };
        try {
          if (m.type === 'stop') {
            s.stop();
            accounts.audit(id, user, 'stop');
          } else if (m.type === 'set') {
            if (m.mode === 'plan' || m.mode === 'act') s.mode = m.mode;
            if (validModel(m.model)) s.model = m.model;
            broadcast({ type: 'settings', mode: s.mode, model: s.model });
          } else if (s.running) ws.send(JSON.stringify({ type: 'error', message: 'Агент уже работает. Остановите его или дождитесь конца.' }));
          else if (m.type === 'send') {
            const text = String(m.text ?? '').slice(0, 200_000);
            const images: string[] = Array.isArray(m.images) ? m.images.filter((u: unknown) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 6) : [];
            const content: string | ContentPart[] = images.length ? [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] : text;
            startTurn();
            accounts.audit(id, user, 'send', text);
            broadcast({ type: 'user', text, images: images.length, by: user.email ?? user.name });
            await s.send(content, { mode: m.mode === 'plan' || m.mode === 'act' ? m.mode : undefined, model: validModel(m.model) ? m.model : undefined });
          } else if (m.type === 'approve_plan') {
            startTurn();
            accounts.audit(id, user, 'approve', m.note);
            broadcast({ type: 'user', text: m.note ? `План одобрен. ${m.note}` : 'План одобрен ✓', approved: true, by: user.email ?? user.name });
            await s.approvePlan(m.note);
          } else if (m.type === 'undo') {
            const files = await s.undo();
            accounts.audit(id, user, 'undo', files.join(', '));
            if (!files.length) ws.send(JSON.stringify({ type: 'notice', text: 'Нечего откатывать.' }));
            persist(id);
          }
        } catch (err) {
          ws.send(JSON.stringify({ type: 'error', message: (err as Error).message }));
        }
      },
      onClose() {
        if (l && sock) l.sockets.delete(sock);
      },
    };
  }),
);

// Terminal socket: a shell in the project folder, sandboxed for everyone but the owner.
app.get(
  '/api/projects/:id/terminal',
  upgradeWebSocket((c) => {
    const id = c.req.param('id')!;
    const user = c.get('user') as User;
    let sh: ChildProcess | null = null;
    return {
      onOpen(_e, ws) {
        const p = findProject(id);
        const role = p ? roleIn(user, p) : null;
        if (!p || !role) return ws.close(4404, 'no project');
        if (role === 'viewer') {
          ws.send('\r\nУ вас доступ к проекту только для просмотра: терминал недоступен.\r\n');
          return ws.close(4403, 'viewer');
        }
        const exec = execFor(user, projectDir(id), DATA);
        if (!exec.allowed) {
          ws.send('\r\n' + exec.reason + '\r\n');
          return ws.close(4403, 'no sandbox');
        }
        accounts.audit(id, user, 'terminal');
        sh = spawnShell(projectDir(id), exec);
        // A closed browser tab tears the pipes down mid-read; that must never
        // take the whole server with it.
        for (const stream of sh.stdio) stream?.on('error', () => {});
        sh.on('error', () => ws.close());
        const out = (b: Buffer) => {
          if (ws.readyState === 1) ws.send(b.toString());
        };
        sh.stdout!.on('data', out);
        sh.stderr!.on('data', out);
        sh.on('close', () => ws.close());
      },
      onMessage(e) {
        const data = String(e.data);
        if (data.startsWith('\u0000resize:')) {
          const [cols, rows] = data.slice(8).split('x').map(Number);
          if (sh && cols > 0 && rows > 0 && cols < 1000 && rows < 1000) resizeShell(sh, cols, rows);
          return;
        }
        sh?.stdin!.write(data);
      },
      onClose() {
        sh?.kill('SIGHUP');
      },
    };
  }),
);

// Static preview of a project's files.
const MIME: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.woff': 'font/woff', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.mp4': 'video/mp4', '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm' };

function fileResponse(abs: string, extraHeaders: Record<string, string> = {}): Response | null {
  if (!existsSync(abs)) return null;
  let file = abs;
  if (statSync(file).isDirectory()) {
    file = join(file, 'index.html');
    if (!existsSync(file)) return null;
  }
  const stream = Readable.toWeb(createReadStream(file)) as ReadableStream;
  return new Response(stream, { headers: { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', ...extraHeaders } });
}

// The preview runs as a sandboxed, opaque origin: project code (maybe from an imported repo)
// cannot reach the studio's storage or act on the API with the person's cookie.
const SANDBOX_CSP = 'sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock';
app.get('/p/:id/:key/*', (c) => {
  const id = c.req.param('id');
  if (!findProject(id) || c.req.param('key') !== previewKey(id)) return c.text('Нет доступа к превью', 404);
  const rest = decodeURIComponent(c.req.path.slice(`/p/${id}/${c.req.param('key')}/`.length));
  try {
    // Prefer a build output if the project has one.
    for (const base of ['', 'dist/', 'build/', 'public/']) {
      const res = fileResponse(safePath(id, base + rest), { 'cache-control': 'no-store', 'content-security-policy': SANDBOX_CSP });
      if (res) return res;
    }
  } catch {
    return c.text('Неверный путь', 400);
  }
  return c.text('Файл не найден. Создайте index.html или соберите проект.', 404);
});
app.get('/p/:id/:key', (c) => c.redirect(`/p/${c.req.param('id')}/${c.req.param('key')}/`));

// The studio and landing (static export of the Next app).
app.get('*', (c) => {
  if (!existsSync(STATIC)) return c.text('Effect Server работает. Соберите интерфейс: npm run build:static', 200);
  const p = decodeURIComponent(c.req.path);
  // An Effect server opens on Effect: the landing, with the studio one click away.
  if (p === '/') return c.redirect('/effect');
  const target = resolve(STATIC, '.' + p);
  if (!target.startsWith(STATIC)) return c.text('Неверный путь', 400);
  for (const cand of [target, target + '.html', join(target, 'index.html')]) {
    if (existsSync(cand) && statSync(cand).isFile()) return fileResponse(cand)!;
  }
  return fileResponse(join(STATIC, '404.html')) ?? c.text('Not found', 404);
});

const wss = new WebSocketServer({ noServer: true });
serve({ fetch: app.fetch, port: PORT, websocket: { server: wss } }, (info) => {
  console.log(`\n▲ Effect Server ${VERSION} — http://localhost:${info.port}`);
  console.log(`  Данные: ${DATA}`);
  console.log(`  Токен владельца: ${TOKEN}${process.env.EFFECT_TOKEN ? ' (из EFFECT_TOKEN)' : ''}`);
  console.log(`  Регистрация: ${SIGNUP_OPEN ? 'открыта' : 'закрыта'} · песочница для команд других людей: ${SANDBOX ? 'bubblewrap' : 'нет, команды только у владельца'}`);
  const e = envFor('owner');
  const free = PROVIDERS.filter((p) => isConfigured(p, e)).map((p) => p.name);
  console.log(`  Провайдеры: ${free.length ? free.join(', ') : 'не настроены — добавьте OPENROUTER_API_KEY или ключ в Настройках студии'}\n`);
});

const shutdown = () => {
  for (const [id, l] of live) {
    l.session.stop();
    persist(id);
  }
  Promise.all([...hubs.values()].map((h) => h.close())).finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
