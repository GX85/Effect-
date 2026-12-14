/**
 * The agent's built-in tools. Every path is resolved inside the workspace root; writes go
 * through the undo journal so any turn can be rolled back.
 */
import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import { promises as fs, existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createRequire } from 'node:module';
import type { ToolDef } from './providers.ts';

export const IGNORED = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.vinext', '.turbo', '.cache', 'coverage', '.effect', '__pycache__', '.venv', 'target']);
const MAX_OUTPUT = 30_000;

export type AgentEvent = Record<string, unknown> & { type: string };

/** How shell commands may run. The host decides per person: a sandbox wrapper, a clean
 *  environment without its own secrets, a time cap, or no commands at all. */
export type ExecPolicy = {
  allowed: boolean;
  /** Shown to the agent (and through it to the person) when commands are off. */
  reason?: string;
  /** Turns ['bash', '-lc', cmd] into the argv that actually runs, e.g. inside bubblewrap. */
  wrap?: (argv: string[], cwd: string) => string[];
  env?: Record<string, string | undefined>;
  maxSeconds?: number;
};

export type ToolContext = {
  root: string;
  exec?: ExecPolicy;
  journal: Journal;
  signal?: AbortSignal;
  emit: (e: AgentEvent) => void;
  processes: Map<string, BackgroundProcess>;
  /** Ask a vision model about an image (base64 PNG). */
  vision?: (pngBase64: string, question: string) => Promise<string>;
};

export type Tool = {
  def: ToolDef;
  /** Read-only tools are allowed in plan mode and never need approval. */
  readOnly: boolean;
  /** Stops the turn and waits for the person (ask_user, propose_plan). */
  pauses?: boolean;
  run: (args: any, ctx: ToolContext) => Promise<string>;
};

export class ToolError extends Error {}

const within = (root: string, abs: string) => abs === root || abs.startsWith(root.endsWith(sep) ? root : root + sep);

/** The real location of a path that may not exist yet. A symlink, even one whose target does
 *  not exist (yet), counts as its target; a missing name counts as its resolved parent + name. */
function realOf(abs: string, depth = 0): string {
  try {
    return realpathSync(abs);
  } catch {
    /* missing, or a dangling link */
  }
  try {
    if (depth < 40 && lstatSync(abs).isSymbolicLink()) return realOf(resolve(dirname(abs), readlinkSync(abs)), depth + 1);
  } catch {
    /* does not exist at all */
  }
  const parent = dirname(abs);
  return parent === abs ? abs : join(realOf(parent, depth), basename(abs));
}

/** Resolves a path inside the project. A symlink (say, in an imported repo) that leads
 *  outside the project is refused like `../`. */
export function inside(root: string, p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) throw new ToolError('Нужен путь (path).');
  const abs = resolve(root, p.trim());
  if (!within(root, abs) || !within(realOf(root), realOf(abs))) throw new ToolError(`Путь вне проекта: ${p}`);
  return abs;
}

/** Spawns `bash -lc command` under the host's exec policy. */
export function spawnCommand(command: string, cwd: string, exec: ExecPolicy | undefined, extraEnv: Record<string, string>): ChildProcessByStdio<null, Readable, Readable> {
  if (exec && !exec.allowed) throw new ToolError(exec.reason || 'Команды на этом сервере отключены.');
  const argv = ['bash', '-lc', command];
  const [cmd, ...args] = exec?.wrap ? exec.wrap(argv, cwd) : argv;
  return spawn(cmd, args, { cwd, env: { ...(exec?.env ?? process.env), ...extraEnv } as unknown as NodeJS.ProcessEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

const rel = (root: string, abs: string) => relative(root, abs).split(sep).join('/') || '.';

export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text;
  const half = Math.floor(max / 2);
  return `${text.slice(0, half)}\n\n… [пропущено ${text.length - max} символов] …\n\n${text.slice(-half)}`;
}

/** Remembers the content each file had before the agent touched it, per turn. */
export class Journal {
  turns: { id: string; files: Map<string, string | null> }[] = [];
  begin(id: string) {
    this.turns.push({ id, files: new Map() });
  }
  async record(abs: string) {
    const turn = this.turns[this.turns.length - 1];
    if (!turn || turn.files.has(abs)) return;
    turn.files.set(abs, existsSync(abs) ? await fs.readFile(abs, 'utf8') : null);
  }
  /** Files changed in the last turn, relative to `root`. */
  changed(root: string): string[] {
    const turn = this.turns[this.turns.length - 1];
    return turn ? [...turn.files.keys()].map((f) => rel(root, f)) : [];
  }
  /** Restores the last turn that changed something. Returns the restored paths. */
  async undo(root: string): Promise<string[]> {
    while (this.turns.length) {
      const turn = this.turns.pop()!;
      if (!turn.files.size) continue;
      for (const [abs, before] of turn.files) {
        if (before === null) await fs.rm(abs, { force: true });
        else {
          await fs.mkdir(dirname(abs), { recursive: true });
          await fs.writeFile(abs, before);
        }
      }
      return [...turn.files.keys()].map((f) => rel(root, f));
    }
    return [];
  }
}

export async function* walk(root: string, dir = root, depth = Infinity): AsyncGenerator<{ abs: string; dir: boolean; level: number }> {
  const level = rel(root, dir) === '.' ? 0 : rel(root, dir).split('/').length;
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
  for (const e of entries) {
    if (IGNORED.has(e.name) || e.name === '.DS_Store') continue;
    const abs = join(dir, e.name);
    yield { abs, dir: e.isDirectory(), level };
    if (e.isDirectory() && level + 1 < depth) yield* walk(root, abs, depth);
  }
}

function globRegex(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if (c === '{') {
      const end = glob.indexOf('}', i);
      re += '(' + glob.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|[\]\\]/g, '\\$&')).join('|') + ')';
      i = end;
    } else re += c.replace(/[.+^$()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + (glob.includes('/') ? '' : '(?:.*/)?') + re + '$');
}

export type BackgroundProcess = { id: string; command: string; child: ChildProcess; output: string; exit: number | null };

function runShell(command: string, cwd: string, timeoutMs: number, signal: AbortSignal | undefined, exec: ExecPolicy | undefined): Promise<{ code: number | null; output: string; timedOut: boolean }> {
  const child = spawnCommand(command, cwd, exec, { CI: '1', FORCE_COLOR: '0' });
  return new Promise((done) => {
    let output = '';
    let timedOut = false;
    const add = (b: Buffer) => {
      output += b.toString();
      if (output.length > MAX_OUTPUT * 4) output = output.slice(-MAX_OUTPUT * 2);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const kill = () => {
      try {
        process.kill(-child.pid!, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    signal?.addEventListener('abort', kill, { once: true });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', kill);
      done({ code, output, timedOut });
    });
  });
}

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>|<\/(p|div|h\d|li|tr|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n\n')
    .trim();
}

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

const str = (description: string) => ({ type: 'string', description });
const num = (description: string) => ({ type: 'number', description });

export const TOOLS: Tool[] = [
  {
    readOnly: true,
    def: fn('list_files', 'Показать дерево файлов проекта (без node_modules, .git, dist).', { path: str('Папка относительно корня, по умолчанию корень'), depth: num('Глубина, по умолчанию 3') }),
    async run({ path = '.', depth = 3 }, ctx) {
      const base = inside(ctx.root, path);
      const lines: string[] = [];
      for await (const e of walk(ctx.root, base, Number(depth) || 3)) {
        if (lines.length >= 500) {
          lines.push('… (список обрезан)');
          break;
        }
        lines.push(`${'  '.repeat(e.level - (rel(ctx.root, base) === '.' ? 0 : rel(ctx.root, base).split('/').length))}${e.abs.slice(e.abs.lastIndexOf(sep) + 1)}${e.dir ? '/' : ''}`);
      }
      return lines.length ? lines.join('\n') : '(пусто)';
    },
  },
  {
    readOnly: true,
    def: fn('read_file', 'Прочитать файл с номерами строк. Для больших файлов используйте offset и limit.', { path: str('Путь к файлу'), offset: num('С какой строки (с 1)'), limit: num('Сколько строк, по умолчанию 2000') }, ['path']),
    async run({ path, offset = 1, limit = 2000 }, ctx) {
      const abs = inside(ctx.root, path);
      const text = await fs.readFile(abs, 'utf8').catch(() => {
        throw new ToolError(`Файл не найден: ${path}`);
      });
      const lines = text.split('\n');
      const start = Math.max(1, Number(offset) || 1);
      const end = Math.min(lines.length, start - 1 + (Number(limit) || 2000));
      const body = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join('\n');
      const more = end < lines.length ? `\n… ещё ${lines.length - end} строк (offset=${end + 1})` : '';
      return clip(body + more, 60_000);
    },
  },
  {
    readOnly: false,
    def: fn('write_file', 'Создать файл или полностью перезаписать его. Для точечных правок используйте edit_file.', { path: str('Путь к файлу'), content: str('Полное содержимое файла') }, ['path', 'content']),
    async run({ path, content }, ctx) {
      const abs = inside(ctx.root, path);
      if (typeof content !== 'string') throw new ToolError('content должен быть строкой.');
      await ctx.journal.record(abs);
      const existed = existsSync(abs);
      await fs.mkdir(dirname(abs), { recursive: true });
      await fs.writeFile(abs, content);
      ctx.emit({ type: 'file', path: rel(ctx.root, abs), action: existed ? 'write' : 'create' });
      return `${existed ? 'Перезаписан' : 'Создан'} ${rel(ctx.root, abs)} (${content.split('\n').length} строк)`;
    },
  },
  {
    readOnly: false,
    def: fn(
      'edit_file',
      'Заменить фрагмент в файле. old_string должен встречаться ровно один раз (или задайте replace_all). Копируйте фрагмент точно, с отступами, без номеров строк.',
      { path: str('Путь к файлу'), old_string: str('Точный фрагмент, который заменить'), new_string: str('Новый фрагмент'), replace_all: { type: 'boolean', description: 'Заменить все вхождения' } },
      ['path', 'old_string', 'new_string'],
    ),
    async run({ path, old_string, new_string, replace_all }, ctx) {
      const abs = inside(ctx.root, path);
      const text = await fs.readFile(abs, 'utf8').catch(() => {
        throw new ToolError(`Файл не найден: ${path}. Чтобы создать файл, используйте write_file.`);
      });
      if (!old_string) throw new ToolError('old_string пустой.');
      const count = text.split(old_string).length - 1;
      if (count === 0) throw new ToolError('old_string не найден. Перечитайте файл (read_file) и скопируйте фрагмент точно.');
      if (count > 1 && !replace_all) throw new ToolError(`old_string встречается ${count} раз. Добавьте больше контекста или replace_all: true.`);
      await ctx.journal.record(abs);
      const next = replace_all ? text.split(old_string).join(new_string) : text.replace(old_string, () => new_string);
      await fs.writeFile(abs, next);
      const added = new_string.split('\n').length;
      const removed = old_string.split('\n').length;
      ctx.emit({ type: 'file', path: rel(ctx.root, abs), action: 'edit', added, removed });
      return `Изменён ${rel(ctx.root, abs)}: −${removed} +${added} строк${replace_all && count > 1 ? ` (${count} мест)` : ''}`;
    },
  },
  {
    readOnly: false,
    def: fn('delete_file', 'Удалить файл.', { path: str('Путь к файлу') }, ['path']),
    async run({ path }, ctx) {
      const abs = inside(ctx.root, path);
      if (!existsSync(abs)) throw new ToolError(`Файл не найден: ${path}`);
      if ((await fs.stat(abs)).isDirectory()) throw new ToolError('Это папка. Удаляйте папки через run_command.');
      await ctx.journal.record(abs);
      await fs.rm(abs);
      ctx.emit({ type: 'file', path: rel(ctx.root, abs), action: 'delete' });
      return `Удалён ${rel(ctx.root, abs)}`;
    },
  },
  {
    readOnly: true,
    def: fn('find_files', 'Найти файлы по glob-шаблону, например "**/*.tsx" или "src/**/use*.ts".', { pattern: str('Glob-шаблон') }, ['pattern']),
    async run({ pattern }, ctx) {
      const re = globRegex(String(pattern));
      const out: string[] = [];
      for await (const e of walk(ctx.root)) {
        if (!e.dir && re.test(rel(ctx.root, e.abs))) out.push(rel(ctx.root, e.abs));
        if (out.length >= 300) break;
      }
      return out.length ? out.join('\n') : 'Ничего не найдено.';
    },
  },
  {
    readOnly: true,
    def: fn('search', 'Поиск по содержимому файлов (регулярное выражение JavaScript). Возвращает файл:строка: текст.', { pattern: str('Регулярное выражение'), glob: str('Ограничить файлами по glob, например "**/*.ts"'), ignore_case: { type: 'boolean', description: 'Без учёта регистра' } }, ['pattern']),
    async run({ pattern, glob, ignore_case }, ctx) {
      let re: RegExp;
      try {
        re = new RegExp(String(pattern), ignore_case ? 'i' : '');
      } catch (e) {
        throw new ToolError('Неверное регулярное выражение: ' + (e as Error).message);
      }
      const only = glob ? globRegex(String(glob)) : null;
      const out: string[] = [];
      for await (const e of walk(ctx.root)) {
        if (e.dir) continue;
        const r = rel(ctx.root, e.abs);
        if (only && !only.test(r)) continue;
        const st = await fs.stat(e.abs);
        if (st.size > 1_000_000) continue;
        const text = await fs.readFile(e.abs, 'utf8');
        if (text.includes('\u0000')) continue;
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && out.length < 200; i++) if (re.test(lines[i])) out.push(`${r}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
        if (out.length >= 200) {
          out.push('… (результаты обрезаны)');
          break;
        }
      }
      return out.length ? out.join('\n') : 'Совпадений нет.';
    },
  },
  {
    readOnly: false,
    def: fn(
      'run_command',
      'Выполнить команду bash в корне проекта: установка пакетов, сборка, тесты, git. Для dev-серверов и долгих процессов задайте background: true, затем смотрите process_output.',
      { command: str('Команда'), timeout_sec: num('Таймаут, по умолчанию 300'), background: { type: 'boolean', description: 'Запустить в фоне (серверы, watch)' } },
      ['command'],
    ),
    async run({ command, timeout_sec = 300, background }, ctx) {
      if (typeof command !== 'string' || !command.trim()) throw new ToolError('Нужна команда.');
      if (background) {
        const id = 'p' + (ctx.processes.size + 1);
        const child = spawnCommand(command, ctx.root, ctx.exec, { FORCE_COLOR: '0' });
        const proc: BackgroundProcess = { id, command, child, output: '', exit: null };
        const add = (b: Buffer) => {
          proc.output = (proc.output + b.toString()).slice(-MAX_OUTPUT);
        };
        child.stdout.on('data', add);
        child.stderr.on('data', add);
        child.on('close', (code) => {
          proc.exit = code;
        });
        ctx.processes.set(id, proc);
        await new Promise((r) => setTimeout(r, 4000));
        ctx.emit({ type: 'process', id, command, running: proc.exit === null });
        return `Процесс ${id} ${proc.exit === null ? 'запущен' : `завершился с кодом ${proc.exit}`}. Первый вывод:\n${clip(proc.output, 6000) || '(пока пусто)'}`;
      }
      const r = await runShell(command, ctx.root, Math.min(Number(timeout_sec) || 300, ctx.exec?.maxSeconds ?? 3600) * 1000, ctx.signal, ctx.exec);
      const head = r.timedOut ? `Таймаут ${timeout_sec} с, процесс остановлен.` : `Код выхода: ${r.code}`;
      return `${head}\n${clip(r.output.trim()) || '(нет вывода)'}`;
    },
  },
  {
    readOnly: true,
    def: fn('process_output', 'Показать свежий вывод фонового процесса.', { id: str('id процесса, например p1') }, ['id']),
    async run({ id }, ctx) {
      const p = ctx.processes.get(String(id));
      if (!p) throw new ToolError(`Нет процесса ${id}. Запущены: ${[...ctx.processes.keys()].join(', ') || 'нет'}`);
      return `${p.command} — ${p.exit === null ? 'работает' : `завершён, код ${p.exit}`}\n${clip(p.output, 12_000) || '(пусто)'}`;
    },
  },
  {
    readOnly: false,
    def: fn('stop_process', 'Остановить фоновый процесс.', { id: str('id процесса') }, ['id']),
    async run({ id }, ctx) {
      const p = ctx.processes.get(String(id));
      if (!p) throw new ToolError(`Нет процесса ${id}.`);
      try {
        process.kill(-p.child.pid!, 'SIGTERM');
      } catch {
        p.child.kill('SIGTERM');
      }
      ctx.processes.delete(String(id));
      ctx.emit({ type: 'process', id, command: p.command, running: false });
      return `Процесс ${id} остановлен.`;
    },
  },
  {
    readOnly: true,
    def: fn('web_fetch', 'Скачать страницу или документацию по URL и вернуть текст.', { url: str('Адрес http(s)') }, ['url']),
    async run({ url }, ctx) {
      if (!/^https?:\/\//.test(String(url))) throw new ToolError('Нужен адрес http(s).');
      const res = await fetch(String(url), { signal: ctx.signal, headers: { 'user-agent': 'EffectAgent/2.0' } });
      const type = res.headers.get('content-type') ?? '';
      const body = await res.text();
      const text = type.includes('html') ? htmlToText(body) : body;
      return `HTTP ${res.status}\n${clip(text, 20_000)}`;
    },
  },
  {
    readOnly: true,
    def: fn(
      'screenshot',
      'Открыть страницу в браузере, сделать скриншот и показать его модели со зрением. Используйте, чтобы проверить вёрстку и дизайн. Также возвращает ошибки консоли.',
      { url: str('Адрес (http://localhost:5173) или путь к HTML-файлу в проекте'), question: str('Что проверить на скриншоте'), width: num('Ширина окна, по умолчанию 1280; 390 — телефон') },
      ['url', 'question'],
    ),
    async run({ url, question, width = 1280 }, ctx) {
      let target = String(url);
      if (!/^https?:\/\//.test(target)) target = 'file://' + inside(ctx.root, target);
      let pw: any;
      try {
        // Optional dependency: installed in the Docker image, not required for the CLI.
        // require() also honours NODE_PATH, where a global Playwright lives.
        pw = createRequire(import.meta.url)('playwright');
      } catch {
        throw new ToolError('Браузер недоступен: пакет playwright не установлен на сервере.');
      }
      const browser = await pw.chromium.launch(process.env.EFFECT_CHROMIUM ? { executablePath: process.env.EFFECT_CHROMIUM } : {});
      try {
        const w = Math.max(320, Math.min(2560, Number(width) || 1280));
        const page = await browser.newPage({ viewport: { width: w, height: w < 600 ? 844 : 800 } });
        const errors: string[] = [];
        page.on('pageerror', (e: Error) => errors.push(e.message));
        page.on('console', (m: any) => m.type() === 'error' && errors.push(m.text()));
        await page.goto(target, { waitUntil: 'networkidle', timeout: 30_000 }).catch((e: Error) => errors.push('Загрузка: ' + e.message));
        await page.waitForTimeout(800);
        const png: Buffer = await page.screenshot({ fullPage: false });
        const dir = join(ctx.root, '.effect', 'screenshots');
        await fs.mkdir(dir, { recursive: true });
        const name = `shot-${Date.now()}.png`;
        await fs.writeFile(join(dir, name), png);
        ctx.emit({ type: 'screenshot', path: `.effect/screenshots/${name}`, url: target });
        const b64 = png.toString('base64');
        const seen = ctx.vision ? await ctx.vision(b64, String(question)) : '(модель со зрением не подключена)';
        return `Скриншот ${w}px сохранён: .effect/screenshots/${name}\nОшибки консоли: ${errors.length ? errors.slice(0, 10).join(' | ') : 'нет'}\nЧто видит модель:\n${seen}`;
      } finally {
        await browser.close();
      }
    },
  },
  {
    readOnly: true,
    def: fn(
      'todo_write',
      'Обновить список задач текущей работы. Держите ровно одну задачу in_progress.',
      { items: { type: 'array', items: { type: 'object', properties: { text: { type: 'string' }, status: { type: 'string', enum: ['pending', 'in_progress', 'done'] } }, required: ['text', 'status'] } } },
      ['items'],
    ),
    async run({ items }, ctx) {
      if (!Array.isArray(items)) throw new ToolError('items должен быть массивом.');
      ctx.emit({ type: 'todo', items });
      return 'Список задач обновлён.';
    },
  },
  {
    readOnly: true,
    pauses: true,
    def: fn(
      'ask_user',
      'Задать человеку уточняющие вопросы и дождаться ответа. Давайте варианты ответа, где это возможно.',
      { questions: { type: 'array', items: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, required: ['question'] } } },
      ['questions'],
    ),
    async run({ questions }, ctx) {
      ctx.emit({ type: 'ask', questions: Array.isArray(questions) ? questions : [{ question: String(questions) }] });
      return 'Вопросы отправлены человеку. Ответ придёт следующим сообщением.';
    },
  },
  {
    readOnly: true,
    pauses: true,
    def: fn(
      'propose_plan',
      'Показать человеку план работы и дождаться одобрения. Только в режиме плана, когда задача понятна.',
      { title: str('Короткое название задачи'), summary: str('Что получится в итоге, 1–3 предложения'), steps: { type: 'array', items: { type: 'string' }, description: 'Шаги по порядку' }, files: { type: 'array', items: { type: 'string' }, description: 'Файлы, которые будут созданы или изменены' } },
      ['title', 'steps'],
    ),
    async run(args, ctx) {
      ctx.emit({ type: 'plan', title: args.title, summary: args.summary ?? '', steps: args.steps ?? [], files: args.files ?? [] });
      return 'План показан человеку. Ждите одобрения.';
    },
  },
];
