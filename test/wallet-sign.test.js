// Wallet-signed memories: the signing matches standard Ethereum libraries exactly, the
// `wallet` commands never show the private key, and with a linked wallet the proxy and the
// SessionEnd hook sign save_memory, update_memory and delete_memory. Only test keys are
// used, and nothing here touches the network or a chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runHook } from '../src/hooks.js';
import { runProxy } from '../src/proxy.js';
import { runWallet } from '../src/walletcli.js';
import {
  NeedsMemoryError, addressOf, canonicalValidUntil, keccak256, memoryFields, personalDigest, readWallet,
  signDigest, signToolArgs, signingWallet, typedDigest, walletFile, writeWallet,
} from '../src/wallet.js';
import { FAKE_KEY, assistant, fakeClient, testCtx, tmpDir, user, writeTranscript } from './helpers.js';

// A well-known test key (from the eth-account docs: never use it for anything real). The
// expected values were made with Python's eth_account (Account.sign_message on the same
// EIP-712 typed data Memoria's server checks, walletsig.py), 2026-12-08.
const TEST_KEY = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
const TEST_ADDRESS = '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23';
const MEMORY = {
  account: 'acct_test', agentId: 'agent-one', memoryId: '', topic: 'project/demo',
  note: 'Ünïcode note — with “quotes”', reason: 'a reason', confidence: 'high',
  source: 'https://example.com/x', project: 'demo-app', validUntil: '2027-01-01T23:59:59+00:00',
  signedAt: 1765180800, nonce: '0x' + 'ab'.repeat(32),
};
const MEMORY_SIG = '0xfd4380c22cc995d3c12a23d369a8d6aee92021cc58c69088d900bc3cedc8e8ab186ed9ff1ec339ebb9db56d4a90e5097e0c5f0e2004bb798a3140238bd59dbe01c';
const DELETE = { account: 'acct_test', agentId: 'agent-one', memoryId: 'mem_123', signedAt: 1765180800, nonce: '0x' + 'cd'.repeat(32) };
const DELETE_SIG = '0xd4fc4d81061440d9d3e4af83222ce9270977d66ea59e28ff8f5ff3ab4e5958494f0457e9b852ca5e38bb2efc30a9d76172a3aaeb5298b12ecfe811e8f43562d01c';
const CHALLENGE = 'Link this wallet to Memoria.\n\nAccount: acct_test\nAgent: agent-one\nNonce: 00\nExpires: x';
const CHALLENGE_SIG = '0x6bd1070d280324f489fc19231056836ea4e738b17581bc06de41551568bc2f2d518d006550c6976e6390f70694647428b276dfa8176db6b350182578ea0b6a561c';

const LINKED = { address: TEST_ADDRESS, privateKey: TEST_KEY, account: 'acct_test', agent: 'agent-one' };

/** Check a wallet_signature: signing is deterministic, so the same message gives the same signature. */
function assertSigned(sig, kind, message) {
  assert.equal(sig.address, TEST_ADDRESS);
  assert.match(sig.nonce, /^0x[0-9a-f]{64}$/);
  assert.ok(Number.isInteger(sig.signed_at));
  const full = { ...message, signedAt: sig.signed_at, nonce: sig.nonce };
  assert.equal(sig.signature, signDigest(TEST_KEY, typedDigest(kind, full)));
}

// ---------- the signing itself ----------

test('keccak-256 matches the known values', () => {
  assert.equal(keccak256('').toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256('abc').toString('hex'), '4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45');
  if (crypto.getHashes().includes('keccak-256')) { // (newer OpenSSL has it: check longer inputs too)
    for (const n of [135, 136, 137, 272, 1000]) {
      const data = crypto.randomBytes(n);
      assert.ok(keccak256(data).equals(crypto.createHash('keccak-256').update(data).digest()), `length ${n}`);
    }
  }
});

test('the address and signatures are exactly what eth_account makes', () => {
  assert.equal(addressOf(TEST_KEY), TEST_ADDRESS);
  assert.equal(signDigest(TEST_KEY, typedDigest('MemoriaMemory', MEMORY)), MEMORY_SIG);
  assert.equal(signDigest(TEST_KEY, typedDigest('MemoriaDelete', DELETE)), DELETE_SIG);
  assert.equal(signDigest(TEST_KEY, personalDigest(CHALLENGE)), CHALLENGE_SIG);
});

test('every signature has a low s and v of 27 or 28', () => {
  const half = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
  for (let i = 0; i < 40; i++) {
    const sig = signDigest(TEST_KEY, crypto.randomBytes(32));
    assert.match(sig, /^0x[0-9a-f]{128}(1b|1c)$/);
    assert.ok(BigInt('0x' + sig.slice(66, 130)) <= half);
  }
});

test('the fields are signed as Memoria stores them', () => {
  assert.deepEqual(memoryFields({ topic: '  project/x ', note: ' n ', reason: ' r ', source: '  a \n  b ',
    project: ' My-App ', confidence: ' HIGH ', valid_until: '2027-01-01' }), {
    topic: 'project/x', note: 'n', reason: 'r', confidence: 'high', source: 'a b', project: 'my-app',
    validUntil: '2027-01-01T23:59:59+00:00' });
  assert.deepEqual(memoryFields({ topic: 't', note: 'n', reason: 'r' }), {
    topic: 't', note: 'n', reason: 'r', confidence: 'medium', source: '', project: 'default', validUntil: '' });
  assert.equal(canonicalValidUntil('2027-01-01T18:00:00Z'), '2027-01-01T18:00:00+00:00');
  assert.equal(canonicalValidUntil('2027-01-01T18:00:00'), '2027-01-01T18:00:00+00:00'); // (no zone: UTC)
  assert.equal(canonicalValidUntil('2027-01-01T20:00:00+02:00'), '2027-01-01T18:00:00+00:00');
  assert.equal(canonicalValidUntil('2027-01-01T18:00:00.750Z'), '2027-01-01T18:00:00+00:00');
});

// ---------- which tool calls are signed ----------

test('save_memory, update_memory and delete_memory are signed; other tools are left alone', () => {
  const save = signToolArgs(LINKED, 'save_memory', { topic: 'project/demo', note: 'n', reason: 'r' });
  assertSigned(save.wallet_signature, 'MemoriaMemory', { account: 'acct_test', agentId: 'agent-one', memoryId: '',
    topic: 'project/demo', note: 'n', reason: 'r', confidence: 'medium', source: '', project: 'default', validUntil: '' });

  const del = signToolArgs(LINKED, 'delete_memory', { memory_id: 'mem_9' });
  assertSigned(del.wallet_signature, 'MemoriaDelete', { account: 'acct_test', agentId: 'agent-one', memoryId: 'mem_9' });

  const before = memoryFields({ topic: 'project/demo', note: 'old', reason: 'old reason', source: 'file.txt', confidence: 'low' });
  const upd = signToolArgs(LINKED, 'update_memory', { memory_id: 'mem_9', new_note: ' new ', reason: 'better', confidence: 'High' },
    { known: (id) => (id === 'mem_9' ? before : null) });
  assertSigned(upd.wallet_signature, 'MemoriaMemory', { account: 'acct_test', agentId: 'agent-one', memoryId: 'mem_9',
    topic: 'project/demo', note: 'new', reason: 'better', confidence: 'high', source: 'file.txt', project: 'default', validUntil: '' });

  const find = { query: 'x' };
  assert.equal(signToolArgs(LINKED, 'find_memory', find), find);
  const already = { note: 'n', wallet_signature: { address: '0x1' } };
  assert.equal(signToolArgs(LINKED, 'save_memory', already), already); // (the agent signed it itself)
  const plain = { note: 'n' };
  assert.equal(signToolArgs(null, 'save_memory', plain), plain); // (no wallet: unchanged)
});

test('an update of a memory not seen yet asks to look it up first', () => {
  assert.throws(() => signToolArgs(LINKED, 'update_memory', { memory_id: 'mem_x', new_note: 'n', reason: 'r' }),
    (err) => err instanceof NeedsMemoryError && /find_memory or list_memories/.test(err.message));
});

// ---------- the wallet commands ----------

function capture() {
  let text = '';
  return { out: (s) => { text += s; }, text: () => text };
}

test('wallet new makes a wallet, saves it privately and never prints the key', async () => {
  const ctx = testCtx();
  const io = capture();
  assert.equal(await runWallet(['new'], { ctx, out: io.out }), 0);
  const w = readWallet(ctx);
  assert.match(w.address, /^0x[0-9a-f]{40}$/);
  assert.equal(addressOf(w.privateKey), w.address);
  assert.ok(io.text().includes(w.address));
  assert.ok(!io.text().includes(w.privateKey.slice(2)));
  assert.equal(signingWallet(ctx), null); // (not linked yet: nothing is signed)
  if (process.platform !== 'win32') assert.equal(fs.statSync(walletFile(ctx)).mode & 0o777, 0o600);
  await assert.rejects(runWallet(['new'], { ctx, out: io.out }), /already a wallet/); // (never replaced)
  assert.equal(readWallet(ctx).privateKey, w.privateKey);
});

test('wallet import takes a key without showing it, and refuses what is not one', async () => {
  const ctx = testCtx();
  const io = capture();
  await assert.rejects(runWallet(['import'], { ctx, out: io.out, readKey: async () => 'not a key' }), /not a wallet private key/);
  assert.equal(readWallet(ctx), null);
  assert.equal(await runWallet(['import'], { ctx, out: io.out, readKey: async () => ` ${TEST_KEY.slice(2).toUpperCase()}\n` }), 0);
  assert.equal(readWallet(ctx).address, TEST_ADDRESS);
  assert.ok(!io.text().toLowerCase().includes(TEST_KEY.slice(2)));
});

test('wallet link signs the challenge and then signs memories as that agent', async () => {
  const ctx = testCtx();
  writeWallet(ctx, { address: TEST_ADDRESS, privateKey: TEST_KEY });
  const fake = fakeClient({ wallet_challenge: { message: CHALLENGE, nonce: '00' }, link_wallet: { linked: true } });
  const io = capture();
  assert.equal(await runWallet(['link'], { ctx, out: io.out, clientFactory: fake.factory }), 0);
  assert.deepEqual(fake.calls.map((c) => c.name), ['wallet_challenge', 'link_wallet']);
  assert.deepEqual(fake.calls[1].args, { address: TEST_ADDRESS, signature: CHALLENGE_SIG });
  assert.deepEqual(signingWallet(ctx), LINKED);
  const status = capture();
  await runWallet([], { ctx, out: status.out });
  assert.match(status.text(), /Linked to agent 'agent-one'/);
  for (const text of [io.text(), status.text()]) assert.ok(!text.includes(TEST_KEY.slice(2)));
});

test('a refused link leaves the wallet unlinked and shows no secrets', async () => {
  const ctx = testCtx();
  writeWallet(ctx, { address: TEST_ADDRESS, privateKey: TEST_KEY });
  const fake = fakeClient({ wallet_challenge: { message: CHALLENGE }, link_wallet: new Error(`refused ${FAKE_KEY} ${TEST_KEY}`) });
  await assert.rejects(runWallet(['link'], { ctx, out: () => {}, clientFactory: fake.factory }),
    (err) => !err.message.includes(FAKE_KEY) && !err.message.includes(TEST_KEY.slice(2)));
  assert.equal(signingWallet(ctx), null);
});

// ---------- the proxy ----------

/** Run the proxy against a fake Memoria; send(msg) waits for its answer. */
function proxyWith(ctx, answer) {
  const sent = [];
  const fetchImpl = async (url, options) => {
    const msg = JSON.parse(options.body);
    sent.push(msg);
    if (msg.id === undefined) return new Response(null, { status: 202 });
    const result = msg.method === 'initialize' ? { protocolVersion: '2025-06-18', capabilities: {} } : answer(msg);
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }),
      { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = new Map();
  const waiting = new Map();
  let buf = '';
  output.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const reply = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      replies.set(reply.id, reply);
      waiting.get(reply.id)?.(reply);
    }
  });
  const done = runProxy({ ctx, input, output, fetchImpl });
  let id = 0;
  const send = (method, params) => new Promise((resolve) => {
    const msg = { jsonrpc: '2.0', id: ++id, method, params };
    waiting.set(msg.id, resolve);
    input.write(JSON.stringify(msg) + '\n');
  });
  const call = (name, args) => send('tools/call', { name, arguments: args });
  return { sent, send, call, close: async () => { input.end(); await done; } };
}

const asResult = (data) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: { result: data } });
const SHOWN = { memory_id: 'mem_1', saved_by: 'agent-one', topic: 'project/demo', note: 'We use pnpm.', reason: 'from the lockfile',
  confidence: 'high', source: 'no source', has_source: false, project: 'demo-app', valid_until: null, verification: 'verified' };

test('with a linked wallet the proxy signs saves, updates and deletes', async () => {
  const ctx = testCtx({ env: { MEMORIA_URL: 'https://memoria.example' } });
  writeWallet(ctx, LINKED);
  const p = proxyWith(ctx, (msg) => {
    const { name } = msg.params;
    if (name === 'find_memory') return asResult([SHOWN, { ...SHOWN, memory_id: 'mem_other', saved_by: 'someone-else' }]);
    if (name === 'save_memory') return asResult({ ...SHOWN, memory_id: 'mem_2' });
    return asResult({ ok: true });
  });
  await p.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  await p.call('save_memory', { topic: 'project/demo', note: 'We use pnpm.', reason: 'from the lockfile', confidence: 'high', project: 'demo-app' });
  const tools = () => p.sent.filter((m) => m.method === 'tools/call');
  const save = tools().at(-1).params.arguments;
  assertSigned(save.wallet_signature, 'MemoriaMemory', { account: 'acct_test', agentId: 'agent-one', memoryId: '',
    topic: 'project/demo', note: 'We use pnpm.', reason: 'from the lockfile', confidence: 'high', source: '', project: 'demo-app', validUntil: '' });

  // An update needs the memory first: refused here, without reaching Memoria (no credit used).
  const count = tools().length;
  const refused = await p.call('update_memory', { memory_id: 'mem_1', new_note: 'We use pnpm 9.', reason: 'upgraded' });
  assert.match(refused.error.message, /find_memory or list_memories/);
  assert.equal(tools().length, count);

  await p.call('find_memory', { query: 'pnpm' });
  assert.equal(tools().at(-1).params.arguments.wallet_signature, undefined);
  await p.call('update_memory', { memory_id: 'mem_1', new_note: 'We use pnpm 9.', reason: 'upgraded' });
  assertSigned(tools().at(-1).params.arguments.wallet_signature, 'MemoriaMemory', { account: 'acct_test', agentId: 'agent-one',
    memoryId: 'mem_1', topic: 'project/demo', note: 'We use pnpm 9.', reason: 'upgraded', confidence: 'high', source: '',
    project: 'demo-app', validUntil: '' });
  // The memory just saved is known too; another agent's memory is not.
  await p.call('update_memory', { memory_id: 'mem_2', new_note: 'x', reason: 'y' });
  assert.ok(tools().at(-1).params.arguments.wallet_signature);
  const other = await p.call('update_memory', { memory_id: 'mem_other', new_note: 'x', reason: 'y' });
  assert.ok(other.error);

  await p.call('delete_memory', { memory_id: 'mem_1' });
  assertSigned(tools().at(-1).params.arguments.wallet_signature, 'MemoriaDelete', { account: 'acct_test', agentId: 'agent-one', memoryId: 'mem_1' });
  await p.close();
  assert.ok(!JSON.stringify(p.sent).includes(TEST_KEY.slice(2))); // (the key itself is never sent)
});

test('without a linked wallet the proxy sends tool calls exactly as before', async () => {
  for (const setup of [() => {}, (ctx) => writeWallet(ctx, { address: TEST_ADDRESS, privateKey: TEST_KEY })]) {
    const ctx = testCtx({ env: { MEMORIA_URL: 'https://memoria.example' } });
    setup(ctx);
    const p = proxyWith(ctx, () => asResult({ ok: true }));
    await p.send('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    const args = { memory_id: 'mem_1', new_note: 'n', reason: 'r' };
    await p.call('update_memory', args);
    await p.call('save_memory', { topic: 't', note: 'n', reason: 'r' });
    await p.close();
    const calls = p.sent.filter((m) => m.method === 'tools/call');
    assert.deepEqual(calls[0].params.arguments, args);
    assert.equal(calls[1].params.arguments.wallet_signature, undefined);
  }
});

// ---------- the SessionEnd hook ----------

const SESSION = [
  user('Please add a retry with backoff to the upload function in src/upload.js'),
  assistant('I added a retry loop with exponential backoff (3 tries, 500ms base) to upload() and a test that simulates two failures before success.'),
  user('Great, and make the logger quieter for the retries please'),
  assistant('Done: retries now log at debug level. All 42 tests pass and the upload test covers the retry path.'),
];

test('the SessionEnd summary is signed with a linked wallet, and unsigned without one', async () => {
  for (const linked of [true, false]) {
    const ctx = testCtx();
    if (linked) writeWallet(ctx, LINKED);
    const cwd = path.join(tmpDir(), 'demo-app');
    fs.mkdirSync(cwd);
    const fake = fakeClient({ save_memory: { memory_id: 'x' } });
    const input = JSON.stringify({ session_id: 'sess-w', transcript_path: writeTranscript(tmpDir(), SESSION), cwd });
    await runHook('session-end', input, { ctx, clientFactory: fake.factory });
    assert.equal(fake.calls.length, 1);
    const { args } = fake.calls[0];
    if (!linked) {
      assert.equal(args.wallet_signature, undefined);
      continue;
    }
    assertSigned(args.wallet_signature, 'MemoriaMemory', { account: 'acct_test', agentId: 'agent-one', memoryId: '',
      ...memoryFields(args) });
    assert.equal(args.wallet_signature.signed_at, Math.floor(ctx.now() / 1000));
  }
});
