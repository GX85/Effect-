/**
 * Accounts on one Effect server: users, sign-in sessions, encrypted provider keys,
 * daily limits and a per-project log of who did what.
 *
 * The server owner is the user "owner": whoever holds EFFECT_TOKEN. Everyone else signs up
 * with an email and a password. Everything is plain JSON under DATA_DIR/meta.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { join } from 'node:path';

export type Role = 'owner' | 'user';
export type User = { id: string; email: string | null; name: string; role: Role; pass: string | null; created: number };
export type PublicUser = Omit<User, 'pass'>;

export type Limits = { turnsPerDay: number; diskMb: number; projects: number; commandSeconds: number };

const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
/** Limits for everyone except the server owner, who has none. */
export const LIMITS: Limits = {
  turnsPerDay: num(process.env.EFFECT_LIMIT_TURNS, 300),
  diskMb: num(process.env.EFFECT_LIMIT_DISK_MB, 1024),
  projects: num(process.env.EFFECT_LIMIT_PROJECTS, 30),
  commandSeconds: num(process.env.EFFECT_LIMIT_COMMAND_SEC, 600),
};

export class Accounts {
  private users: User[];
  private sessions: Record<string, { user: string; expires: number }>;
  private usage: Record<string, { day: string; turns: number }>;
  private key: Buffer;
  private meta: string;

  constructor(meta: string) {
    this.meta = meta;
    for (const d of ['users', 'audit']) mkdirSync(join(meta, d), { recursive: true });
    this.users = this.read('users.json', []);
    this.sessions = this.read('auth-sessions.json', {});
    this.usage = this.read('usage.json', {});
    if (!this.users.some((u) => u.id === 'owner')) {
      this.users.unshift({ id: 'owner', email: null, name: 'Владелец сервера', role: 'owner', pass: null, created: Date.now() });
      this.save('users.json', this.users);
    }
    // Provider keys are encrypted at rest with EFFECT_SECRET, or a key generated on first start.
    const secretFile = join(meta, 'secret');
    const secret = process.env.EFFECT_SECRET || (existsSync(secretFile) ? readFileSync(secretFile, 'utf8').trim() : '');
    if (secret) this.key = createHash('sha256').update(secret).digest();
    else {
      const s = randomBytes(32).toString('base64url');
      writeFileSync(secretFile, s, { mode: 0o600 });
      this.key = createHash('sha256').update(s).digest();
    }
  }

  private read<T>(file: string, fallback: T): T {
    const p = join(this.meta, file);
    return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as T) : fallback;
  }
  private save(file: string, data: unknown) {
    writeFileSync(join(this.meta, file), JSON.stringify(data, null, 2), { mode: 0o600 });
  }

  // ── users ────────────────────────────────────────────────────────────────
  get(id: string): User | undefined {
    return this.users.find((u) => u.id === id);
  }
  byEmail(email: string): User | undefined {
    const e = email.trim().toLowerCase();
    return this.users.find((u) => u.email === e);
  }
  static public(u: User): PublicUser {
    const { pass: _pass, ...rest } = u;
    return rest;
  }

  signup(email: string, password: string, name?: string): User {
    const e = String(email ?? '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || e.length > 200) throw new AccountError('Неверный адрес почты');
    if (typeof password !== 'string' || password.length < 8) throw new AccountError('Пароль: минимум 8 символов');
    if (password.length > 200) throw new AccountError('Слишком длинный пароль');
    if (this.byEmail(e)) throw new AccountError('Такая почта уже зарегистрирована');
    const u: User = { id: 'u' + randomBytes(6).toString('hex'), email: e, name: String(name || e.split('@')[0]).slice(0, 60), role: 'user', pass: hashPassword(password), created: Date.now() };
    this.users.push(u);
    this.save('users.json', this.users);
    return u;
  }

  checkPassword(email: string, password: string): User | null {
    const u = this.byEmail(String(email ?? ''));
    // Hash anyway for an unknown email, so timing does not reveal who has an account.
    const ok = verifyPassword(String(password ?? ''), u?.pass ?? DUMMY_HASH);
    return u && u.pass && ok ? u : null;
  }

  remove(id: string) {
    if (id === 'owner') throw new AccountError('Аккаунт владельца сервера удалить нельзя');
    this.users = this.users.filter((u) => u.id !== id);
    this.save('users.json', this.users);
    for (const [t, s] of Object.entries(this.sessions)) if (s.user === id) delete this.sessions[t];
    this.save('auth-sessions.json', this.sessions);
    delete this.usage[id];
    this.save('usage.json', this.usage);
    rmSync(join(this.meta, 'users', id + '.json'), { force: true });
  }

  // ── sign-in sessions ─────────────────────────────────────────────────────
  /** Returns the bearer/cookie value; only its hash is stored. */
  startSession(userId: string): string {
    const token = 'es_' + randomBytes(32).toString('base64url');
    const now = Date.now();
    for (const [t, s] of Object.entries(this.sessions)) if (s.expires < now) delete this.sessions[t];
    this.sessions[sha(token)] = { user: userId, expires: now + 30 * 24 * 3600_000 };
    this.save('auth-sessions.json', this.sessions);
    return token;
  }
  sessionUser(token: string | undefined | null): User | null {
    if (!token || !token.startsWith('es_')) return null;
    const s = this.sessions[sha(token)];
    if (!s || s.expires < Date.now()) return null;
    return this.get(s.user) ?? null;
  }
  endSession(token: string | undefined | null) {
    if (!token) return;
    delete this.sessions[sha(token)];
    this.save('auth-sessions.json', this.sessions);
  }

  // ── per-user settings, keys encrypted ────────────────────────────────────
  settings<T extends { keys: Record<string, string> }>(userId: string, legacyFile?: string): T {
    const file = userId === 'owner' && legacyFile ? legacyFile : join(this.meta, 'users', userId + '.json');
    const raw = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
    const keys: Record<string, string> = {};
    for (const [k, v] of Object.entries((raw.keys ?? {}) as Record<string, string>)) keys[k] = v.startsWith('enc1:') ? this.decrypt(v) : v;
    return { mcpServers: {}, ...raw, keys } as T;
  }
  saveSettings(userId: string, s: { keys: Record<string, string> }, legacyFile?: string) {
    const file = userId === 'owner' && legacyFile ? legacyFile : join(this.meta, 'users', userId + '.json');
    const keys = Object.fromEntries(Object.entries(s.keys).map(([k, v]) => [k, this.encrypt(v)]));
    writeFileSync(file, JSON.stringify({ ...s, keys }, null, 2), { mode: 0o600 });
  }
  encrypt(text: string): string {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', this.key, iv);
    const body = Buffer.concat([c.update(text, 'utf8'), c.final()]);
    return 'enc1:' + Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
  }
  decrypt(blob: string): string {
    const b = Buffer.from(blob.slice(5), 'base64');
    const d = createDecipheriv('aes-256-gcm', this.key, b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }

  // ── limits ───────────────────────────────────────────────────────────────
  turnsToday(userId: string): number {
    const u = this.usage[userId];
    return u && u.day === today() ? u.turns : 0;
  }
  /** Counts one agent turn; throws when the daily limit is spent. The owner has no limit. */
  spendTurn(user: User) {
    if (user.role === 'owner') return;
    const used = this.turnsToday(user.id);
    if (used >= LIMITS.turnsPerDay) throw new AccountError(`Дневной лимит запросов исчерпан (${LIMITS.turnsPerDay}). Он обновится завтра.`);
    this.usage[user.id] = { day: today(), turns: used + 1 };
    this.save('usage.json', this.usage);
  }

  // ── audit log ────────────────────────────────────────────────────────────
  audit(projectId: string, user: User, action: string, detail?: string) {
    const line = JSON.stringify({ t: Date.now(), user: user.id, who: user.email ?? user.name, action, detail: detail?.slice(0, 300) });
    appendFileSync(join(this.meta, 'audit', projectId + '.jsonl'), line + '\n');
  }
  auditLog(projectId: string, limit = 200): { t: number; user: string; who: string; action: string; detail?: string }[] {
    const p = join(this.meta, 'audit', projectId + '.jsonl');
    if (!existsSync(p)) return [];
    return readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).slice(-limit).map((l) => JSON.parse(l)).reverse();
  }
  dropAudit(projectId: string) {
    rmSync(join(this.meta, 'audit', projectId + '.jsonl'), { force: true });
  }
}

export class AccountError extends Error {}

const today = () => new Date().toISOString().slice(0, 10);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return 'scrypt1:' + salt.toString('base64') + ':' + scryptSync(pw, salt, 32).toString('base64');
}
function verifyPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split(':');
  const want = Buffer.from(hash, 'base64');
  const got = scryptSync(pw, Buffer.from(salt, 'base64'), want.length);
  return timingSafeEqual(want, got);
}
const DUMMY_HASH = hashPassword(randomBytes(12).toString('hex'));
