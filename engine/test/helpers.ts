import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Reply =
  | { status: number; body?: string }
  | { text?: string; tools?: { name: string; args: Record<string, unknown> }[] };

/** A fake OpenAI-compatible endpoint that answers from a queue and records requests. */
export function fakeFetch(replies: Reply[]) {
  const requests: { url: string; body: any }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    requests.push({ url: String(url), body });
    const r = replies.shift();
    if (!r) throw new Error('fakeFetch: no more replies');
    if ('status' in r) return new Response(r.body ?? JSON.stringify({ error: { message: 'fake error' } }), { status: r.status });
    const chunks: string[] = [];
    if (r.text) for (const part of r.text.match(/[\s\S]{1,8}/g) ?? []) chunks.push(JSON.stringify({ choices: [{ delta: { content: part } }] }));
    (r.tools ?? []).forEach((t, i) => {
      chunks.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: i, id: `c${requests.length}_${i}`, function: { name: t.name, arguments: '' } }] } }] }));
      chunks.push(JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: i, function: { arguments: JSON.stringify(t.args) } }] } }] }));
    });
    chunks.push(JSON.stringify({ choices: [{ delta: {}, finish_reason: r.tools?.length ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 20 } }));
    const sse = chunks.map((c) => `data: ${c}\n\n`).join('') + 'data: [DONE]\n\n';
    return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  }) as unknown as typeof fetch;
  return { fetch: f, requests };
}

export const ENV = { OPENROUTER_API_KEY: 'test-key' };

export function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'effect-test-'));
}
