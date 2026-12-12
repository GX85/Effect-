import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import WebSocket from 'ws';

const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const TOKEN = 'test-token-123';
let srv: ChildProcess;

before(async () => {
  srv = spawn(process.execPath, [resolve(import.meta.dirname, '../index.ts')], {
    env: { ...process.env, PORT: String(PORT), EFFECT_TOKEN: TOKEN, DATA_DIR: mkdtempSync(join(tmpdir(), 'effect-srv-')), EFFECT_STATIC: '/nonexistent' },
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

const bearer = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
const cookie = 'effect_token=' + TOKEN;

async function newProject(): Promise<string> {
  const r = await fetch(BASE + '/api/projects', { method: 'POST', headers: bearer, body: JSON.stringify({ name: 't' }) });
  return ((await r.json()) as { id: string }).id;
}

test('API needs the token', async () => {
  assert.equal((await fetch(BASE + '/api/projects')).status, 401);
  assert.equal((await fetch(BASE + '/api/projects', { headers: bearer })).status, 200);
});

test('CORS never allows credentials', async () => {
  const r = await fetch(BASE + '/api/projects', { headers: { ...bearer, origin: 'https://evil.example' } });
  assert.equal(r.headers.get('access-control-allow-credentials'), null);
});

test('a cookie alone cannot change state from another origin', async () => {
  const evil = await fetch(BASE + '/api/projects', { method: 'POST', headers: { cookie, origin: 'https://evil.example', 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(evil.status, 401);
  const noOrigin = await fetch(BASE + '/api/projects', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noOrigin.status, 401);
  const own = await fetch(BASE + '/api/projects', { method: 'POST', headers: { cookie, origin: BASE, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(own.status, 200);
});

function wsStatus(url: string, headers: Record<string, string>): Promise<'open' | number> {
  return new Promise((done) => {
    const ws = new WebSocket(url, { headers });
    ws.on('open', () => {
      ws.close();
      done('open');
    });
    ws.on('unexpected-response', (_req, res) => done(res.statusCode ?? 0));
    ws.on('error', () => {});
  });
}

test('agent socket refuses a cookie from a foreign origin', async () => {
  const id = await newProject();
  const url = `ws://localhost:${PORT}/api/projects/${id}/agent`;
  assert.equal(await wsStatus(url, { cookie, origin: 'http://localhost:5100' }), 401);
  assert.equal(await wsStatus(url, { cookie, origin: BASE }), 'open');
  assert.equal(await wsStatus(url + '?token=' + TOKEN, {}), 'open');
});

test('previews need the project key and run sandboxed', async () => {
  const id = await newProject();
  await fetch(BASE + `/api/projects/${id}/file`, { method: 'PUT', headers: bearer, body: JSON.stringify({ path: 'index.html', content: '<h1>hi</h1>' }) });
  const { preview } = (await (await fetch(BASE + `/api/projects/${id}/session`, { headers: bearer })).json()) as { preview: string };
  assert.equal((await fetch(BASE + `/p/${id}/wrongkey/`)).status, 404);
  const ok = await fetch(BASE + preview);
  assert.equal(ok.status, 200);
  assert.equal(await ok.text(), '<h1>hi</h1>');
  assert.match(ok.headers.get('content-security-policy') ?? '', /^sandbox /);
  assert.doesNotMatch(ok.headers.get('content-security-policy') ?? '', /allow-same-origin/);
});

test('file API stays inside the project', async () => {
  const id = await newProject();
  const r = await fetch(BASE + `/api/projects/${id}/file?path=../../meta/token`, { headers: bearer });
  assert.equal(r.status, 404);
  assert.match(((await r.json()) as { error: string }).error, /вне проекта/);
});

test('terminal resizes silently and survives an abrupt disconnect', async () => {
  const id = await newProject();
  const ws = new WebSocket(`ws://localhost:${PORT}/api/projects/${id}/terminal?token=${TOKEN}`);
  let out = '';
  ws.on('message', (d) => (out += d.toString()));
  await new Promise((r) => ws.on('open', r));
  ws.send('\u0000resize:97x31');
  await new Promise((r) => setTimeout(r, 300));
  ws.send('stty size; echo DONE_$((40+2))\n');
  for (let i = 0; i < 50 && !out.includes('DONE_42'); i++) await new Promise((r) => setTimeout(r, 100));
  assert.match(out, /31 97/);
  assert.doesNotMatch(out, /stty cols/);
  ws.terminate();
  // Tabs close while input is still in flight; the shell dies with it unread,
  // which resets the pipes under the server.
  for (let i = 0; i < 6; i++) {
    const t = new WebSocket(`ws://localhost:${PORT}/api/projects/${id}/terminal?token=${TOKEN}`);
    await new Promise((r) => t.on('open', r));
    await new Promise((r) => setTimeout(r, 150));
    for (let k = 0; k < 20; k++) t.send(`\u0000resize:${80 + k}x${24 + k}`);
    t.send('x'.repeat(300_000));
    if (i % 2) t.terminate();
    else t.close();
  }
  await new Promise((r) => setTimeout(r, 600));
  assert.equal((await fetch(BASE + '/api/health')).status, 200);
});
