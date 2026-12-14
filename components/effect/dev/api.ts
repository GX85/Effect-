/** Client for Effect Server. Same origin by default; any self-hosted server by URL + token. */

export type RouteInfo = { ref: string; provider: string; pausedUntil: number | null; pausedStatus: number | null };
export type ModelInfo = { id: string; name: string; tag: string; blurb: string; free: boolean; caps: string[]; available: boolean; routes?: RouteInfo[] };
export type ProviderInfo = { id: string; name: string; key?: string; configured: boolean; fromEnv: boolean };
export type McpStatus = { name: string; status: 'connected' | 'error' | 'disabled'; tools: string[]; error?: string; transport: string };
export type Status = { version: string; startedAt?: number; memoryMb?: number; models: ModelInfo[]; providers: ProviderInfo[]; mcp: McpStatus[]; previewPorts: string };
export type Access = 'owner' | 'editor' | 'viewer';
export type Project = { id: string; name: string; created: number; updated: number; repo?: string; running?: boolean; role?: Access; shared?: boolean };
export type Limits = { turnsPerDay: number; diskMb: number; projects: number; commandSeconds: number };
export type Me = {
  user: { id: string; email: string | null; name: string; role: 'owner' | 'user'; created: number };
  limits: Limits | null;
  usage: { turnsToday: number; diskMb: number; projects: number };
  sandbox: boolean;
  commands: boolean;
  signup: boolean;
};
export type Member = { id: string; email: string | null; name: string; role: Access };
export type AuditEntry = { t: number; user: string; who: string; action: string; detail?: string };
export type TreeEntry = { path: string; dir: boolean };
export type Ev = Record<string, any> & { type: string };

const LS_SERVER = 'effect.server';
const LS_TOKEN = 'effect.token';

export function serverBase(): string {
  if (typeof window === 'undefined') return '';
  return (localStorage.getItem(LS_SERVER) || '').replace(/\/$/, '');
}

export function setServer(url: string, token: string) {
  if (url) localStorage.setItem(LS_SERVER, url.replace(/\/$/, ''));
  else localStorage.removeItem(LS_SERVER);
  if (token) localStorage.setItem(LS_TOKEN, token);
  else localStorage.removeItem(LS_TOKEN);
}

const token = () => (typeof window === 'undefined' ? '' : localStorage.getItem(LS_TOKEN) || '');

export class AuthError extends Error {}

export async function api<T>(path: string, init: RequestInit & { json?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (token()) headers.authorization = 'Bearer ' + token();
  let body = init.body;
  if (init.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  const res = await fetch(serverBase() + path, { ...init, headers, body });
  if (res.status === 401) throw new AuthError('auth');
  const data = (await res.json().catch(() => ({}))) as { error?: string };
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  return data as T;
}

export async function login(tok: string, url = ''): Promise<void> {
  setServer(url, url ? tok : '');
  const res = await fetch((url || '').replace(/\/$/, '') + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: tok }) });
  if (!res.ok) throw new Error('Неверный токен');
  // Cross-origin servers cannot set our cookie: keep the token for headers.
  if (url) setServer(url, tok);
}

export function wsUrl(path: string): string {
  const base = serverBase() || window.location.origin;
  const u = new URL(base + path);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  if (token()) u.searchParams.set('token', token());
  return u.toString();
}

/** `preview` is the project's keyed preview path from the session endpoint. */
export function previewUrl(preview: string, file = ''): string {
  return `${serverBase() || window.location.origin}${preview}${file}`;
}

export function portUrl(port: number): string {
  const base = new URL(serverBase() || window.location.origin);
  return `${base.protocol}//${base.hostname}:${port}/`;
}

export function archiveUrl(projectId: string): string {
  const u = new URL(`${serverBase() || window.location.origin}/api/projects/${projectId}/archive`);
  if (token()) u.searchParams.set('token', token());
  return u.toString();
}

/** Whether this server lets people sign up. */
export async function authConfig(url = ''): Promise<{ signup: boolean; sandbox: boolean }> {
  const res = await fetch(url.replace(/\/$/, '') + '/api/auth/config');
  if (!res.ok) throw new Error(`Ошибка ${res.status}`);
  return res.json();
}

/** Sign in or sign up by email. On this origin the server sets a cookie; a server elsewhere
 *  cannot, so its session token is kept for headers instead. */
export async function emailAuth(kind: 'login' | 'signup', email: string, password: string, url = ''): Promise<void> {
  const base = url.replace(/\/$/, '');
  const res = await fetch(base + `/api/auth/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const data = (await res.json().catch(() => ({}))) as { error?: string; token?: string };
  if (!res.ok) throw new Error(data.error || `Ошибка ${res.status}`);
  setServer(url, url ? data.token ?? '' : '');
}

export async function logout(): Promise<void> {
  await api('/api/auth/logout', { method: 'POST' }).catch(() => {});
  setServer('', '');
}

export function exportUrl(): string {
  const u = new URL(`${serverBase() || window.location.origin}/api/account/export`);
  if (token()) u.searchParams.set('token', token());
  return u.toString();
}

/** A reconnecting agent socket for one project. */
export class AgentSocket {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry = 0;
  /** Messages sent before the socket opened (e.g. the first prompt of a new project). */
  private pending: string[] = [];
  onEvent: (e: Ev) => void = () => {};
  onState: (open: boolean) => void = () => {};
  constructor(private projectId: string) {
    this.open();
  }
  private open() {
    const ws = new WebSocket(wsUrl(`/api/projects/${this.projectId}/agent`));
    this.ws = ws;
    ws.onopen = () => {
      this.retry = 0;
      this.onState(true);
      for (const m of this.pending.splice(0)) ws.send(m);
    };
    ws.onmessage = (m) => {
      try {
        this.onEvent(JSON.parse(m.data));
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      this.onState(false);
      if (this.closed) return;
      this.retry = Math.min(this.retry + 1, 6);
      setTimeout(() => !this.closed && this.open(), 400 * 2 ** this.retry);
    };
  }
  send(msg: Record<string, unknown>) {
    const data = JSON.stringify(msg);
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(data);
    else this.pending.push(data);
  }
  close() {
    this.closed = true;
    this.ws?.close();
  }
}
