import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpHttpClient, memoriesOf } from '../src/mcpclient.js';
import { runProxy } from '../src/proxy.js';
import { FAKE_KEY, SAMPLE_MEMORIES, testCtx, tmpDir } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'memoria-agent.js');

/** A fake Memoria MCP endpoint. Answers with SSE when sse is true. */
function fakeServer({ sse = false } = {}) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ method: req.method, auth: req.headers.authorization, session: req.headers['mcp-session-id'], body });
      if (req.method === 'DELETE') return res.end();
      if (req.headers.authorization !== `Bearer ${FAKE_KEY}`) { res.statusCode = 401; return res.end(); }
      const msg = JSON.parse(body);
      if (msg.id === undefined) { res.statusCode = 202; return res.end(); }
      let result;
      if (msg.method === 'initialize') {
        res.setHeader('mcp-session-id', 'sess-123');
        result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake' } };
      } else if (msg.method === 'tools/call') {
        result = { content: [{ type: 'text', text: JSON.stringify(SAMPLE_MEMORIES) }], structuredContent: { result: SAMPLE_MEMORIES } };
      } else result = {};
      const reply = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      if (sse) {
        res.setHeader('content-type', 'text/event-stream');
        res.end(`event: message\ndata: ${reply}\n\n`);
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(reply);
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, seen, url: `http://127.0.0.1:${server.address().port}/mcp` });
  }));
}

for (const sse of [false, true]) {
  test(`HTTP client calls tools (${sse ? 'SSE' : 'JSON'} responses)`, async () => {
    const { server, seen, url } = await fakeServer({ sse });
    try {
      const client = new McpHttpClient({ endpoint: url, apiKey: FAKE_KEY });
      const data = await client.callTool('find_memory', { query: 'x', limit: 5 });
      await client.close();
      assert.equal(memoriesOf(data).length, 2);
      assert.equal(seen.filter((s) => s.method === 'POST').length, 3); // initialize, initialized, call
      assert.equal(seen[2].session, 'sess-123');
    } finally {
      server.close();
    }
  });
}

test('the stdio proxy adds the key from config and forwards messages', async () => {
  const { server, seen, url } = await fakeServer({ sse: true });
  const ctx = testCtx({ env: { MEMORIA_URL: url } });
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  try {
    const done = runProxy({ ctx, input, output });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'find_memory', arguments: { query: 'x' } } }) + '\n');
    input.end();
    await done;
    const replies = out.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(replies.map((r) => r.id), [1, 2]);
    assert.ok(seen.filter((s) => s.method === 'POST').every((s) => s.auth === `Bearer ${FAKE_KEY}`));
    assert.ok(!out.includes(FAKE_KEY));
  } finally {
    server.close();
  }
});

test('hook commands always exit 0, even with bad input or an unreachable server', () => {
  const home = tmpDir();
  fs.mkdirSync(path.join(home, '.memoria'));
  fs.writeFileSync(path.join(home, '.memoria', 'config.json'), JSON.stringify({ url: 'http://127.0.0.1:9', apiKey: FAKE_KEY }));
  const transcript = path.join(tmpDir(), 't.jsonl');
  fs.writeFileSync(transcript, [
    { type: 'user', message: { content: 'Please refactor the payment module to use the new client library' } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'I refactored the payment module to the new client and updated all twelve call sites, tests pass.' }] } },
  ].map((e) => JSON.stringify(e)).join('\n'));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, MEMORIA_DEBUG: '1' };
  const cases = [
    ['session-start', '{not json'],
    ['session-start', JSON.stringify({ session_id: 'z', cwd: tmpDir(), source: 'startup' })],
    ['session-end', JSON.stringify({ session_id: 'z', cwd: tmpDir(), transcript_path: transcript })],
    ['user-prompt', JSON.stringify({ session_id: 'z', prompt: 'What did we decide about the cache layer?' })],
    ['bogus', '{}'],
  ];
  for (const [name, stdin] of cases) {
    const r = spawnSync(process.execPath, [BIN, 'hook', name], { env, input: stdin, encoding: 'utf8', timeout: 30000 });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.stdout, '', name);
    assert.ok(!r.stderr.includes(FAKE_KEY), r.stderr);
  }
});
