/**
 * The agent loop. A Session keeps the conversation of one project and runs turns:
 * the model calls tools until it answers without tools (done), or calls a pausing tool
 * (ask_user / propose_plan) and waits for the person.
 */
import { resolve } from 'node:path';
import { ask, complete, type ContentPart, type Env, type Msg, type ToolDef, type Usage } from './providers.ts';
import { DEFAULT_MODEL, VISION_MODEL } from './models.ts';
import { systemPrompt, type Mode } from './prompts.ts';
import { Journal, TOOLS, ToolError, clip, type AgentEvent, type BackgroundProcess, type ExecPolicy, type Tool, type ToolContext } from './tools.ts';
import type { McpHub } from './mcp.ts';

export type { Mode } from './prompts.ts';

/** Reference prices of a top paid model, USD per million tokens, for the "saved" counter. */
export const PAID_REFERENCE = { input: 3, output: 15 };

export type TurnStatus = 'done' | 'waiting_answer' | 'waiting_plan' | 'stopped' | 'error' | 'step_limit';

export type SessionOptions = {
  root: string;
  model?: string;
  mode?: Mode;
  env?: Env;
  fetch?: typeof fetch;
  mcp?: McpHub;
  /** Asked before tools that change things; resolve false to deny. Omit to allow everything. */
  approve?: (tool: string, args: Record<string, unknown>) => Promise<boolean>;
  onEvent?: (e: AgentEvent) => void;
  maxSteps?: number;
  /** Extra system-prompt text from the host (server ports, conventions). */
  extraPrompt?: string;
  /** How run_command may run; omitted means directly, with this process's environment. */
  exec?: ExecPolicy;
};

export type SessionState = { messages: Msg[]; mode: Mode; model: string; usage: Usage; plan?: unknown };

export class Session {
  root: string;
  model: string;
  mode: Mode;
  messages: Msg[] = [];
  usage: Usage = { input: 0, output: 0 };
  journal = new Journal();
  processes = new Map<string, BackgroundProcess>();
  running = false;
  private ctrl: AbortController | null = null;
  private opts: SessionOptions;

  constructor(opts: SessionOptions) {
    this.opts = opts;
    this.root = resolve(opts.root);
    this.model = opts.model ?? DEFAULT_MODEL;
    this.mode = opts.mode ?? 'plan';
  }

  private emit(e: AgentEvent) {
    this.opts.onEvent?.(e);
  }

  /** Provider keys changed in the host's settings. */
  setEnv(env: Env) {
    this.opts.env = env;
  }

  /** The host sets this before each turn: it depends on who asked. */
  setExec(exec: ExecPolicy | undefined) {
    this.opts.exec = exec;
  }

  set onEvent(fn: ((e: AgentEvent) => void) | undefined) {
    this.opts.onEvent = fn;
  }

  load(state: Partial<SessionState>) {
    if (state.messages) this.messages = state.messages;
    if (state.mode) this.mode = state.mode;
    if (state.model) this.model = state.model;
    if (state.usage) this.usage = state.usage;
  }

  state(): SessionState {
    return { messages: this.messages, mode: this.mode, model: this.model, usage: this.usage };
  }

  stop() {
    this.ctrl?.abort(new Error('stopped'));
  }

  /** Every tool available in the current mode. */
  tools(): Tool[] {
    const all = [...TOOLS, ...(this.opts.mcp?.tools() ?? [])];
    if (this.mode === 'plan') return all.filter((t) => t.readOnly);
    return all.filter((t) => t.def.function.name !== 'propose_plan');
  }

  /** Sends a user message and runs the agent until it finishes or waits. */
  async send(content: string | ContentPart[], o: { mode?: Mode; model?: string } = {}): Promise<TurnStatus> {
    if (this.running) throw new Error('Агент уже работает.');
    if (o.mode) this.mode = o.mode;
    if (o.model) this.model = o.model;
    this.messages.push({ role: 'user', content });
    return this.run();
  }

  /** The person approved the proposed plan: switch to act mode and execute it. */
  async approvePlan(note?: string): Promise<TurnStatus> {
    this.mode = 'act';
    return this.send(`План одобрен. Выполняй его полностью, проверяя результат.${note ? `\nДополнение: ${note}` : ''}`);
  }

  async undo(): Promise<string[]> {
    const files = await this.journal.undo(this.root);
    if (files.length) {
      this.messages.push({ role: 'user', content: `[Система] Человек отменил последние изменения агента. Восстановлены файлы: ${files.join(', ')}. Учитывай, что этих правок больше нет.` });
      this.emit({ type: 'undo', files });
    }
    return files;
  }

  private async run(): Promise<TurnStatus> {
    this.running = true;
    this.ctrl = new AbortController();
    const signal = this.ctrl.signal;
    const turn = Date.now().toString(36);
    this.journal.begin(turn);
    const turnUsage: Usage = { input: 0, output: 0 };
    const started = Date.now();
    this.emit({ type: 'turn_start', id: turn, mode: this.mode, model: this.model });
    const ctx: ToolContext = {
      root: this.root,
      exec: this.opts.exec,
      journal: this.journal,
      signal,
      emit: (e) => this.emit(e),
      processes: this.processes,
      vision: (b64, question) =>
        ask(VISION_MODEL, [{ role: 'user', content: [{ type: 'text', text: `${question}\n\nОпиши конкретно, что видно на скриншоте интерфейса: проблемы вёрстки, обрезанный или наезжающий текст, контраст, выравнивание, пустые места, общее качество дизайна. Отвечай кратко, списком.` }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + b64 } }] }], { signal, env: this.opts.env, fetch: this.opts.fetch }),
    };
    let status: TurnStatus = 'step_limit';
    try {
      const max = this.opts.maxSteps ?? 120;
      for (let step = 0; step < max; step++) {
        const tools = this.tools();
        const system = await systemPrompt({ root: this.root, mode: this.mode, mcp: this.opts.mcp?.names(), extra: this.opts.extraPrompt });
        const r = await complete({
          model: this.model,
          messages: [{ role: 'system', content: system }, ...compact(this.messages)],
          tools: tools.map((t) => t.def),
          signal,
          env: this.opts.env,
          fetch: this.opts.fetch,
          hooks: {
            text: (d) => this.emit({ type: 'text', delta: d }),
            reasoning: (d) => this.emit({ type: 'reasoning', delta: d }),
            notice: (t) => this.emit({ type: 'notice', text: t }),
            reset: () => this.emit({ type: 'text_reset' }),
          },
        });
        turnUsage.input += r.usage.input;
        turnUsage.output += r.usage.output;
        this.emit({ type: 'model', ref: r.ref });
        this.messages.push(r.message);
        if (r.message.content) this.emit({ type: 'message_end' });
        const calls = r.message.tool_calls ?? [];
        if (!calls.length) {
          status = 'done';
          break;
        }
        let pause: TurnStatus | null = null;
        for (const call of calls) {
          // Every tool call needs an answer, or the next request is rejected by the provider.
          if (signal.aborted) {
            this.messages.push({ role: 'tool', tool_call_id: call.id, content: 'Остановлено человеком.' });
            continue;
          }
          const result = await this.callTool(call.function.name, call.function.arguments, call.id, tools, ctx);
          this.messages.push({ role: 'tool', tool_call_id: call.id, content: result.text });
          if (result.pause) pause = result.pause;
        }
        if (signal.aborted) {
          status = 'stopped';
          break;
        }
        if (pause) {
          status = pause;
          break;
        }
      }
    } catch (e) {
      if (signal.aborted) status = 'stopped';
      else {
        status = 'error';
        this.emit({ type: 'error', message: e instanceof Error ? e.message : String(e) });
      }
    } finally {
      this.usage.input += turnUsage.input;
      this.usage.output += turnUsage.output;
      this.running = false;
      this.ctrl = null;
      const saved = (turnUsage.input * PAID_REFERENCE.input + turnUsage.output * PAID_REFERENCE.output) / 1e6;
      this.emit({ type: 'turn_end', status, usage: turnUsage, saved, ms: Date.now() - started, changed: this.journal.changed(this.root), mode: this.mode });
    }
    return status;
  }

  private async callTool(name: string, rawArgs: string, id: string, tools: Tool[], ctx: ToolContext): Promise<{ text: string; pause?: TurnStatus }> {
    const tool = tools.find((t) => t.def.function.name === name);
    let args: Record<string, unknown> = {};
    try {
      args = rawArgs ? JSON.parse(rawArgs) : {};
    } catch {
      this.emit({ type: 'tool_start', id, name, args: { raw: rawArgs.slice(0, 500) } });
      const text = 'Ошибка: аргументы не являются корректным JSON. Повторите вызов с корректным JSON.';
      this.emit({ type: 'tool_end', id, name, ok: false, output: text });
      return { text };
    }
    this.emit({ type: 'tool_start', id, name, args: preview(args) });
    if (!tool) {
      const allowed = this.mode === 'plan' ? ' В режиме плана доступны только инструменты чтения: сначала предложите план (propose_plan).' : '';
      const text = `Ошибка: инструмент ${name} недоступен.${allowed}`;
      this.emit({ type: 'tool_end', id, name, ok: false, output: text });
      return { text };
    }
    if (!tool.readOnly && this.opts.approve && !(await this.opts.approve(name, args))) {
      const text = 'Человек отклонил это действие. Спросите, как поступить, или выберите другой путь.';
      this.emit({ type: 'tool_end', id, name, ok: false, output: text });
      return { text };
    }
    try {
      const text = await tool.run(args, ctx);
      this.emit({ type: 'tool_end', id, name, ok: true, output: clip(text, 4000) });
      const pause = tool.pauses ? (name === 'propose_plan' ? 'waiting_plan' : 'waiting_answer') : undefined;
      return { text, pause };
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `${(e as Error)?.name ?? 'Error'}: ${(e as Error)?.message ?? e}`;
      this.emit({ type: 'tool_end', id, name, ok: false, output: msg });
      return { text: 'Ошибка: ' + msg };
    }
  }
}

function preview(args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) out[k] = typeof v === 'string' && v.length > 2000 ? v.slice(0, 2000) + '…' : v;
  return out;
}

/** Shrinks old tool outputs so long sessions stay inside the context window. */
export function compact(messages: Msg[], keepRecent = 24, budget = 400_000): Msg[] {
  let total = messages.reduce((n, m) => n + size(m), 0);
  if (total <= budget) return messages;
  const out = messages.slice();
  for (let i = 0; i < out.length - keepRecent && total > budget; i++) {
    const m = out[i];
    if (m.role === 'tool' && m.content.length > 600) {
      total -= m.content.length - 300;
      out[i] = { ...m, content: m.content.slice(0, 300) + '\n… [старый вывод сокращён]' };
    } else if (m.role === 'assistant' && m.tool_calls?.some((c) => c.function.arguments.length > 1500)) {
      const tool_calls = m.tool_calls.map((c) => (c.function.arguments.length > 1500 ? { ...c, function: { ...c.function, arguments: JSON.stringify({ note: 'старые аргументы сокращены' }) } } : c));
      total -= m.tool_calls.reduce((n, c) => n + c.function.arguments.length, 0) - 200;
      out[i] = { ...m, tool_calls };
    }
  }
  return out;
}

function size(m: Msg): number {
  const c = typeof m.content === 'string' ? m.content.length : Array.isArray(m.content) ? 2000 : 0;
  return c + (m.role === 'assistant' ? (m.tool_calls ?? []).reduce((n, t) => n + t.function.arguments.length, 0) : 0);
}

export type { ToolDef };
