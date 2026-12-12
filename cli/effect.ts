#!/usr/bin/env node
/**
 * Effect in the terminal: the same agent as the studio, working in the current folder.
 *
 *   effect                     interactive session (plan mode, asks before changes)
 *   effect --act --yolo        execute right away, no confirmations
 *   effect -p "fix the build"  one-shot, prints the result and exits
 */
import { createInterface, emitKeypressEvents, type Interface } from 'node:readline';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { Session, type Mode } from '../engine/agent.ts';
import { lineup, findModel } from '../engine/models.ts';
import { PROVIDERS, isConfigured, shortRef, usableRefs } from '../engine/providers.ts';
import { McpHub, readMcpConfig } from '../engine/mcp.ts';
import type { AgentEvent } from '../engine/tools.ts';

const HOME = join(homedir(), '.effect');

// ── colours ────────────────────────────────────────────────────────────────
const tty = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: string) => (s: string) => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = c('2');
const bold = c('1');
const red = c('31');
const green = c('32');
const yellow = c('33');
const cyan = c('36');
const magenta = c('35');
const prism = (s: string) => (tty ? [...s].map((ch, i) => `\x1b[38;5;${[196, 208, 226, 46, 51, 21, 129][i % 7]}m${ch}`).join('') + '\x1b[0m' : s);

// ── args ───────────────────────────────────────────────────────────────────
type Args = { yolo: boolean; mode: Mode; model?: string; root: string; prompt?: string; cont: boolean; help: boolean };
function parseArgs(argv: string[]): Args {
  const a: Args = { yolo: false, mode: 'plan', root: process.cwd(), cont: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--yolo' || v === '-y') a.yolo = true;
    else if (v === '--act') a.mode = 'act';
    else if (v === '--plan') a.mode = 'plan';
    else if (v === '--model' || v === '-m') a.model = argv[++i];
    else if (v === '--root' || v === '-C') a.root = resolve(argv[++i]);
    else if (v === '-p' || v === '--print') a.prompt = argv[++i];
    else if (v === '-c' || v === '--continue') a.cont = true;
    else if (v === '-h' || v === '--help') a.help = true;
    else if (!v.startsWith('-')) a.prompt = [a.prompt, v].filter(Boolean).join(' ');
  }
  return a;
}

const HELP = `${prism('Effect')} — ИИ-разработчик в терминале

Использование: effect [задача] [флаги]

  -p, --print "задача"   выполнить и выйти (без диалога)
  --act                  сразу выполнять (по умолчанию — режим плана)
  -y, --yolo             не спрашивать разрешений на команды и правки
  -m, --model <id>       модель: spectrum, iris, lumen, aurora, local, astrolabe…
  -C, --root <папка>     рабочая папка (по умолчанию текущая)
  -c, --continue         продолжить прошлую сессию в этой папке

Ключи: переменные окружения или файл ~/.effect/.env
  OPENROUTER_API_KEY=…   бесплатные модели Effect (ключ бесплатный: openrouter.ai)
  OLLAMA_URL=http://localhost:11434/v1   Effect Local
Коннекторы: ~/.effect/mcp.json или ./.effect/mcp.json ({"mcpServers": {...}})

В сессии: /help · Shift+Tab — план/работа · Ctrl+C — остановить`;

// ── env ────────────────────────────────────────────────────────────────────
function loadEnvFile(path: string) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

// ── rendering ──────────────────────────────────────────────────────────────
const TOOL_LABEL: Record<string, (a: any) => string> = {
  list_files: (a) => `Смотрю файлы ${a.path ?? '.'}`,
  read_file: (a) => `Читаю ${a.path}`,
  write_file: (a) => `Пишу ${a.path}`,
  edit_file: (a) => `Правлю ${a.path}`,
  delete_file: (a) => `Удаляю ${a.path}`,
  find_files: (a) => `Ищу файлы ${a.pattern}`,
  search: (a) => `Ищу «${a.pattern}»`,
  run_command: (a) => `${a.background ? 'Запускаю в фоне' : 'Выполняю'} ${a.command}`,
  process_output: (a) => `Вывод процесса ${a.id}`,
  stop_process: (a) => `Останавливаю ${a.id}`,
  web_fetch: (a) => `Открываю ${a.url}`,
  screenshot: (a) => `Скриншот ${a.url}${a.width ? ` (${a.width}px)` : ''}`,
  todo_write: () => 'Обновляю задачи',
  ask_user: () => 'Вопросы',
  propose_plan: () => 'План',
};
const label = (name: string, args: any) => (TOOL_LABEL[name] ? TOOL_LABEL[name](args) : name.startsWith('mcp__') ? `${name.split('__')[1]} → ${name.split('__').slice(2).join('__')}` : name);

class Renderer {
  midLine = false;
  thinking = false;
  out(s: string) {
    process.stdout.write(s);
    this.midLine = !s.endsWith('\n');
  }
  line(s = '') {
    if (this.midLine) process.stdout.write('\n');
    this.clearThinking();
    process.stdout.write(s + '\n');
    this.midLine = false;
  }
  clearThinking() {
    if (this.thinking && tty) process.stdout.write('\r\x1b[2K');
    this.thinking = false;
  }
  event(e: AgentEvent) {
    switch (e.type) {
      case 'reasoning':
        if (tty && !this.thinking && !this.midLine) {
          process.stdout.write(dim('… размышляет'));
          this.thinking = true;
        }
        break;
      case 'text':
        this.clearThinking();
        this.out(String(e.delta));
        break;
      case 'text_reset':
        this.line(dim('↺ ответ прерван, повторяю на другой модели'));
        break;
      case 'message_end':
        if (this.midLine) this.line();
        break;
      case 'notice':
        this.line(yellow('⚠ ' + e.text));
        break;
      case 'tool_start':
        if (e.name === 'ask_user' || e.name === 'propose_plan' || e.name === 'todo_write') break;
        this.line(cyan('● ') + label(String(e.name), e.args));
        break;
      case 'tool_end': {
        if (e.name === 'ask_user' || e.name === 'propose_plan' || e.name === 'todo_write') break;
        const first = String(e.output ?? '').split('\n').find((l) => l.trim()) ?? '';
        this.line(dim('  ⎿ ') + (e.ok ? dim(first.slice(0, 160)) : red(first.slice(0, 300))));
        break;
      }
      case 'todo':
        this.line(bold('Задачи'));
        for (const it of e.items as any[]) this.line(`  ${it.status === 'done' ? green('✓') : it.status === 'in_progress' ? yellow('▸') : dim('○')} ${it.status === 'done' ? dim(it.text) : it.text}`);
        break;
      case 'ask':
        this.line();
        (e.questions as any[]).forEach((q, i) => {
          this.line(magenta(`? ${q.question}`));
          (q.options ?? []).forEach((o: string, j: number) => this.line(`   ${dim(`${i + 1}.${j + 1}`)} ${o}`));
        });
        this.line(dim('Ответьте одним сообщением (можно номерами вариантов).'));
        break;
      case 'plan':
        this.line();
        this.line(bold(prism('▲ ') + 'План: ' + e.title));
        if (e.summary) this.line(dim(String(e.summary)));
        (e.steps as string[]).forEach((s, i) => this.line(`  ${dim(String(i + 1).padStart(2) + '.')} ${s}`));
        if ((e.files as string[])?.length) this.line(dim('  Файлы: ' + (e.files as string[]).join(', ')));
        break;
      case 'file':
        break;
      case 'error':
        this.line(red('✗ ' + e.message));
        break;
      case 'undo':
        this.line(green('↶ Восстановлено: ' + (e.files as string[]).join(', ')));
        break;
    }
  }
}

function fmtTokens(n: number) {
  return n >= 1000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}

// ── main ───────────────────────────────────────────────────────────────────
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return console.log(HELP);
  loadEnvFile(join(HOME, '.env'));
  loadEnvFile(join(args.root, '.env.effect'));

  const r = new Renderer();
  const mcp = new McpHub();
  const mcpConfig = readMcpConfig(join(HOME, 'mcp.json'), join(args.root, '.effect', 'mcp.json'));
  if (Object.keys(mcpConfig).length) {
    for (const s of await mcp.connectAll(mcpConfig)) {
      if (s.status === 'error') r.line(yellow(`⚠ Коннектор ${s.name}: ${s.error}`));
    }
  }

  const sessionFile = join(HOME, 'sessions', createHash('sha1').update(args.root).digest('hex').slice(0, 16) + '.json');
  let rl: Interface | null = null;
  const allowAlways = new Set<string>();
  const interactive = !args.prompt && process.stdin.isTTY;

  let lastEnd: AgentEvent | null = null;
  let lastRef = '';
  const session = new Session({
    root: args.root,
    model: args.model,
    mode: args.prompt ? 'act' : args.mode,
    mcp,
    onEvent: (e) => {
      if (e.type === 'turn_start') lastEnd = null;
      if (e.type === 'turn_end') lastEnd = e;
      if (e.type === 'model') lastRef = String(e.ref);
      r.event(e);
    },
    approve: args.yolo || !interactive ? undefined : async (tool, a) => {
      if (allowAlways.has(tool)) return true;
      r.line();
      const what = tool === 'run_command' ? `выполнить: ${bold(String(a.command))}` : `${label(tool, a)}`;
      const answer = (await questionAsync(rl!, yellow('? ') + `Разрешить ${what}? ${dim('[y — да, n — нет, a — всегда для этого действия]')} `)).trim().toLowerCase();
      if (answer === 'a') allowAlways.add(tool);
      return answer === 'y' || answer === 'a' || answer === 'д' || answer === '';
    },
  });
  if (args.cont && existsSync(sessionFile)) {
    session.load(JSON.parse(readFileSync(sessionFile, 'utf8')));
    if (args.mode === 'act') session.mode = 'act';
  }
  const save = () => {
    mkdirSync(join(HOME, 'sessions'), { recursive: true });
    writeFileSync(sessionFile, JSON.stringify(session.state()));
  };

  if (!usableRefs(session.model, process.env).length) {
    const m = findModel(session.model);
    r.line(red(`✗ Для модели ${m?.name ?? session.model} не настроен провайдер.`));
    r.line(`Добавьте бесплатный ключ OpenRouter: ${cyan('echo OPENROUTER_API_KEY=… >> ~/.effect/.env')}`);
    r.line(dim('или локальную модель: OLLAMA_URL=http://localhost:11434/v1 и --model local'));
    process.exitCode = 1;
    return;
  }

  // One-shot mode.
  if (args.prompt) {
    const status = await session.send(args.prompt);
    r.line();
    save();
    await mcp.close();
    process.exitCode = status === 'done' ? 0 : 1;
    return;
  }

  // Interactive mode.
  const modelName = () => findModel(session.model)?.name ?? session.model;
  r.line(`${prism('▲ Effect')} ${dim('· ИИ-разработчик')}`);
  r.line(dim(`${modelName()} · ${args.root}${mcp.names().length ? ' · коннекторы: ' + mcp.names().join(', ') : ''}`));
  r.line(dim(`/help — команды · Shift+Tab — план/работа${args.yolo ? ' · без подтверждений' : ''}`));
  r.line();

  rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true, historySize: 200 });
  emitKeypressEvents(process.stdin, rl);
  const prompt = () => {
    rl!.setPrompt(`${session.mode === 'plan' ? magenta('план') : green('работа')} ${bold('›')} `);
    rl!.prompt(true);
  };
  process.stdin.on('keypress', (_s, key) => {
    if (key?.name === 'tab' && key.shift && !session.running) {
      session.mode = session.mode === 'plan' ? 'act' : 'plan';
      process.stdout.write('\r\x1b[2K');
      prompt();
    }
  });
  let lastSigint = 0;
  rl.on('SIGINT', () => {
    if (session.running) {
      session.stop();
      r.line(yellow('■ Остановлено'));
      return;
    }
    if (Date.now() - lastSigint < 1500) return finish();
    lastSigint = Date.now();
    r.line(dim('Ещё раз Ctrl+C — выйти'));
    prompt();
  });

  let pendingPlan = false;
  const finish = async () => {
    save();
    await mcp.close();
    rl?.close();
    process.exit(0);
  };

  const runTurn = async (fn: () => Promise<string>) => {
    rl!.pause();
    const status = await fn();
    r.line();
    const end = lastEnd as AgentEvent | null;
    if (end) {
      const u = end.usage as { input: number; output: number };
      const saved = Number(end.saved);
      r.line(dim(`✓ ${(Number(end.ms) / 1000).toFixed(1)} с · ${fmtTokens(u.input)}→${fmtTokens(u.output)} токенов${saved >= 0.005 ? ` · сэкономлено $${saved.toFixed(2)}` : ''}${lastRef ? ' · ' + shortRef(lastRef) : ''}`));
    }
    pendingPlan = status === 'waiting_plan';
    if (pendingPlan) r.line(`${bold('Выполнить план?')} ${dim('Enter или «да» — выполнить, или напишите, что изменить')}`);
    save();
    rl!.resume();
    prompt();
  };

  rl.on('line', async (raw) => {
    const text = raw.trim();
    if (session.running) return;
    if (pendingPlan && (text === '' || /^(да|д|y|yes|ок|ok|го|давай|выполняй)$/i.test(text))) {
      pendingPlan = false;
      return runTurn(() => session.approvePlan());
    }
    if (!text) return prompt();
    if (text.startsWith('/')) return command(text);
    pendingPlan = false;
    return runTurn(() => session.send(text));
  });

  const command = async (text: string) => {
    const [cmd, ...rest] = text.slice(1).split(/\s+/);
    const arg = rest.join(' ');
    switch (cmd) {
      case 'help':
        r.line(HELP.split('\n').slice(-1)[0]);
        r.line(`/plan · /act — режим    /model [id] — модель    /models — список\n/undo — откатить последние правки    /clear — новая сессия\n/mcp — коннекторы    /cost — расход    /exit — выход`);
        break;
      case 'plan':
      case 'act':
        session.mode = cmd;
        break;
      case 'models':
        for (const m of lineup()) {
          const ok = usableRefs(m.id, process.env).length > 0;
          r.line(`${m.id === session.model ? green('●') : ok ? '○' : dim('○')} ${bold(m.id.padEnd(10))} ${m.name.padEnd(18)} ${dim(m.tag)}${ok ? '' : dim('  (нет ключа)')}`);
        }
        r.line(dim('Провайдеры: ' + PROVIDERS.map((p) => (isConfigured(p, process.env) ? green(p.name) : dim(p.name))).join(' · ')));
        break;
      case 'model':
        if (!arg) r.line(`Модель: ${modelName()}`);
        else if (!findModel(arg) && !arg.includes(':')) r.line(red('Нет такой модели. /models — список.'));
        else {
          session.model = arg;
          r.line(`Модель: ${modelName()}`);
        }
        break;
      case 'undo': {
        const files = await session.undo();
        if (!files.length) r.line(dim('Нечего откатывать.'));
        break;
      }
      case 'clear':
        session.messages = [];
        r.line(dim('Новая сессия.'));
        break;
      case 'mcp':
        if (!mcp.status().length) r.line(dim('Коннекторов нет. Добавьте их в ~/.effect/mcp.json'));
        for (const s of mcp.status()) r.line(`${s.status === 'connected' ? green('●') : red('●')} ${bold(s.name)} ${dim(s.status === 'connected' ? `${s.tools.length} инструментов` : s.error ?? s.status)}`);
        break;
      case 'cost': {
        const u = session.usage;
        r.line(`Токены: ${fmtTokens(u.input)} вход · ${fmtTokens(u.output)} выход · сэкономлено ≈ $${((u.input * 3 + u.output * 15) / 1e6).toFixed(2)}`);
        break;
      }
      case 'exit':
      case 'quit':
        return finish();
      default:
        r.line(red(`Неизвестная команда /${cmd}. /help — список.`));
    }
    prompt();
  };

  prompt();
}

function questionAsync(rl: Interface, q: string): Promise<string> {
  return new Promise((done) => {
    rl.resume();
    rl.question(q, (a) => {
      rl.pause();
      done(a);
    });
  });
}

main().catch((e) => {
  console.error(red('✗ ' + (e instanceof Error ? e.message : String(e))));
  process.exit(1);
});
