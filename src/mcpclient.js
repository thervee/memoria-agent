// A tiny MCP client for Memoria's streamable HTTP endpoint (JSON or SSE responses).
// No dependencies: it uses the fetch built into Node 20+.
import { readFileSync } from 'node:fs';
import { assertSecureUrl } from './config.js';

export const VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

export const PROTOCOL_VERSION = '2025-06-18';

/** Parse a text/event-stream body into the JSON messages in its data: lines. */
export function parseSse(text) {
  const messages = [];
  for (const block of String(text).split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).replace(/^ /, ''))
      .join('\n');
    if (!data.trim()) continue;
    try {
      messages.push(JSON.parse(data));
    } catch {
      /* not JSON: ignore */
    }
  }
  return messages;
}

/** Read the messages in an MCP HTTP response, whatever its content type. */
export async function readMessages(res) {
  const text = await res.text();
  if (!text.trim()) return [];
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) return parseSse(text);
  const data = JSON.parse(text);
  return Array.isArray(data) ? data : [data];
}

/** Turn a tools/call result into plain data. */
export function toolData(result) {
  if (!result) return null;
  const sc = result.structuredContent;
  if (sc && typeof sc === 'object') {
    const keys = Object.keys(sc);
    return keys.length === 1 && keys[0] === 'result' ? sc.result : sc;
  }
  const texts = (result.content || []).filter((c) => c.type === 'text').map((c) => c.text);
  const parsed = texts.map((t) => {
    try {
      return JSON.parse(t);
    } catch {
      return t;
    }
  });
  return parsed.length === 1 ? parsed[0] : parsed;
}

export class MemoriaError extends Error {}

export class McpHttpClient {
  constructor({ endpoint, apiKey, fetchImpl = globalThis.fetch, timeoutMs = 10000 }) {
    this.endpoint = assertSecureUrl(endpoint); // (never send the key over plain http)
    this.apiKey = apiKey;
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sessionId = null;
    this.protocolVersion = null;
    this.nextId = 1;
    this.connected = false;
  }

  headers() {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${this.apiKey}`,
    };
    if (this.sessionId) h['mcp-session-id'] = this.sessionId;
    if (this.protocolVersion) h['mcp-protocol-version'] = this.protocolVersion;
    return h;
  }

  async post(message) {
    const res = await this.fetch(this.endpoint, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) this.sessionId = sid;
    if (res.status === 401 || res.status === 403) {
      await res.text().catch(() => {});
      throw new MemoriaError(`Memoria refused the API key (HTTP ${res.status}).`);
    }
    if (!res.ok) {
      await res.text().catch(() => {});
      throw new MemoriaError(`Memoria answered HTTP ${res.status}.`);
    }
    if (res.status === 202 || message.id === undefined) {
      await res.text().catch(() => {});
      return null;
    }
    const msgs = await readMessages(res);
    return msgs.find((m) => m && m.id === message.id) ?? null;
  }

  async connect() {
    if (this.connected) return;
    const reply = await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'initialize',
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'memoria-agent', version: VERSION },
      },
    });
    if (!reply || reply.error) throw new MemoriaError('Memoria did not accept the MCP handshake.');
    this.protocolVersion = reply.result?.protocolVersion || PROTOCOL_VERSION;
    await this.post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.connected = true;
  }

  async callTool(name, args = {}) {
    await this.connect();
    const reply = await this.post({
      jsonrpc: '2.0',
      id: this.nextId++,
      method: 'tools/call',
      params: { name, arguments: args },
    });
    if (!reply) throw new MemoriaError(`No answer from Memoria for ${name}.`);
    if (reply.error) throw new MemoriaError(`${name} failed: ${reply.error.message || 'error'}`);
    if (reply.result?.isError) {
      const text = (reply.result.content || []).map((c) => c.text || '').join(' ').slice(0, 300);
      throw new MemoriaError(`${name} failed: ${text}`);
    }
    return toolData(reply.result);
  }

  async close() {
    if (!this.sessionId) return;
    try {
      const res = await this.fetch(this.endpoint, {
        method: 'DELETE',
        headers: this.headers(),
        signal: AbortSignal.timeout(2000),
      });
      await res.text().catch(() => {});
    } catch {
      /* best effort */
    }
    this.sessionId = null;
    this.connected = false;
  }
}

/** The list of memories in a find_memory / list_memories result, whatever its wrapping. */
export function memoriesOf(data) {
  if (Array.isArray(data)) return data.filter((m) => m && typeof m === 'object' && 'note' in m);
  if (data && typeof data === 'object') {
    for (const k of ['memories', 'results', 'result']) {
      if (Array.isArray(data[k])) return memoriesOf(data[k]);
    }
    if ('note' in data) return [data];
  }
  return [];
}
