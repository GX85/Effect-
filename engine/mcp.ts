/**
 * Connectors: an MCP client hub. Config uses the same shape as Claude's `mcpServers`:
 *   { "mcpServers": { "github": { "url": "https://…/mcp", "headers": { "Authorization": "Bearer …" } },
 *                     "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] } } }
 * Every server tool becomes an agent tool named mcp__<server>__<tool>.
 */
import { existsSync, readFileSync } from 'node:fs';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { clip, type Tool } from './tools.ts';

export type McpServerConfig = {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
};

export type McpStatus = { name: string; status: 'connected' | 'error' | 'disabled'; tools: string[]; error?: string; transport: 'stdio' | 'http' };

type Conn = { name: string; client?: Client; tools: { name: string; description?: string; inputSchema: any; annotations?: any }[]; status: McpStatus };

const safe = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_');

export function readMcpConfig(...files: string[]): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = {};
  for (const f of files) {
    if (!existsSync(f)) continue;
    const json = JSON.parse(readFileSync(f, 'utf8'));
    Object.assign(out, json.mcpServers ?? json);
  }
  return out;
}

export class McpHub {
  conns = new Map<string, Conn>();

  async connectAll(config: Record<string, McpServerConfig>): Promise<McpStatus[]> {
    await Promise.all(Object.entries(config).map(([name, cfg]) => this.connect(name, cfg)));
    return this.status();
  }

  async connect(name: string, cfg: McpServerConfig): Promise<McpStatus> {
    await this.disconnect(name);
    const transport = cfg.url ? 'http' : 'stdio';
    const conn: Conn = { name, tools: [], status: { name, status: 'disabled', tools: [], transport } };
    this.conns.set(name, conn);
    if (cfg.disabled) return conn.status;
    try {
      const client = new Client({ name: 'effect', version: '2.0.0' });
      if (cfg.url) {
        const url = new URL(cfg.url);
        const init = { requestInit: { headers: cfg.headers ?? {} } };
        try {
          await client.connect(new StreamableHTTPClientTransport(url, init));
        } catch (first) {
          // Servers that predate Streamable HTTP speak the older SSE transport.
          try {
            await client.connect(new SSEClientTransport(url, init));
          } catch {
            throw first;
          }
        }
      } else if (cfg.command) {
        await client.connect(new StdioClientTransport({ command: cfg.command, args: cfg.args ?? [], env: { ...(process.env as Record<string, string>), ...(cfg.env ?? {}) }, cwd: cfg.cwd, stderr: 'pipe' }));
      } else throw new Error('Нужен url или command.');
      const listed = await client.listTools();
      conn.client = client;
      conn.tools = listed.tools;
      conn.status = { name, status: 'connected', tools: listed.tools.map((t) => t.name), transport };
    } catch (e) {
      conn.status = { name, status: 'error', tools: [], error: (e as Error).message, transport };
    }
    return conn.status;
  }

  async disconnect(name: string) {
    const c = this.conns.get(name);
    this.conns.delete(name);
    await c?.client?.close().catch(() => {});
  }

  async close() {
    await Promise.all([...this.conns.keys()].map((n) => this.disconnect(n)));
  }

  status(): McpStatus[] {
    return [...this.conns.values()].map((c) => c.status);
  }

  names(): string[] {
    return [...this.conns.values()].filter((c) => c.client).map((c) => c.name);
  }

  tools(): Tool[] {
    const out: Tool[] = [];
    for (const c of this.conns.values()) {
      if (!c.client) continue;
      for (const t of c.tools) {
        const name = `mcp__${safe(c.name)}__${safe(t.name)}`.slice(0, 64);
        const client = c.client;
        out.push({
          readOnly: Boolean(t.annotations?.readOnlyHint),
          def: { type: 'function', function: { name, description: `[${c.name}] ${t.description ?? t.name}`.slice(0, 1000), parameters: t.inputSchema ?? { type: 'object', properties: {} } } },
          async run(args, ctx) {
            const r: any = await client.callTool({ name: t.name, arguments: args ?? {} }, undefined, { signal: ctx.signal });
            const parts = (r.content ?? []).map((p: any) => (p.type === 'text' ? p.text : p.type === 'image' ? `[изображение ${p.mimeType}]` : p.type === 'resource' ? (p.resource?.text ?? `[ресурс ${p.resource?.uri}]`) : `[${p.type}]`));
            if (r.structuredContent && !parts.length) parts.push(JSON.stringify(r.structuredContent, null, 2));
            const text = clip(parts.join('\n') || '(пустой ответ)');
            if (r.isError) throw new Error(text);
            return text;
          },
        });
      }
    }
    return out;
  }
}
