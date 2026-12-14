#!/usr/bin/env node
/**
 * End-to-end test of the developer studio against a real Effect Server, with a fake
 * OpenAI-compatible model (no network, no keys):
 *
 *   landing → "Открыть студию" → token login → task → plan card → approve → file written
 *   → file visible in the workspace, and the status tab lists the model as working.
 *
 * Needs `npm run build:static` first and Playwright's Chromium.  Run: npm run test:studio
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const ROOT = resolve(fileURLToPath(import.meta.url), '../../..');
const TOKEN = 'e2e-token';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

/** Fake model: in plan mode it proposes a plan, in act mode it writes hello.txt, then says done. */
function startFakeModel() {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const b = JSON.parse(body || '{}');
      const names = (b.tools ?? []).map((t) => t.function.name);
      const msgs = b.messages ?? [];
      const last = msgs[msgs.length - 1] ?? {};
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (o) => res.write('data: ' + JSON.stringify(o) + '\n\n');
      const call = (name, args) =>
        send({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c' + Date.now(), function: { name, arguments: JSON.stringify(args) } }] } }] });
      if (last.role === 'user' && names.includes('propose_plan'))
        call('propose_plan', { title: 'Привет', summary: 'Создать файл hello.txt', steps: ['Создать hello.txt'], files: ['hello.txt'] });
      else if (last.role === 'user') call('write_file', { path: 'hello.txt', content: 'привет из e2e' });
      else send({ choices: [{ delta: { content: 'Готово.' } }] });
      send({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } });
      res.end('data: [DONE]\n\n');
    });
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server)));
}

async function waitFor(url, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Сервер не поднялся: ' + url);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`${ok ? 'ok    ' : 'FAIL  '} ${name}${detail ? ' — ' + detail : ''}`);
};

const model = await startFakeModel();
const data = mkdtempSync(join(tmpdir(), 'effect-e2e-'));
const port = 8900 + Math.floor(Math.random() * 90);
const base = `http://127.0.0.1:${port}`;
const srv = spawn(process.execPath, ['server/index.ts'], {
  cwd: ROOT,
  env: {
    ...process.env,
    PORT: String(port),
    DATA_DIR: data,
    EFFECT_TOKEN: TOKEN,
    OPENAI_COMPAT_URL: `http://127.0.0.1:${model.address().port}`,
    EFFECT_MODEL_SPECTRUM: 'custom:fake',
    OPENROUTER_API_KEY: '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
srv.stdout.on('data', (d) => (log += d));
srv.stderr.on('data', (d) => (log += d));

let browser;
try {
  await waitFor(base + '/api/health');
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  const root = await page.goto(base + '/');
  check('корень сервера открывает лендинг Effect', page.url().endsWith('/effect') && root.ok());

  await page.click('.lx-hero .lx-btn');
  await page.waitForSelector('input[type=password]', { timeout: 15_000 });
  check('кнопка «Открыть студию» ведёт на вход', page.url().includes('/effect/studio'));

  await page.fill('input[type=password]', TOKEN);
  await page.click('button[type=submit]');
  await page.waitForSelector('.dx-hello', { timeout: 15_000 });
  check('вход по токену', true);

  await page.fill('.dx-composer textarea', 'Создай файл hello.txt');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.dx-plan', { timeout: 20_000 });
  check('режим «План»: агент показывает план и ждёт', (await page.textContent('.dx-plan')).includes('hello.txt'));

  const projects = readdirSync(join(data, 'projects'));
  const file = join(data, 'projects', projects[0], 'hello.txt');
  let before = true;
  try {
    readFileSync(file);
  } catch {
    before = false;
  }
  check('до одобрения файлы не меняются', !before);

  await page.click('.dx-plan .dx-btn.primary');
  await page.waitForFunction(() => document.body.innerText.includes('Готово.'), null, { timeout: 30_000 });
  check('после одобрения агент записал файл', readFileSync(file, 'utf8') === 'привет из e2e');

  await page.click('.dx-ws-tabs button:has-text("Файлы")');
  await page.waitForSelector('.dx-tree button:has-text("hello.txt")', { timeout: 10_000 });
  check('файл виден в рабочей области', true);

  const status = await page.evaluate(async () => (await fetch('/api/status')).json());
  const spectrum = status.models.find((m) => m.id === 'spectrum');
  check('статус: модель работает и путь виден', spectrum.available && spectrum.routes[0]?.provider === 'custom');

  if (process.env.E2E_SHOTS) {
    await page.click('button:has-text("Настройки")');
    await page.click('.dx-seg button:has-text("Статус")');
    await page.waitForTimeout(300);
    await page.screenshot({ path: join(process.env.E2E_SHOTS, 'studio-status.png') });
  }

  check('без ошибок JavaScript на странице', errors.length === 0, errors.join(' | '));
} catch (e) {
  check('сценарий выполнен до конца', false, e.message);
  console.log('\n--- лог сервера ---\n' + log.slice(-3000));
} finally {
  await browser?.close();
  // Let the server finish its last writes before the data folder is removed.
  const exited = new Promise((r) => srv.once('exit', r));
  srv.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  model.close();
  rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} проверок пройдено`);
process.exit(failed ? 1 : 0);
