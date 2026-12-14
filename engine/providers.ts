/**
 * One streaming client for every provider: all of them speak the OpenAI chat-completions
 * dialect. `complete()` walks an Effect model's candidates in order, skipping providers that
 * are not configured or are cooling down after a rate limit, and reports every switch.
 */
import { findModel, isRawRef, type EffectModel } from './models.ts';

export type ContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };
export type ToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type Msg =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ContentPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: ToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type ToolDef = { type: 'function'; function: { name: string; description: string; parameters: Record<string, unknown> } };
export type Usage = { input: number; output: number };

export type Env = Record<string, string | undefined>;

type Provider = { id: string; name: string; url: (env: Env) => string | undefined; key?: string; keyOptional?: boolean; headers?: Record<string, string> };

export const PROVIDERS: Provider[] = [
  { id: 'openrouter', name: 'OpenRouter', url: () => 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY', headers: { 'HTTP-Referer': 'https://github.com/GX85/Effect-', 'X-Title': 'Effect' } },
  { id: 'gemini', name: 'Google AI Studio', url: () => 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'GEMINI_API_KEY' },
  { id: 'groq', name: 'Groq', url: () => 'https://api.groq.com/openai/v1', key: 'GROQ_API_KEY' },
  { id: 'cerebras', name: 'Cerebras', url: () => 'https://api.cerebras.ai/v1', key: 'CEREBRAS_API_KEY' },
  { id: 'ollama', name: 'Ollama', url: (env) => env.OLLAMA_URL, key: 'OLLAMA_API_KEY', keyOptional: true },
  { id: 'anthropic', name: 'Anthropic', url: () => 'https://api.anthropic.com/v1', key: 'ANTHROPIC_API_KEY' },
  { id: 'custom', name: 'OpenAI-совместимый', url: (env) => env.OPENAI_COMPAT_URL, key: 'OPENAI_COMPAT_KEY', keyOptional: true },
];

export function providerOf(ref: string): Provider | undefined {
  return PROVIDERS.find((p) => p.id === ref.slice(0, ref.indexOf(':')));
}

export function isConfigured(p: Provider, env: Env): boolean {
  if (!p.url(env)) return false;
  return Boolean(p.keyOptional || (p.key && env[p.key]));
}

export class ProviderError extends Error {
  status: number;
  ref: string;
  constructor(ref: string, status: number, message: string) {
    super(message);
    this.ref = ref;
    this.status = status;
  }
}

/** Refs that recently failed, with the time they may be tried again. */
const cooldown = new Map<string, number>();
/** Why each ref is cooling down: the HTTP status of its last failure (0 = network). */
const cooldownStatus = new Map<string, number>();
export function resetCooldowns() {
  cooldown.clear();
  cooldownStatus.clear();
}

/** Refs that are paused right now, with when they may be tried again and why. */
export function activeCooldowns(now = Date.now()): { ref: string; until: number; status: number }[] {
  return [...cooldown].filter(([, until]) => until > now).map(([ref, until]) => ({ ref, until, status: cooldownStatus.get(ref) ?? 0 }));
}

function cooldownFor(status: number): number {
  if (status === 429) return 60_000;
  if (status === 401 || status === 403) return 10 * 60_000;
  if (status === 404) return 30 * 60_000;
  return 20_000;
}

export type Hooks = {
  text?: (delta: string) => void;
  reasoning?: (delta: string) => void;
  /** A user-visible notice, e.g. "switching to …". */
  notice?: (text: string) => void;
  /** The streamed text so far was abandoned (the candidate failed mid-stream). */
  reset?: () => void;
};

export type CompleteOptions = {
  model: string;
  messages: Msg[];
  tools?: ToolDef[];
  signal?: AbortSignal;
  hooks?: Hooks;
  env?: Env;
  fetch?: typeof fetch;
  /** Abort a candidate when no chunk arrives for this long. */
  idleMs?: number;
  maxTokens?: number;
};

export type Completion = { message: Extract<Msg, { role: 'assistant' }>; usage: Usage; ref: string; finish: string };

export function candidatesFor(model: string, env: Env): string[] {
  if (isRawRef(model)) return [model];
  const m: EffectModel | undefined = findModel(model, env);
  if (!m) throw new Error(`Неизвестная модель: ${model}`);
  return m.candidates;
}

/** Which candidates of a model can be called with the current env. */
export function usableRefs(model: string, env: Env): string[] {
  return candidatesFor(model, env).filter((ref) => {
    const p = providerOf(ref);
    return p && isConfigured(p, env);
  });
}

export async function complete(opts: CompleteOptions): Promise<Completion> {
  const env = opts.env ?? process.env;
  const refs = candidatesFor(opts.model, env);
  const configured = refs.filter((ref) => {
    const p = providerOf(ref);
    return p && isConfigured(p, env);
  });
  if (!configured.length) {
    const needs = [...new Set(refs.map((r) => providerOf(r)).filter(Boolean).map((p) => (p!.key ? `${p!.key}` : p!.name)))];
    throw new ProviderError(refs[0] ?? opts.model, 0, `Для модели «${opts.model}» не настроен ни один провайдер. Добавьте переменную окружения: ${needs.join(' или ')}.`);
  }
  const now = Date.now();
  const ready = configured.filter((r) => (cooldown.get(r) ?? 0) <= now);
  // Every candidate is cooling down: try the one that frees up first rather than fail outright.
  const order = ready.length ? ready : [...configured].sort((a, b) => (cooldown.get(a) ?? 0) - (cooldown.get(b) ?? 0)).slice(0, 1);
  const errors: string[] = [];
  for (let i = 0; i < order.length; i++) {
    const ref = order[i];
    try {
      return await callOnce(ref, opts, env);
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      const err = e instanceof ProviderError ? e : new ProviderError(ref, 0, e instanceof Error ? e.message : String(e));
      cooldown.set(ref, Date.now() + cooldownFor(err.status));
      cooldownStatus.set(ref, err.status);
      errors.push(`${ref}: ${err.status || ''} ${err.message}`.trim());
      const next = order[i + 1];
      if (next) opts.hooks?.notice?.(`${shortRef(ref)} недоступна (${err.status === 429 ? 'лимит запросов' : err.status || 'ошибка сети'}), переключаюсь на ${shortRef(next)}`);
    }
  }
  throw new ProviderError(order[order.length - 1], 0, `Все модели для «${opts.model}» сейчас недоступны. ${errors.join(' · ')}`);
}

export function shortRef(ref: string): string {
  return ref.slice(ref.indexOf(':') + 1).replace(/:free$/, '');
}

async function callOnce(ref: string, opts: CompleteOptions, env: Env): Promise<Completion> {
  const p = providerOf(ref)!;
  const id = ref.slice(ref.indexOf(':') + 1);
  const doFetch = opts.fetch ?? fetch;
  const ctrl = new AbortController();
  const onAbort = () => ctrl.abort(opts.signal?.reason);
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  const idleMs = opts.idleMs ?? 120_000;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const bump = () => {
    clearTimeout(idle);
    idle = setTimeout(() => ctrl.abort(new ProviderError(ref, 0, 'модель перестала отвечать')), idleMs);
  };
  let streamed = false;
  try {
    bump();
    const body: Record<string, unknown> = {
      model: id,
      messages: opts.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    if (opts.tools?.length) body.tools = opts.tools;
    if (opts.maxTokens) body.max_tokens = opts.maxTokens;
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(p.headers ?? {}) };
    const key = p.key ? env[p.key] : undefined;
    if (key) headers.authorization = 'Bearer ' + key;
    const res = await doFetch(p.url(env)!.replace(/\/$/, '') + '/chat/completions', { method: 'POST', headers, body: JSON.stringify(body), signal: ctrl.signal });
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '');
      throw new ProviderError(ref, res.status, errorText(text) || res.statusText || 'ошибка запроса');
    }
    let content = '';
    let finish = '';
    const calls: ToolCall[] = [];
    const usage: Usage = { input: 0, output: 0 };
    for await (const data of sse(res.body)) {
      bump();
      if (data === '[DONE]') break;
      let chunk: any;
      try {
        chunk = JSON.parse(data);
      } catch {
        continue;
      }
      if (chunk.error) throw new ProviderError(ref, Number(chunk.error.code) || 500, chunk.error.message || 'ошибка модели');
      if (chunk.usage) {
        usage.input = chunk.usage.prompt_tokens ?? usage.input;
        usage.output = chunk.usage.completion_tokens ?? usage.output;
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      const reasoning = d.reasoning ?? d.reasoning_content;
      if (typeof reasoning === 'string' && reasoning) opts.hooks?.reasoning?.(reasoning);
      if (typeof d.content === 'string' && d.content) {
        content += d.content;
        streamed = true;
        opts.hooks?.text?.(d.content);
      }
      for (const tc of d.tool_calls ?? []) {
        const i = typeof tc.index === 'number' ? tc.index : calls.length;
        const cur = (calls[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } });
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.function.name += tc.function.name;
        if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
        streamed = true;
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    const tool_calls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_${Date.now().toString(36)}_${i}` }));
    if (!content && !tool_calls.length) throw new ProviderError(ref, 502, 'пустой ответ модели');
    const message: Completion['message'] = { role: 'assistant', content: content || null };
    if (tool_calls.length) message.tool_calls = tool_calls;
    return { message, usage, ref, finish };
  } catch (e) {
    if (streamed) opts.hooks?.reset?.();
    if (ctrl.signal.aborted && ctrl.signal.reason instanceof ProviderError) throw ctrl.signal.reason;
    throw e;
  } finally {
    clearTimeout(idle);
    opts.signal?.removeEventListener('abort', onAbort);
  }
}

function errorText(body: string): string {
  try {
    const j = JSON.parse(body);
    return j?.error?.message || j?.message || body.slice(0, 300);
  } catch {
    return body.slice(0, 300);
  }
}

/** Yields the data payload of each server-sent event. */
async function* sse(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.startsWith('data:')) yield line.slice(5).trimStart();
    }
  }
  if (buf.startsWith('data:')) yield buf.slice(5).trimStart();
}

/** A one-shot, non-tool completion: for summaries, titles and vision questions. */
export async function ask(model: string, messages: Msg[], opts: Omit<CompleteOptions, 'model' | 'messages'> = {}): Promise<string> {
  const r = await complete({ ...opts, model, messages });
  return r.message.content ?? '';
}
