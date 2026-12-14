/**
 * Effect Server: the studio's backend, self-hostable with `docker compose up`.
 * Projects live as real folders under DATA_DIR/projects; each has one agent session
 * shared by every open tab over WebSocket.
 */
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import { getCookie, setCookie } from 'hono/cookie';
import { serve, upgradeWebSocket } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Session } from '../engine/agent.ts';
import { lineup, findModel } from '../engine/models.ts';
import { PROVIDERS, activeCooldowns, isConfigured, shortRef, usableRefs, type ContentPart } from '../engine/providers.ts';
import { McpHub, type McpServerConfig } from '../engine/mcp.ts';
import { walk, type AgentEvent } from '../engine/tools.ts';

const VERSION = '2.0.0';
const STARTED_AT = Date.now();
const PORT = Number(process.env.PORT || 8787);
const DATA = resolve(process.env.DATA_DIR || './data');
const PROJECTS = join(DATA, 'projects');
const META = join(DATA, 'meta');
const STATIC = resolve(process.env.EFFECT_STATIC || './dist/client');
const PREVIEW_PORTS = process.env.EFFECT_PREVIEW_PORTS || '5100-5110';
for (const d of [PROJECTS, join(META, 'sessions')]) mkdirSync(d, { recursive: true });

// ── settings & auth ─────────────────────────────────────────────────────────
type Settings = { keys: Record<string, string>; mcpServers: Record<string, McpServerConfig> };
const SETTINGS_FILE = join(META, 'settings.json');
let settings: Settings = existsSync(SETTINGS_FILE) ? { keys: {}, mcpServers: {}, ...JSON.parse(readFileSync(SETTINGS_FILE, 'utf8')) } : { keys: {}, mcpServers: {} };
const saveSettings = () => writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), { mode: 0o600 });
/** Provider keys typed in the studio override nothing set by the operator in the environment. */
const env = () => ({ ...settings.keys, ...Object.fromEntries(Object.entries(process.env).filter(([, v]) => v)) }) as Record<string, string>;
const KEY_NAMES = PROVIDERS.map((p) => p.key).filter(Boolean) as string[];
const URL_NAMES = ['OLLAMA_URL', 'OPENAI_COMPAT_URL'];

const TOKEN_FILE = join(META, 'token');
const TOKEN = process.env.EFFECT_TOKEN || (existsSync(TOKEN_FILE) ? readFileSync(TOKEN_FILE, 'utf8').trim() : (() => {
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
function authed(c: Context): boolean {
  const h = c.req.header('authorization');
  if (tokenOk(h?.startsWith('Bearer ') ? h.slice(7) : null) || tokenOk(c.req.query('token'))) return true;
  // A cookie is sent by the browser on its own, so it only counts for requests from the studio itself:
  // reads (GET) anywhere CORS keeps their responses private, changes and sockets only from our origin.
  if (!tokenOk(getCookie(c, 'effect_token'))) return false;
  if (c.req.method === 'GET' && c.req.header('upgrade')?.toLowerCase() !== 'websocket') return true;
  return sameOrigin(c);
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

/** Unguessable per-project path segment for previews, so they need no cookie. */
function previewKey(id: string): string {
  return createHmac('sha256', TOKEN).update('preview:' + id).digest('base64url').slice(0, 22);
}

// ── projects ────────────────────────────────────────────────────────────────
type Project = { id: string; name: string; created: number; updated: number; repo?: string };
const PROJECTS_FILE = join(META, 'projects.json');
let projects: Project[] = existsSync(PROJECTS_FILE) ? JSON.parse(readFileSync(PROJECTS_FILE, 'utf8')) : [];
const saveProjects = () => writeFileSync(PROJECTS_FILE, JSON.stringify(projects, null, 2));
const projectDir = (id: string) => join(PROJECTS, id);
const findProject = (id: string) => projects.find((p) => p.id === id);
const touch = (id: string) => {
  const p = findProject(id);
  if (p) {
    p.updated = Date.now();
    saveProjects();
  }
};

function safePath(id: string, p: string): string {
  const root = projectDir(id);
  const abs = resolve(root, p);
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error('Путь вне проекта');
  return abs;
}

// ── connectors ──────────────────────────────────────────────────────────────
const mcp = new McpHub();
const reconnectMcp = () => mcp.close().then(() => mcp.connectAll(settings.mcpServers));
reconnectMcp().catch((e) => console.error('MCP:', e));

// ── agent sessions ──────────────────────────────────────────────────────────
type Live = { session: Session; sockets: Set<{ send: (s: string) => void }>; transcript: AgentEvent[] };
const live = new Map<string, Live>();
/** An Effect model id, or a raw "provider:model" ref for power users. */
const validModel = (m: unknown): m is string => typeof m === 'string' && (Boolean(findModel(m)) || /^[a-z]+:[\w./:@-]+$/.test(m));
const sessionFile = (id: string) => join(META, 'sessions', id + '.json');

const EXTRA = `Server notes: this project is served by Effect Server. Static files of the project (index.html, or dist/ after a build) are previewed automatically. Dev servers must listen on 0.0.0.0 and use a port from ${PREVIEW_PORTS} (e.g. \`npm run dev -- --host 0.0.0.0 --port 5100\`); the person opens them from the preview panel.`;

function liveFor(id: string): Live {
  let l = live.get(id);
  if (l) return l;
  const session = new Session({ root: projectDir(id), env: env(), mcp, extraPrompt: EXTRA });
  let transcript: AgentEvent[] = [];
  if (existsSync(sessionFile(id))) {
    const saved = JSON.parse(readFileSync(sessionFile(id), 'utf8'));
    session.load(saved.state ?? {});
    transcript = saved.transcript ?? [];
  }
  l = { session, sockets: new Set(), transcript };
  const lv = l;
  session.onEvent = (e) => {
    record(lv.transcript, e);
    const msg = JSON.stringify(e);
    for (const s of lv.sockets) s.send(msg);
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

// ── terminal ────────────────────────────────────────────────────────────────
const PTY_HELPER = fileURLToPath(new URL('./shell-pty.py', import.meta.url));
const HAS_PYTHON = spawnSync('python3', ['--version']).status === 0;

/** A login shell on a real pseudo-terminal. With python3 the helper also
 *  resizes it silently (fd 3); otherwise `script` gives a fixed-size pty. */
function spawnShell(cwd: string): ChildProcess {
  const env = { ...process.env, TERM: 'xterm-256color', COLUMNS: '120', LINES: '30' };
  if (HAS_PYTHON) return spawn('python3', ['-I', '-u', PTY_HELPER], { cwd, env, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] });
  return spawn('script', ['-qfc', 'bash -l', '/dev/null'], { cwd, env });
}

function resizeShell(sh: ChildProcess, cols: number, rows: number) {
  const ctrl = sh.stdio[3] as NodeJS.WritableStream | null | undefined;
  if (ctrl) ctrl.write(`${cols} ${rows}\n`);
}

// ── app ─────────────────────────────────────────────────────────────────────
const app = new Hono();
// Other origins (a studio hosted elsewhere) authenticate with a bearer token, never with cookies.
app.use('/api/*', cors({ origin: '*', allowHeaders: ['authorization', 'content-type'], allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] }));

app.post('/api/login', async (c) => {
  const { token } = await c.req.json<{ token?: string }>().catch(() => ({ token: '' }));
  if (!tokenOk(token)) return c.json({ error: 'Неверный токен' }, 401);
  setCookie(c, 'effect_token', TOKEN, { httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 60 * 60 * 24 * 365 });
  return c.json({ ok: true });
});

app.use('/api/*', async (c, next) => {
  if (c.req.path === '/api/login' || c.req.path === '/api/health') return next();
  if (!authed(c)) return c.json({ error: 'Нужен токен доступа', auth: false }, 401);
  return next();
});

app.get('/api/health', (c) => c.json({ ok: true, version: VERSION }));

app.get('/api/status', (c) => {
  const e = env();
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
    providers: PROVIDERS.map((p) => ({ id: p.id, name: p.name, key: p.key, configured: isConfigured(p, e), fromEnv: Boolean(p.key && process.env[p.key]) })),
    mcp: mcp.status(),
    previewPorts: PREVIEW_PORTS,
  });
});

app.get('/api/settings', (c) =>
  c.json({
    keys: Object.fromEntries([...KEY_NAMES, ...URL_NAMES].map((k) => [k, settings.keys[k] ? (URL_NAMES.includes(k) ? settings.keys[k] : '••••' + settings.keys[k].slice(-4)) : process.env[k] ? '(из окружения)' : ''])),
    mcpServers: settings.mcpServers,
  }),
);

app.put('/api/settings', async (c) => {
  const body = await c.req.json<{ keys?: Record<string, string>; mcpServers?: Record<string, McpServerConfig> }>();
  if (body.keys) {
    for (const [k, v] of Object.entries(body.keys)) {
      if (![...KEY_NAMES, ...URL_NAMES].includes(k)) continue;
      if (v === '') delete settings.keys[k];
      else if (!v.startsWith('••••')) settings.keys[k] = v.trim();
    }
  }
  if (body.mcpServers) settings.mcpServers = body.mcpServers;
  saveSettings();
  for (const l of live.values()) l.session.setEnv(env());
  if (body.mcpServers) await reconnectMcp();
  return c.json({ ok: true, mcp: mcp.status() });
});

app.get('/api/projects', (c) => c.json([...projects].sort((a, b) => b.updated - a.updated).map((p) => ({ ...p, running: live.get(p.id)?.session.running ?? false }))));

app.post('/api/projects', async (c) => {
  const body = await c.req.json<{ name?: string; repo?: string }>().catch(() => ({}) as { name?: string; repo?: string });
  const id = Date.now().toString(36) + randomBytes(3).toString('hex');
  const dir = projectDir(id);
  if (body.repo) {
    if (!/^(https:\/\/|git@)[\w.@:/~-]+$/.test(body.repo)) return c.json({ error: 'Неверный адрес репозитория' }, 400);
    const ok = await new Promise<{ code: number | null; out: string }>((done) => {
      const p = spawn('git', ['clone', '--depth', '50', body.repo!, dir]);
      let out = '';
      p.stderr.on('data', (b) => (out += b));
      p.on('close', (code) => done({ code, out }));
    });
    if (ok.code !== 0) return c.json({ error: 'git clone не удался: ' + ok.out.slice(-400) }, 400);
  } else mkdirSync(dir, { recursive: true });
  const name = (body.name || (body.repo ? body.repo.split('/').pop()!.replace(/\.git$/, '') : 'Новый проект')).slice(0, 80);
  const p: Project = { id, name, created: Date.now(), updated: Date.now(), repo: body.repo };
  projects.push(p);
  saveProjects();
  return c.json(p);
});

app.patch('/api/projects/:id', async (c) => {
  const p = findProject(c.req.param('id'));
  if (!p) return c.json({ error: 'Нет проекта' }, 404);
  const { name } = await c.req.json<{ name?: string }>();
  if (name) p.name = name.slice(0, 80);
  saveProjects();
  return c.json(p);
});

app.delete('/api/projects/:id', async (c) => {
  const id = c.req.param('id');
  if (!findProject(id)) return c.json({ error: 'Нет проекта' }, 404);
  const l = live.get(id);
  l?.session.stop();
  for (const proc of l?.session.processes.values() ?? []) proc.child.kill('SIGTERM');
  live.delete(id);
  projects = projects.filter((p) => p.id !== id);
  saveProjects();
  await fs.rm(projectDir(id), { recursive: true, force: true });
  await fs.rm(sessionFile(id), { force: true });
  return c.json({ ok: true });
});

app.get('/api/projects/:id/tree', async (c) => {
  const id = c.req.param('id');
  if (!findProject(id)) return c.json({ error: 'Нет проекта' }, 404);
  const root = projectDir(id);
  const files: { path: string; dir: boolean }[] = [];
  for await (const e of walk(root)) {
    files.push({ path: relative(root, e.abs).split(sep).join('/'), dir: e.dir });
    if (files.length >= 3000) break;
  }
  return c.json(files);
});

app.get('/api/projects/:id/file', async (c) => {
  const id = c.req.param('id');
  if (!findProject(id)) return c.json({ error: 'Нет проекта' }, 404);
  try {
    const abs = safePath(id, c.req.query('path') ?? '');
    const st = await fs.stat(abs);
    if (st.size > 2_000_000) return c.json({ error: 'Файл слишком большой для редактора' }, 413);
    return c.json({ content: await fs.readFile(abs, 'utf8') });
  } catch (e) {
    return c.json({ error: (e as Error).message }, 404);
  }
});

app.put('/api/projects/:id/file', async (c) => {
  const id = c.req.param('id');
  if (!findProject(id)) return c.json({ error: 'Нет проекта' }, 404);
  const { path, content } = await c.req.json<{ path: string; content: string }>();
  const abs = safePath(id, path);
  await fs.mkdir(resolve(abs, '..'), { recursive: true });
  await fs.writeFile(abs, content);
  touch(id);
  return c.json({ ok: true });
});

app.get('/api/projects/:id/session', (c) => {
  const id = c.req.param('id');
  if (!findProject(id)) return c.json({ error: 'Нет проекта' }, 404);
  const l = liveFor(id);
  return c.json({ preview: `/p/${id}/${previewKey(id)}/`, transcript: l.transcript, running: l.session.running, mode: l.session.mode, model: l.session.model, usage: l.session.usage, processes: [...l.session.processes.values()].map((p) => ({ id: p.id, command: p.command, running: p.exit === null })) });
});

app.get('/api/projects/:id/archive', (c) => {
  const id = c.req.param('id');
  const p = findProject(id);
  if (!p) return c.json({ error: 'Нет проекта' }, 404);
  const tar = spawn('tar', ['-czf', '-', '--exclude=node_modules', '--exclude=.git', '--exclude=.effect', '-C', projectDir(id), '.']);
  return new Response(Readable.toWeb(tar.stdout) as ReadableStream, { headers: { 'content-type': 'application/gzip', 'content-disposition': `attachment; filename="${encodeURIComponent(p.name)}.tar.gz"` } });
});

// Agent session socket.
app.get(
  '/api/projects/:id/agent',
  upgradeWebSocket((c) => {
    const id = c.req.param('id')!;
    let l: Live | null = null;
    let sock: { send: (s: string) => void } | null = null;
    return {
      onOpen(_e, ws) {
        if (!findProject(id)) return ws.close(4404, 'no project');
        l = liveFor(id);
        sock = { send: (s) => ws.send(s) };
        l.sockets.add(sock);
        ws.send(JSON.stringify({ type: 'hello', running: l.session.running, mode: l.session.mode, model: l.session.model }));
      },
      async onMessage(e, ws) {
        if (!l) return;
        let m: any;
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        const s = l.session;
        const broadcast = (ev: AgentEvent) => {
          record(l!.transcript, ev);
          for (const x of l!.sockets) x.send(JSON.stringify(ev));
        };
        try {
          if (m.type === 'stop') s.stop();
          else if (m.type === 'set') {
            if (m.mode === 'plan' || m.mode === 'act') s.mode = m.mode;
            if (validModel(m.model)) s.model = m.model;
            broadcast({ type: 'settings', mode: s.mode, model: s.model });
          } else if (s.running) ws.send(JSON.stringify({ type: 'error', message: 'Агент уже работает. Остановите его или дождитесь конца.' }));
          else if (m.type === 'send') {
            const text = String(m.text ?? '').slice(0, 200_000);
            const images: string[] = Array.isArray(m.images) ? m.images.filter((u: unknown) => typeof u === 'string' && u.startsWith('data:image/')).slice(0, 6) : [];
            const content: string | ContentPart[] = images.length ? [{ type: 'text', text }, ...images.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] : text;
            broadcast({ type: 'user', text, images: images.length });
            await s.send(content, { mode: m.mode === 'plan' || m.mode === 'act' ? m.mode : undefined, model: validModel(m.model) ? m.model : undefined });
          } else if (m.type === 'approve_plan') {
            broadcast({ type: 'user', text: m.note ? `План одобрен. ${m.note}` : 'План одобрен ✓', approved: true });
            await s.approvePlan(m.note);
          } else if (m.type === 'undo') {
            const files = await s.undo();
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

// Terminal socket: a real shell in the project folder.
app.get(
  '/api/projects/:id/terminal',
  upgradeWebSocket((c) => {
    const id = c.req.param('id')!;
    let sh: ChildProcess | null = null;
    return {
      onOpen(_e, ws) {
        if (!findProject(id)) return ws.close(4404, 'no project');
        sh = spawnShell(projectDir(id));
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
const SANDBOX = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock";
app.get('/p/:id/:key/*', (c) => {
  const id = c.req.param('id');
  if (!findProject(id) || c.req.param('key') !== previewKey(id)) return c.text('Нет доступа к превью', 404);
  const rest = decodeURIComponent(c.req.path.slice(`/p/${id}/${c.req.param('key')}/`.length));
  try {
    // Prefer a build output if the project has one.
    for (const base of ['', 'dist/', 'build/', 'public/']) {
      const res = fileResponse(safePath(id, base + rest), { 'cache-control': 'no-store', 'content-security-policy': SANDBOX });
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
  console.log(`  Токен доступа: ${TOKEN}${process.env.EFFECT_TOKEN ? ' (из EFFECT_TOKEN)' : ''}`);
  const e = env();
  const free = PROVIDERS.filter((p) => isConfigured(p, e)).map((p) => p.name);
  console.log(`  Провайдеры: ${free.length ? free.join(', ') : 'не настроены — добавьте OPENROUTER_API_KEY или ключ в Настройках студии'}\n`);
});

const shutdown = () => {
  for (const [id, l] of live) {
    l.session.stop();
    persist(id);
  }
  mcp.close().finally(() => process.exit(0));
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
