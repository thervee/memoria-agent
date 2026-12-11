// Receipts: `memoria-agent receipt verify` checks a Memoria receipt without Memoria. The
// fixtures are real receipts made by Memoria's own server code in its tests (a throwaway
// wallet and a local test chain, py-evm): one as save_memory returned it, and the same memory
// after its batch was posted. The chain is answered from that test chain's transaction
// receipt, so nothing here touches the network or a real chain.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJson, recoverAddress, runReceipt, verifyReceipt } from '../src/receipt.js';
import { signDigest, typedDigest } from '../src/wallet.js';
import { tmpDir } from './helpers.js';

const FIXTURES = JSON.parse(fs.readFileSync(new URL('./fixtures/receipts.json', import.meta.url), 'utf8'));
const copy = (v) => JSON.parse(JSON.stringify(v));
const names = (result, ok = true) => result.checks.filter((c) => c.ok === ok).map((c) => c.check);

function rpc(url, method) {
  if (method === 'eth_chainId') return FIXTURES.rpc.chain_id;
  if (method === 'eth_getTransactionReceipt') return copy(FIXTURES.rpc.receipt);
  throw new Error(`unexpected RPC call ${method}`);
}
const check = (receipt, opts = {}) => verifyReceipt(copy(receipt), { rpc, rpcUrl: 'local', ...opts });

test('the receipt a save returns checks, and says what waits for the hourly batch', async () => {
  const result = await check(FIXTURES.saved);
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(names(result), ['content', 'memoria', 'wallet']);
  assert.match(result.summary, /waiting for the hourly batch/);
});

test('an anchored receipt checks all the way to the chain', async () => {
  const result = await check(FIXTURES.anchored);
  assert.equal(result.ok, true, result.summary);
  assert.deepEqual(names(result), ['content', 'memoria', 'wallet', 'leaf', 'proof', 'chain (Robinhood Chain)']);
  assert.equal(result.summary, 'Every check passed.');
  const unicode = await check(FIXTURES.unicode);
  assert.equal(unicode.ok, true, unicode.summary);
  const offline = await check(FIXTURES.anchored, { checkChain: false });
  assert.equal(offline.ok, true);
  assert.match(offline.summary, /the chain \(not asked\)/);
});

const CHANGES = [
  [(r) => { r.signed_content = r.signed_content.replace('ETH', 'BTC'); }, 'content'],
  [(r) => { r.memory_id = 'm_other'; }, 'content'],
  [(r) => { r.server_signature.signature = 'A'.repeat(86); }, 'memoria'],
  [(r) => { r.wallet_signature.typed_data.message.note = 'BTC'; }, 'wallet'],
  [(r) => { r.wallet_signature.address = '0x' + '11'.repeat(20); }, 'wallet'],
  [(r) => { r.leaf.data.at = '2020-01-01T00:00:00+00:00'; }, 'leaf'],
  [(r) => { r.leaf.salt = '0x' + '00'.repeat(32); }, 'leaf'],
  [(r) => { r.anchor.root = '0x' + '22'.repeat(32); }, 'proof'],
  [(r) => { r.anchor.proof[0].side = r.anchor.proof[0].side === 'left' ? 'right' : 'left'; }, 'proof'],
  [(r) => { r.anchor.posts[0].contract = '0x' + '33'.repeat(20); }, 'chain (Robinhood Chain)'],
  [(r) => { r.anchor.batch += 5; }, 'chain (Robinhood Chain)'],
];

test('any change to a receipt fails its check', async () => {
  for (const [change, fails] of CHANGES) {
    const r = copy(FIXTURES.anchored);
    change(r);
    const result = await check(r);
    assert.equal(result.ok, false, `${change}`);
    assert.ok(names(result, false).includes(fails), `${change}: ${result.summary}`);
  }
});

test('a failed transaction or the wrong chain is refused', async () => {
  const failed = await verifyReceipt(copy(FIXTURES.anchored), { rpcUrl: 'local',
    rpc: (u, m) => (m === 'eth_getTransactionReceipt' ? { ...rpc(u, m), status: '0x0' } : rpc(u, m)) });
  assert.match(failed.checks.at(-1).detail, /the transaction failed/);
  const wrong = await verifyReceipt(copy(FIXTURES.anchored), { rpcUrl: 'local',
    rpc: (u, m) => (m === 'eth_chainId' ? '0x1' : rpc(u, m)) });
  assert.match(wrong.checks.at(-1).detail, /is on chain 1/);
});

test('a post without its transaction is found by its event', async () => {
  const r = copy(FIXTURES.anchored);
  r.anchor.posts[0].tx = null;
  const result = await verifyReceipt(r, { rpcUrl: 'local', rpc: (u, m, params) => {
    if (m === 'eth_getLogs') return rpc(u, 'eth_getTransactionReceipt').logs.filter((l) => l.topics[1] === params[0].topics[1]);
    return rpc(u, m);
  } });
  assert.equal(result.ok, true, result.summary);
  assert.match(result.checks.at(-1).detail, /Anchored events/);
});

test('recovering an address matches the signer, for many signatures', () => {
  const key = '0x4c0883a69102937d6231471b5dbb6204fe5129617082792ae468d01a3f362318';
  for (let i = 0; i < 5; i++) {
    const digest = typedDigest('MemoriaDelete', { account: 'a', agentId: `agent-${i}`, memoryId: 'm', signedAt: i, nonce: '0x' + 'ab'.repeat(32) });
    assert.equal(recoverAddress(digest, signDigest(key, digest)), '0x2c7536e3605d9c16a7a3d7b1898e529396a65c23');
  }
  assert.equal(recoverAddress(Buffer.alloc(32), '0x00'), null);
});

test('the leaf JSON is written exactly as Python writes it', () => {
  assert.equal(canonicalJson({ b: 1, a: 'é “q”\n', c: null }), '{"a":"é “q”\\n","b":1,"c":null}');
});

test('the command reads a saved answer or a receipt and says what passed', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'receipt.json');
  fs.writeFileSync(file, JSON.stringify({ memory_id: 'x', receipt: FIXTURES.anchored }));
  let out = '';
  const sink = { write: (s) => { out += s; } };
  assert.equal(await runReceipt(['verify', file, '--rpc', 'local'], { out: sink, rpc }), 0);
  assert.match(out, /ok {4}chain \(Robinhood Chain\)/);
  assert.match(out, /Every check passed\./);
  const bad = copy(FIXTURES.anchored);
  bad.signed_content += ' ';
  fs.writeFileSync(file, JSON.stringify(bad));
  out = '';
  assert.equal(await runReceipt(['verify', file, '--no-chain'], { out: sink, rpc }), 1);
  assert.match(out, /FAIL {2}content/);
  assert.equal(await runReceipt(['check'], { out: sink }), 2);
});

test('not a receipt', async () => {
  const result = await verifyReceipt({ note: 'hi' });
  assert.equal(result.ok, false);
  assert.equal(result.checks[0].check, 'receipt');
});
