// The Memoria URL must use https:// (except on this computer), so the API key is never sent
// unencrypted. Only fake keys are used; nothing here reaches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { INSECURE_URL_MESSAGE, assertSecureUrl, mcpEndpoint } from '../src/config.js';
import { McpHttpClient } from '../src/mcpclient.js';
import { runProxy } from '../src/proxy.js';
import { runHook } from '../src/hooks.js';
import { FAKE_KEY, testCtx, tmpDir } from './helpers.js';
import fs from 'node:fs';
import path from 'node:path';

const MESSAGE = 'Memoria URL must use https:// so your API key stays private.';

test('the message is exactly the one shown to people', () => {
  assert.equal(INSECURE_URL_MESSAGE, MESSAGE);
});

test('an http:// URL is refused', () => {
  for (const url of ['http://www.memoriaagent.site', 'http://www.memoriaagent.site/mcp',
    'http://10.0.0.5:8765', 'http://localhost.evil.example', 'ftp://www.memoriaagent.site',
    'www.memoriaagent.site', 'not a url']) {
    assert.throws(() => assertSecureUrl(url), { message: MESSAGE }, url);
    assert.throws(() => mcpEndpoint(url), { message: MESSAGE }, url);
    assert.throws(() => new McpHttpClient({ endpoint: url, apiKey: FAKE_KEY }), { message: MESSAGE }, url);
  }
});

test('an https:// URL works', () => {
  assert.equal(mcpEndpoint('https://www.memoriaagent.site'), 'https://www.memoriaagent.site/mcp');
  assert.equal(mcpEndpoint('https://www.memoriaagent.site/mcp/'), 'https://www.memoriaagent.site/mcp');
  assert.equal(mcpEndpoint(undefined), 'https://www.memoriaagent.site/mcp'); // the default
  const client = new McpHttpClient({ endpoint: 'https://www.memoriaagent.site/mcp', apiKey: FAKE_KEY });
  assert.equal(client.endpoint, 'https://www.memoriaagent.site/mcp');
});

test('http://localhost and http://127.0.0.1 work (this computer)', () => {
  assert.equal(mcpEndpoint('http://localhost:8765'), 'http://localhost:8765/mcp');
  assert.equal(mcpEndpoint('http://127.0.0.1:8765/mcp'), 'http://127.0.0.1:8765/mcp');
  for (const endpoint of ['http://localhost:8765/mcp', 'http://127.0.0.1/mcp']) {
    assert.equal(new McpHttpClient({ endpoint, apiKey: FAKE_KEY }).endpoint, endpoint);
  }
});

test('the local MCP proxy stops before sending anything to an http:// URL', async () => {
  const ctx = testCtx({ env: { MEMORIA_URL: 'http://www.memoriaagent.site' } });
  let fetched = false;
  await assert.rejects(runProxy({
    ctx, input: new PassThrough(), output: new PassThrough(),
    fetchImpl: async () => { fetched = true; throw new Error('should not be called'); },
  }), { message: MESSAGE });
  assert.equal(fetched, false);
});

test('the Claude Code hooks refuse an http:// URL too, and never print the key', async () => {
  const ctx = testCtx({ env: { MEMORIA_URL: 'http://www.memoriaagent.site' } });
  const dir = path.join(tmpDir(), 'demo-app');
  fs.mkdirSync(dir);
  const errors = [];
  const out = await runHook('session-start', JSON.stringify({ session_id: 's', cwd: dir }),
    { ctx, onError: (m) => errors.push(m) }); // (the real client, so the check is the real one)
  assert.equal(out, '');
  assert.deepEqual(errors, [MESSAGE]);
  assert.ok(!errors.join(' ').includes(FAKE_KEY));
});
