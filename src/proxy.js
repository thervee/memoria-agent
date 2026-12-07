// `memoria-agent mcp`: a local stdio MCP server that forwards every message to Memoria's
// HTTP endpoint, adding the key from ~/.memoria/config.json. Client config files only ever
// contain the command, never the key.
import readline from 'node:readline';
import { makeCtx } from './paths.js';
import { mcpEndpoint, resolveSettings } from './config.js';
import { readMessages } from './mcpclient.js';
import { scrub } from './scrub.js';

export async function runProxy({
  ctx = makeCtx(),
  input = process.stdin,
  output = process.stdout,
  fetchImpl = globalThis.fetch,
  log = () => {},
  timeoutMs = 30000, // a stuck Memoria fails after this long instead of hanging
} = {}) {
  const settings = resolveSettings(ctx);
  const endpoint = mcpEndpoint(settings.url);
  const secrets = [settings.apiKey];
  let sessionId = null;
  let protocolVersion = null;
  let initParams = null;
  let ready = null; // resolves once initialize has been forwarded

  const write = (msg) => output.write(JSON.stringify(msg) + '\n');
  const fail = (msg, message) => {
    if (msg && msg.id !== undefined && msg.method) {
      write({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: scrub(message, secrets) } });
    }
  };

  const headers = () => {
    const h = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${settings.apiKey}`,
    };
    if (sessionId) h['mcp-session-id'] = sessionId;
    if (protocolVersion) h['mcp-protocol-version'] = protocolVersion;
    return h;
  };

  async function post(msg) {
    const res = await fetchImpl(endpoint, {
      method: 'POST', headers: headers(), body: JSON.stringify(msg),
      signal: AbortSignal.timeout(timeoutMs),  // (also covers reading the answer)
    });
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    return res;
  }

  async function reinitialize() {
    sessionId = null;
    const res = await post({ jsonrpc: '2.0', id: 'memoria-agent-reinit', method: 'initialize', params: initParams });
    await res.text().catch(() => {});
    await (await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).text().catch(() => {});
  }

  async function forward(msg, retry = true) {
    const res = await post(msg);
    if (res.status === 404 && retry && initParams && msg.method !== 'initialize') {
      await res.text().catch(() => {});
      await reinitialize(); // the server forgot our session: start a new one, then retry
      return forward(msg, false);
    }
    if (res.status === 401 || res.status === 403) {
      await res.text().catch(() => {});
      return fail(msg, 'Memoria refused the API key. Run `npx memoria-agent init` to set a new one.');
    }
    if (!res.ok && res.status !== 202) {
      await res.text().catch(() => {});
      return fail(msg, `Memoria answered HTTP ${res.status}.`);
    }
    const replies = res.status === 202 ? [] : await readMessages(res).catch((err) => {
      if (err && (err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError')) throw err;
      return [];
    });
    for (const reply of replies) {
      if (msg.method === 'initialize' && reply.id === msg.id && reply.result?.protocolVersion) {
        protocolVersion = reply.result.protocolVersion;
      }
      write(reply);
    }
  }

  async function handle(msg) {
    if (!settings.apiKey) {
      return fail(msg, 'No Memoria API key. Run `npx memoria-agent init` first.');
    }
    try {
      if (msg.method === 'initialize') {
        initParams = msg.params;
        ready = forward(msg);
        await ready;
      } else {
        if (ready) await ready.catch(() => {});
        await forward(msg);
      }
    } catch (err) {
      log(scrub(err && err.message ? err.message : String(err), secrets));
      if (err && (err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError')) {
        return fail(msg, `Memoria did not answer within ${Math.round(timeoutMs / 1000)} seconds`);
      }
      fail(msg, 'Could not reach Memoria. Check your connection and try again.');
    }
  }

  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  const pending = new Set();
  for await (const line of rl) {
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    const p = handle(msg).finally(() => pending.delete(p));
    pending.add(p);
    if (msg.method === 'initialize') await p; // keep the handshake in order
  }
  await Promise.allSettled([...pending]);
  if (sessionId) {
    try {
      const res = await fetchImpl(endpoint, { method: 'DELETE', headers: headers(), signal: AbortSignal.timeout(2000) });
      await res.text().catch(() => {});
    } catch {
      /* best effort */
    }
  }
}
