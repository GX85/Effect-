import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const PORT = 19000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const OWNER_TOKEN = 'owner-token-xyz';
const DATA = mkdtempSync(join(tmpdir(), 'effect-acc-'));
let srv: ChildProcess;

before(async () => {
  srv = spawn(process.execPath, [resolve(import.meta.dirname, '../index.ts')], {
    env: { ...process.env, PORT: String(PORT), EFFECT_TOKEN: OWNER_TOKEN, DATA_DIR: DATA, EFFECT_STATIC: '/nonexistent', OPENROUTER_API_KEY: 'sk-operator-key', EFFECT_LIMIT_TURNS: '2' },
    stdio: 'ignore',
  });
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(BASE + '/api/health')).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('server did not start');
});
after(() => srv.kill());

type Who = { token: string; id: string };
const h = (t: string) => ({ authorization: 'Bearer ' + t, 'content-type': 'application/json' });
const owner = h(OWNER_TOKEN);
async function call(path: string, headers: Record<string, string>, method = 'GET', body?: unknown) {
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json().catch(() => ({}))) as any };
}
let n = 0;
async function signup(): Promise<Who> {
  const r = await call('/api/auth/signup', { 'content-type': 'application/json' }, 'POST', { email: `u${++n}-${PORT}@example.com`, password: 'password-' + n });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return { token: r.json.token, id: r.json.user.id };
}
async function project(t: string): Promise<string> {
  const r = await call('/api/projects', h(t), 'POST', { name: 'p' });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.id;
}

test('sign up, sign in by password, and who am I', async () => {
  const email = `login-${PORT}@example.com`;
  const s = await call('/api/auth/signup', { 'content-type': 'application/json' }, 'POST', { email, password: 'correct-horse' });
  assert.equal(s.status, 200);
  assert.equal(s.json.user.pass, undefined);
  assert.equal((await call('/api/auth/signup', { 'content-type': 'application/json' }, 'POST', { email, password: 'correct-horse' })).status, 400);
  assert.equal((await call('/api/auth/login', { 'content-type': 'application/json' }, 'POST', { email, password: 'wrong-pass' })).status, 401);
  const l = await call('/api/auth/login', { 'content-type': 'application/json' }, 'POST', { email: email.toUpperCase(), password: 'correct-horse' });
  assert.equal(l.status, 200);
  const me = await call('/api/me', h(l.json.token));
  assert.equal(me.json.user.email, email);
  assert.equal(me.json.user.role, 'user');
  assert.equal(me.json.limits.turnsPerDay, 2);
  assert.equal((await call('/api/auth/logout', h(l.json.token), 'POST')).status, 200);
  assert.equal((await call('/api/me', h(l.json.token))).status, 401);
});

test('a session cookie cannot change state from another origin', async () => {
  const r = await fetch(BASE + '/api/auth/signup', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: `ck-${PORT}@example.com`, password: 'password-ck' }) });
  const cookie = r.headers.get('set-cookie')!.split(';')[0];
  assert.match(cookie, /^effect_session=es_/);
  const evil = await fetch(BASE + '/api/projects', { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' });
  assert.equal(evil.status, 401);
  const own = await fetch(BASE + '/api/projects', { method: 'POST', headers: { cookie, origin: BASE, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(own.status, 200);
});

test('people see only their own projects', async () => {
  const a = await signup();
  const b = await signup();
  const pa = await project(a.token);
  const po = await project(OWNER_TOKEN);
  const listB = await call('/api/projects', h(b.token));
  assert.deepEqual(listB.json, []);
  assert.equal((await call(`/api/projects/${pa}/tree`, h(b.token))).status, 404);
  assert.equal((await call(`/api/projects/${po}/file?path=x`, h(a.token))).status, 404);
  assert.equal((await call(`/api/projects/${pa}`, h(b.token), 'DELETE')).status, 404);
  const listA = await call('/api/projects', h(a.token));
  assert.deepEqual(listA.json.map((p: any) => [p.id, p.role]), [[pa, 'owner']]);
});

test('keys are per person, encrypted at rest, and the operator key is not shared', async () => {
  const a = await signup();
  const st = await call('/api/status', h(a.token));
  assert.equal(st.json.providers.find((p: any) => p.id === 'openrouter').configured, false);
  assert.equal((await call('/api/status', owner)).json.providers.find((p: any) => p.id === 'openrouter').configured, true);
  assert.equal((await call('/api/settings', h(a.token), 'PUT', { keys: { OPENROUTER_API_KEY: 'sk-or-PLAINTEXT-123' } })).status, 200);
  assert.equal((await call('/api/status', h(a.token))).json.providers.find((p: any) => p.id === 'openrouter').configured, true);
  assert.equal((await call('/api/settings', h(a.token))).json.keys.OPENROUTER_API_KEY, '••••-123');
  const onDisk = readFileSync(join(DATA, 'meta', 'users', a.id + '.json'), 'utf8');
  assert.doesNotMatch(onDisk, /PLAINTEXT/);
  assert.match(onDisk, /enc1:/);
  const b = await signup();
  assert.equal((await call('/api/settings', h(b.token))).json.keys.OPENROUTER_API_KEY, '');
});

test('only the server owner may add a local (command) connector', async () => {
  const a = await signup();
  const r = await call('/api/settings', h(a.token), 'PUT', { mcpServers: { x: { command: 'touch', args: ['/tmp/effect-pwned'] } } });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /владелец сервера/);
});

test('members: a viewer reads, an editor writes, removal revokes', async () => {
  const a = await signup();
  const b = await signup();
  const pa = await project(a.token);
  await call(`/api/projects/${pa}/file`, h(a.token), 'PUT', { path: 'index.html', content: 'hi' });
  const bEmail = (await call('/api/me', h(b.token))).json.user.email;
  assert.equal((await call(`/api/projects/${pa}/members`, h(b.token), 'POST', { email: bEmail, role: 'editor' })).status, 404);
  assert.equal((await call(`/api/projects/${pa}/members`, h(a.token), 'POST', { email: bEmail, role: 'viewer' })).status, 200);
  assert.equal((await call(`/api/projects/${pa}/file?path=index.html`, h(b.token))).json.content, 'hi');
  const w = await call(`/api/projects/${pa}/file`, h(b.token), 'PUT', { path: 'index.html', content: 'b' });
  assert.equal(w.status, 403);
  assert.equal((await call(`/api/projects/${pa}`, h(b.token), 'DELETE')).status, 403);
  assert.equal((await call(`/api/projects/${pa}/members`, h(a.token), 'POST', { email: bEmail, role: 'editor' })).status, 200);
  assert.equal((await call(`/api/projects/${pa}/file`, h(b.token), 'PUT', { path: 'index.html', content: 'by b' })).status, 200);
  const log = (await call(`/api/projects/${pa}/audit`, h(a.token))).json;
  assert.equal(log[0].action, 'edit');
  assert.equal(log[0].who, bEmail);
  assert.equal((await call(`/api/projects/${pa}/members/${b.id}`, h(a.token), 'DELETE')).status, 200);
  assert.equal((await call(`/api/projects/${pa}/tree`, h(b.token))).status, 404);
});

test('a viewer cannot drive the agent over the socket', async () => {
  const a = await signup();
  const b = await signup();
  const pa = await project(a.token);
  const bEmail = (await call('/api/me', h(b.token))).json.user.email;
  await call(`/api/projects/${pa}/members`, h(a.token), 'POST', { email: bEmail, role: 'viewer' });
  const msgs = await socket(`/api/projects/${pa}/agent?token=${b.token}`, [{ type: 'send', text: 'hi' }], 1);
  assert.equal(msgs.at(-1).type, 'error');
  assert.match(msgs.at(-1).message, /только для просмотра/);
});

test('the read-only link shows the project without signing in, until it is switched off', async () => {
  const a = await signup();
  const pa = await project(a.token);
  await call(`/api/projects/${pa}/file`, h(a.token), 'PUT', { path: 'index.html', content: '<h1>shared</h1>' });
  const { key } = (await call(`/api/projects/${pa}/share`, h(a.token), 'POST')).json;
  const s = await call(`/api/shared/${key}`, {});
  assert.equal(s.status, 200);
  assert.equal(s.json.id, pa);
  assert.equal((await call(`/api/shared/${key}/file?path=index.html`, {})).json.content, '<h1>shared</h1>');
  assert.equal((await fetch(BASE + s.json.preview)).status, 200);
  assert.equal((await call(`/api/shared/${key}/file?path=../../meta/token`, {})).status, 404);
  assert.equal((await call(`/api/projects/${pa}/share`, h(a.token), 'DELETE')).status, 200);
  assert.equal((await call(`/api/shared/${key}`, {})).status, 404);
});

test('a symlink planted in a project cannot read or write server files', async () => {
  const id = await project(OWNER_TOKEN);
  symlinkSync(join(DATA, 'meta', 'users.json'), join(DATA, 'projects', id, 'leak.txt'));
  const r = await call(`/api/projects/${id}/file?path=leak.txt`, owner);
  assert.equal(r.status, 404);
  assert.match(r.json.error, /вне проекта/);
  // A dangling link: writing through it would create a file outside the project.
  symlinkSync(join(DATA, 'meta', 'planted.json'), join(DATA, 'projects', id, 'plant.txt'));
  const w = await call(`/api/projects/${id}/file`, owner, 'PUT', { path: 'plant.txt', content: 'x' });
  assert.equal(w.status, 400);
  assert.ok(!readdirSync(join(DATA, 'meta')).includes('planted.json'));
});

test('the daily request limit stops a person after the limit', async () => {
  const a = await signup();
  const pa = await project(a.token);
  const errors: string[] = [];
  for (let i = 0; i < 3; i++) {
    const msgs = await socket(`/api/projects/${pa}/agent?token=${a.token}`, [{ type: 'send', text: 'hi ' + i }], 2, 3000);
    errors.push(...msgs.filter((m) => m.type === 'error').map((m) => String(m.message)));
  }
  assert.ok(errors.some((e) => /лимит запросов исчерпан/.test(e)), errors.join(' | '));
  assert.equal((await call('/api/me', h(a.token))).json.usage.turnsToday, 2);
});

test('terminal of a non-owner runs in the sandbox, or is refused without one', async () => {
  const a = await signup();
  const pa = await project(a.token);
  const pOther = await project(OWNER_TOKEN);
  const me = (await call('/api/me', h(a.token))).json;
  const ws = new WebSocket(`ws://localhost:${PORT}/api/projects/${pa}/terminal?token=${a.token}`);
  let out = '';
  let closed = false;
  ws.on('message', (d) => (out += d.toString()));
  ws.on('close', () => (closed = true));
  await new Promise((r) => ws.on('open', r));
  if (!me.sandbox) {
    for (let i = 0; i < 30 && !closed; i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(closed);
    assert.match(out, /только у владельца/);
    return;
  }
  ws.send(`cat ${DATA}/meta/token; ls ${DATA}/projects; echo "tok=$EFFECT_TOKEN key=$OPENROUTER_API_KEY"; touch mine.txt; echo DONE_$((40+2))\n`);
  for (let i = 0; i < 50 && !out.includes('DONE_42'); i++) await new Promise((r) => setTimeout(r, 100));
  ws.terminate();
  assert.match(out, /DONE_42/);
  assert.doesNotMatch(out, new RegExp(OWNER_TOKEN));
  assert.doesNotMatch(out, /sk-operator-key/);
  assert.doesNotMatch(out, new RegExp(pOther));
  assert.ok(readdirSync(join(DATA, 'projects', pa)).includes('mine.txt'));
});

test('export holds the person’s projects; deleting the account needs the password and removes it all', async () => {
  const email = `del-${PORT}@example.com`;
  const s = await call('/api/auth/signup', { 'content-type': 'application/json' }, 'POST', { email, password: 'password-del' });
  const t = s.json.token;
  const pa = await project(t);
  await call(`/api/projects/${pa}/file`, h(t), 'PUT', { path: 'a.txt', content: 'mine' });
  const ex = await fetch(BASE + '/api/account/export', { headers: h(t) });
  assert.equal(ex.status, 200);
  const dir = mkdtempSync(join(tmpdir(), 'effect-exp-'));
  const file = join(dir, 'x.tgz');
  const { writeFileSync } = await import('node:fs');
  writeFileSync(file, Buffer.from(await ex.arrayBuffer()));
  const list = spawnSync('tar', ['-tzf', file], { encoding: 'utf8' }).stdout;
  assert.match(list, /account\.json/);
  assert.match(list, new RegExp(`${pa}/a\\.txt`));
  assert.equal((await call('/api/account', h(t), 'DELETE', { password: 'nope' })).status, 403);
  assert.equal((await call('/api/account', h(t), 'DELETE', { password: 'password-del' })).status, 200);
  assert.equal((await call('/api/auth/login', { 'content-type': 'application/json' }, 'POST', { email, password: 'password-del' })).status, 401);
  assert.equal((await call(`/api/projects/${pa}/tree`, owner)).status, 404);
  assert.ok(!readdirSync(join(DATA, 'projects')).includes(pa));
  assert.equal((await call('/api/account', owner, 'DELETE', { password: 'x' })).status, 400);
});

/** Opens a socket, sends messages after `hello`, collects up to `want` replies after them. */
function socket(path: string, send: object[], want: number, timeout = 2000): Promise<any[]> {
  return new Promise((done) => {
    const ws = new WebSocket(`ws://localhost:${PORT}${path}`);
    const got: any[] = [];
    let after = 0;
    const finish = () => {
      ws.terminate();
      done(got);
    };
    const timer = setTimeout(finish, timeout);
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString());
      got.push(m);
      if (m.type === 'hello') for (const s of send) ws.send(JSON.stringify(s));
      else if (++after >= want && got.some((x) => x.type === 'error' || x.type === 'turn_end')) {
        clearTimeout(timer);
        finish();
      }
    });
    ws.on('error', () => {});
  });
}
