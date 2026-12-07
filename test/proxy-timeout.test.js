// A stuck Memoria server makes the stdio proxy fail with a clear error after a timeout
// (30 seconds by default) instead of hanging. Tests use a short timeout to stay quick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import { runProxy } from '../src/proxy.js';
import { FAKE_KEY, testCtx } from './helpers.js';

const INIT = { jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } };

/** A local server that takes requests and never finishes answering them. */
function stuckServer({ sendHeaders = false } = {}) {
  const server = http.createServer((req, res) => {
    if (sendHeaders) {  // the answer starts, then never ends
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': still thinking\n\n');
    }
    // ...and otherwise: never answer at all
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    resolve({ server, url: `http://127.0.0.1:${server.address().port}/mcp` });
  }));
}

async function ask(url, timeoutMs) {
  const ctx = testCtx({ env: { MEMORIA_URL: url } });
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  const started = Date.now();
  const done = runProxy({ ctx, input, output, timeoutMs });
  input.write(JSON.stringify(INIT) + '\n');
  input.end();
  await done;
  return { replies: out.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    seconds: (Date.now() - started) / 1000, out };
}

for (const sendHeaders of [false, true]) {
  test(`a server that never ${sendHeaders ? 'finishes its answer' : 'answers'} fails with a clear error`, async () => {
    const { server, url } = await stuckServer({ sendHeaders });
    try {
      const { replies, seconds, out } = await ask(url, 2000);
      assert.deepEqual(replies, [{ jsonrpc: '2.0', id: 1,
        error: { code: -32000, message: 'Memoria did not answer within 2 seconds' } }]);
      assert.ok(seconds >= 1.9 && seconds < 10, `took ${seconds}s`);  // it waited, then gave up
      assert.ok(!out.includes(FAKE_KEY));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
}

test('by default the proxy waits 30 seconds, with the message to match', async () => {
  let seen;
  const ctx = testCtx({ env: { MEMORIA_URL: 'https://memoria.example' } });
  const input = new PassThrough();
  const output = new PassThrough();
  let out = '';
  output.on('data', (c) => { out += c; });
  const fetchImpl = async (url, options) => {  // (no network: just look at the signal, then time out)
    seen = options.signal;
    throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  };
  const done = runProxy({ ctx, input, output, fetchImpl });
  input.write(JSON.stringify(INIT) + '\n');
  input.end();
  await done;
  assert.ok(seen instanceof AbortSignal);  // every request carries a timeout
  assert.equal(JSON.parse(out.trim()).error.message, 'Memoria did not answer within 30 seconds');
});
