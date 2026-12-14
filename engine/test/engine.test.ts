import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Session } from '../agent.ts';
import { activeCooldowns, complete, resetCooldowns } from '../providers.ts';
import { lineup } from '../models.ts';
import { McpHub } from '../mcp.ts';
import { ENV, fakeFetch, tempDir } from './helpers.ts';

beforeEach(() => resetCooldowns());

test('router switches to the next free model on a rate limit and says so', async () => {
  const { fetch, requests } = fakeFetch([{ status: 429 }, { text: 'привет' }]);
  const notices: string[] = [];
  const r = await complete({ model: 'spectrum', messages: [{ role: 'user', content: 'hi' }], env: ENV, fetch, hooks: { notice: (t) => notices.push(t) } });
  assert.equal(r.message.content, 'привет');
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.model, 'nvidia/nemotron-3-ultra-550b-a55b:free');
  assert.notEqual(requests[1].body.model, requests[0].body.model);
  assert.match(notices[0], /лимит запросов/);
});

test('a rate-limited route is reported as paused with its reason', async () => {
  const { fetch } = fakeFetch([{ status: 429 }, { text: 'ok' }]);
  const before = Date.now();
  await complete({ model: 'spectrum', messages: [{ role: 'user', content: 'hi' }], env: ENV, fetch });
  const paused = activeCooldowns();
  assert.equal(paused.length, 1);
  assert.match(paused[0].ref, /nemotron/);
  assert.equal(paused[0].status, 429);
  assert.ok(paused[0].until > before);
  assert.equal(activeCooldowns(paused[0].until + 1).length, 0);
});

test('router explains which env var is missing when no provider is configured', async () => {
  await assert.rejects(complete({ model: 'spectrum', messages: [{ role: 'user', content: 'hi' }], env: {} }), /OPENROUTER_API_KEY/);
});

test('env override replaces a model line-up', () => {
  const m = lineup({ EFFECT_MODEL_SPECTRUM: 'groq:a, ollama:b' }).find((x) => x.id === 'spectrum')!;
  assert.deepEqual(m.candidates, ['groq:a', 'ollama:b']);
});

test('act mode: agent writes a file, then undo removes it', async () => {
  const root = tempDir();
  const { fetch } = fakeFetch([{ tools: [{ name: 'write_file', args: { path: 'src/a.ts', content: 'export const a = 1;\n' } }] }, { text: 'Готово' }]);
  const events: any[] = [];
  const s = new Session({ root, mode: 'act', env: ENV, fetch, onEvent: (e) => events.push(e) });
  const status = await s.send('создай файл');
  assert.equal(status, 'done');
  assert.equal(readFileSync(join(root, 'src/a.ts'), 'utf8'), 'export const a = 1;\n');
  const end = events.find((e) => e.type === 'turn_end');
  assert.deepEqual(end.changed, ['src/a.ts']);
  assert.ok(end.saved > 0);
  assert.deepEqual(await s.undo(), ['src/a.ts']);
  assert.equal(existsSync(join(root, 'src/a.ts')), false);
});

test('plan mode: write tools are not offered, propose_plan waits, approval switches to act', async () => {
  const root = tempDir();
  const { fetch, requests } = fakeFetch([
    { tools: [{ name: 'ask_user', args: { questions: [{ question: 'React или Vue?', options: ['React', 'Vue'] }] } }] },
    { tools: [{ name: 'propose_plan', args: { title: 'Todo', steps: ['Создать проект', 'Проверить'] } }] },
    { tools: [{ name: 'write_file', args: { path: 'index.html', content: '<h1>hi</h1>' } }] },
    { text: 'Сделано' },
  ]);
  const events: any[] = [];
  const s = new Session({ root, env: ENV, fetch, onEvent: (e) => events.push(e) });
  assert.equal(s.mode, 'plan');
  assert.equal(await s.send('сделай todo-приложение'), 'waiting_answer');
  const offered = requests[0].body.tools.map((t: any) => t.function.name);
  assert.ok(offered.includes('propose_plan') && offered.includes('read_file'));
  assert.ok(!offered.includes('write_file') && !offered.includes('run_command'));
  assert.ok(events.some((e) => e.type === 'ask'));
  assert.equal(await s.send('React'), 'waiting_plan');
  assert.ok(events.some((e) => e.type === 'plan' && e.steps.length === 2));
  assert.equal(existsSync(join(root, 'index.html')), false);
  assert.equal(await s.approvePlan(), 'done');
  assert.equal(s.mode, 'act');
  const actTools = requests[2].body.tools.map((t: any) => t.function.name);
  assert.ok(actTools.includes('write_file') && !actTools.includes('propose_plan'));
  assert.equal(readFileSync(join(root, 'index.html'), 'utf8'), '<h1>hi</h1>');
});

test('a write tool called in plan mode is refused, not executed', async () => {
  const root = tempDir();
  const { fetch } = fakeFetch([{ tools: [{ name: 'write_file', args: { path: 'x.txt', content: 'x' } }] }, { text: 'ок' }]);
  const s = new Session({ root, env: ENV, fetch });
  await s.send('сделай');
  assert.equal(existsSync(join(root, 'x.txt')), false);
  const toolMsg = s.messages.find((m) => m.role === 'tool')!;
  assert.match(String(toolMsg.content), /режиме плана/);
});

test('edit_file refuses ambiguous matches; paths cannot escape the project', async () => {
  const root = tempDir();
  writeFileSync(join(root, 'a.txt'), 'x\nx\n');
  const { fetch } = fakeFetch([
    { tools: [{ name: 'edit_file', args: { path: 'a.txt', old_string: 'x', new_string: 'y' } }, { name: 'read_file', args: { path: '../../etc/passwd' } }] },
    { text: 'ок' },
  ]);
  const s = new Session({ root, mode: 'act', env: ENV, fetch });
  await s.send('правь');
  const tools = s.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.match(tools[0], /встречается 2 раз/);
  assert.match(tools[1], /вне проекта/);
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'x\nx\n');
});

test('run_command runs in the project root and reports the exit code', async () => {
  const root = tempDir();
  const { fetch } = fakeFetch([{ tools: [{ name: 'run_command', args: { command: 'echo hello > out.txt && cat out.txt && exit 3' } }] }, { text: 'ок' }]);
  const s = new Session({ root, mode: 'act', env: ENV, fetch });
  await s.send('запусти');
  const out = String(s.messages.find((m) => m.role === 'tool')!.content);
  assert.match(out, /Код выхода: 3/);
  assert.match(out, /hello/);
  assert.equal(readFileSync(join(root, 'out.txt'), 'utf8'), 'hello\n');
});

test('a symlink inside the project cannot lead outside it', async () => {
  const outside = tempDir();
  writeFileSync(join(outside, 'secret.txt'), 'SECRET');
  const root = tempDir();
  symlinkSync(join(outside, 'secret.txt'), join(root, 'link.txt'));
  symlinkSync(outside, join(root, 'dirlink'));
  symlinkSync(join(outside, 'not-yet.txt'), join(root, 'dangling.txt'));
  const { fetch } = fakeFetch([
    { tools: [{ name: 'read_file', args: { path: 'link.txt' } }, { name: 'write_file', args: { path: 'dirlink/new.txt', content: 'x' } }, { name: 'write_file', args: { path: 'dangling.txt', content: 'x' } }] },
    { text: 'ок' },
  ]);
  const s = new Session({ root, mode: 'act', env: ENV, fetch });
  await s.send('читай');
  const tools = s.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.match(tools[0], /вне проекта/);
  assert.doesNotMatch(tools[0], /SECRET/);
  assert.match(tools[1], /вне проекта/);
  assert.ok(!existsSync(join(outside, 'new.txt')));
  assert.match(tools[2], /вне проекта/);
  assert.ok(!existsSync(join(outside, 'not-yet.txt')));
});

test('exec policy: commands can be switched off, wrapped, and get a clean environment', async () => {
  const off = tempDir();
  const r1 = fakeFetch([{ tools: [{ name: 'run_command', args: { command: 'touch ran.txt' } }] }, { text: 'ок' }]);
  const s1 = new Session({ root: off, mode: 'act', env: ENV, fetch: r1.fetch, exec: { allowed: false, reason: 'Команды выключены для теста' } });
  await s1.send('запусти');
  assert.match(String(s1.messages.find((m) => m.role === 'tool')!.content), /Команды выключены для теста/);
  assert.ok(!existsSync(join(off, 'ran.txt')));

  const root = tempDir();
  const wrapped: string[][] = [];
  const r2 = fakeFetch([{ tools: [{ name: 'run_command', args: { command: 'echo "v=${SECRET_X:-none}"' } }] }, { text: 'ок' }]);
  const s2 = new Session({
    root,
    mode: 'act',
    env: ENV,
    fetch: r2.fetch,
    exec: { allowed: true, env: { PATH: process.env.PATH }, wrap: (argv) => (wrapped.push(argv), ['env', 'WRAPPED=1', ...argv]) },
  });
  process.env.SECRET_X = 'leak';
  try {
    await s2.send('запусти');
  } finally {
    delete process.env.SECRET_X;
  }
  assert.deepEqual(wrapped[0].slice(0, 2), ['bash', '-lc']);
  assert.match(String(s2.messages.find((m) => m.role === 'tool')!.content), /v=none/);
});

test('a denied approval stops the tool', async () => {
  const root = tempDir();
  const { fetch } = fakeFetch([{ tools: [{ name: 'write_file', args: { path: 'a.txt', content: 'a' } }] }, { text: 'ок' }]);
  const s = new Session({ root, mode: 'act', env: ENV, fetch, approve: async () => false });
  await s.send('запиши');
  assert.equal(existsSync(join(root, 'a.txt')), false);
});

test('MCP: a stdio server tool becomes an agent tool and runs', async () => {
  const hub = new McpHub();
  const status = await hub.connectAll({ demo: { command: process.execPath, args: [join(import.meta.dirname, 'mcp-fixture.ts')] } });
  try {
    assert.equal(status[0].status, 'connected', status[0].error);
    const tool = hub.tools().find((t) => t.def.function.name === 'mcp__demo__add')!;
    assert.ok(tool);
    const root = tempDir();
    const { fetch } = fakeFetch([{ tools: [{ name: 'mcp__demo__add', args: { a: 2, b: 3 } }] }, { text: 'ок' }]);
    const s = new Session({ root, mode: 'act', env: ENV, fetch, mcp: hub });
    await s.send('сложи');
    assert.equal(String(s.messages.find((m) => m.role === 'tool')!.content), '5');
  } finally {
    await hub.close();
  }
});
