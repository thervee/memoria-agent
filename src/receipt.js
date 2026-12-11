// Check a Memoria receipt without trusting or calling Memoria (the same checks as receipts.py
// in Memoria's own repository). save_memory and update_memory return a receipt; get_receipt
// returns it again with its Merkle proof and on-chain transaction once the memory's hourly
// batch is built and posted. Save either as a JSON file, then:
//
//   memoria-agent receipt verify receipt.json [--rpc URL] [--no-chain]
//
// What is checked: the signed content's SHA-256; Memoria's Ed25519 signature of it (this shows
// it wasn't changed, not who holds that key); the wallet's EIP-712 signature and that it
// signed this content; the leaf's inputs and hash; the Merkle proof up to the batch's root;
// and, from a Robinhood Chain RPC you choose, that the transaction succeeded and logged
// Anchored(batch, root) from the anchor contract. No dependencies, and no key is involved.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { keccak256, typedDigest } from './wallet.js';

const RECEIPT_TYPE = 'memoria-receipt';
const CONTENT_PREFIX = 'memoria-memory-v1|';
export const ANCHORED_TOPIC = '0x' + keccak256('Anchored(uint64,bytes32,bytes32,uint64,uint64,uint32)').toString('hex');
export const PUBLIC_RPCS = { 4663: 'https://rpc.mainnet.chain.robinhood.com', 8453: 'https://mainnet.base.org' };
const hex = (buf) => '0x' + Buffer.from(buf).toString('hex');
const bytes = (h) => Buffer.from(String(h || '').replace(/^0x/, ''), 'hex');

// ---------- the leaf and the Merkle tree (anchors.py) ----------

/** JSON with sorted keys and no spaces, as Python's json.dumps(sort_keys=True, ensure_ascii=False). */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}

export function leafHash(salt, data) {
  return hex(keccak256(Buffer.concat([Buffer.from([0]), bytes(salt), Buffer.from(canonicalJson(data), 'utf8')])));
}

export function rootFromProof(leaf, proof) {
  let node = bytes(leaf);
  for (const step of proof || []) {
    const other = bytes(step.hash);
    node = keccak256(Buffer.concat([Buffer.from([1]), ...(step.side === 'left' ? [other, node] : [node, other])]));
  }
  return hex(node);
}

// ---------- recovering a wallet address from its signature (secp256k1) ----------

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G = [0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n];
const mod = (a, m) => ((a % m) + m) % m;
function modPow(base, exp, m) {
  let result = 1n;
  base = mod(base, m);
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % m;
    base = (base * base) % m;
    exp >>= 1n;
  }
  return result;
}
const inv = (a, m) => modPow(mod(a, m), m - 2n, m);
function add(p, q) {
  if (!p) return q;
  if (!q) return p;
  if (p[0] === q[0] && mod(p[1] + q[1], P) === 0n) return null;
  const l = p[0] === q[0] && p[1] === q[1]
    ? mod(3n * p[0] * p[0] * inv(2n * p[1], P), P)
    : mod((q[1] - p[1]) * inv(q[0] - p[0], P), P);
  const x = mod(l * l - p[0] - q[0], P);
  return [x, mod(l * (p[0] - x) - p[1], P)];
}
function mul(point, k) {
  let result = null;
  for (let addend = point; k > 0n; k >>= 1n, addend = add(addend, addend)) {
    if (k & 1n) result = add(result, addend);
  }
  return result;
}

/** The address (lowercase 0x...) that signed this 32-byte digest, or null. */
export function recoverAddress(digest, signature) {
  const sig = bytes(signature);
  if (sig.length !== 65) return null;
  const r = BigInt(hex(sig.subarray(0, 32)));
  const s = BigInt(hex(sig.subarray(32, 64)));
  const v = sig[64] >= 27 ? sig[64] - 27 : sig[64];
  if (r <= 0n || r >= N || s <= 0n || s >= N || v > 1) return null;
  const ySquared = mod(r * r * r + 7n, P);
  let y = modPow(ySquared, (P + 1n) / 4n, P);
  if ((y * y) % P !== ySquared) return null;
  if ((y & 1n) !== BigInt(v)) y = P - y;
  const z = BigInt(hex(digest)) % N;
  const rInv = inv(r, N);
  const Q = add(mul([r, y], mod(s * rInv, N)), mul(G, mod(-z * rInv, N)));
  if (!Q) return null;
  const pub = Buffer.from(Q[0].toString(16).padStart(64, '0') + Q[1].toString(16).padStart(64, '0'), 'hex');
  return hex(keccak256(pub).subarray(12));
}

// ---------- the checks ----------

async function rpcCall(url, method, params) {
  const res = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(20000),
  });
  const answer = await res.json();
  if (answer.error) throw new Error(answer.error.message || 'RPC error');
  return answer.result;
}

const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');

async function checkPost(add, post, anchor, rpcUrl, rpc) {
  const name = `chain (${post.label || post.network})`;
  const contract = String(post.contract || '').toLowerCase();
  const url = rpcUrl || PUBLIC_RPCS[post.chain_id];
  if (!contract || !url) return add(name, false, "the receipt doesn't name the contract or chain");
  try {
    const chain = parseInt(await rpc(url, 'eth_chainId', []), 16);
    if (chain !== post.chain_id) return add(name, false, `the RPC is on chain ${chain}, not ${post.chain_id}`);
    const batchTopic = word(anchor.batch);
    const root = String(anchor.root).toLowerCase();
    let logs;
    let where;
    if (post.tx) {
      const got = await rpc(url, 'eth_getTransactionReceipt', [post.tx]);
      if (!got) return add(name, false, `transaction ${post.tx} not found`);
      if (parseInt(got.status || '0x0', 16) !== 1) return add(name, false, 'the transaction failed');
      logs = got.logs || [];
      where = `transaction ${post.tx}`;
    } else {
      logs = (await rpc(url, 'eth_getLogs', [{ address: contract, fromBlock: '0x0', toBlock: 'latest',
        topics: [ANCHORED_TOPIC, batchTopic] }])) || [];
      where = "the contract's Anchored events";
    }
    for (const log of logs) {
      const topics = (log.topics || []).map((t) => String(t).toLowerCase());
      if (String(log.address || '').toLowerCase() === contract && topics.length >= 3
          && topics[0] === ANCHORED_TOPIC && topics[1] === batchTopic && topics[2] === root) {
        return add(name, true, `${where} posted batch ${anchor.batch} with this root to ${contract}`);
      }
    }
    return add(name, false, `${where} has no Anchored(batch ${anchor.batch}, ${root}) from ${contract}`);
  } catch (err) {
    return add(name, false, `couldn't ask the chain: ${err.message}`);
  }
}

function ed25519Verify(publicKey, message, signature) {
  try {
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
    return crypto.verify(null, message, key, Buffer.from(signature, 'base64url'));
  } catch {
    return false;
  }
}

/** Check a receipt. Resolves to { ok, status, checks: [{ check, ok, detail }], summary }. */
export async function verifyReceipt(receipt, { rpcUrl = null, checkChain = true, rpc = rpcCall } = {}) {
  const checks = [];
  const skipped = [];
  const add = (check, ok, detail) => { checks.push({ check, ok: Boolean(ok), detail }); return Boolean(ok); };
  if (!receipt || typeof receipt !== 'object' || receipt.type !== RECEIPT_TYPE) {
    add('receipt', false, "this isn't a Memoria receipt");
    return { ok: false, status: null, checks, summary: 'not a receipt' };
  }
  const { memory_id: memoryId, version, content_sha256: contentSha } = receipt;
  const text = receipt.signed_content;
  let fields = null;

  if (text === null || text === undefined) {
    skipped.push("content and Memoria's signature (this receipt has no signed content: use the receipt saved when this version was written)");
  } else {
    const content = Buffer.from(text, 'utf8');
    const ok = crypto.createHash('sha256').update(content).digest('hex') === contentSha;
    if (ok && text.startsWith(CONTENT_PREFIX)) {
      try { fields = JSON.parse(text.slice(CONTENT_PREFIX.length)); } catch { fields = null; }
    }
    if (!ok) add('content', false, "the signed content doesn't hash to content_sha256");
    else if (!fields || fields.id !== memoryId) add('content', false, "the signed content isn't this memory's");
    else add('content', true, `sha256 ${contentSha}, memory ${memoryId}`);

    const sig = receipt.server_signature || {};
    if (sig.algorithm === 'ed25519' && ed25519Verify(sig.public_key || '', content, sig.signature || '')) {
      add('memoria', true, `signed for ${sig.signed_by} with public key ${sig.public_key}`);
    } else {
      add('memoria', false, "Memoria's signature doesn't match the content");
    }
  }

  const wallet = receipt.wallet_signature;
  if (wallet) {
    const data = wallet.typed_data || {};
    const message = data.message || {};
    let signer = null;
    try {
      if (data.primaryType === 'MemoriaMemory') signer = recoverAddress(typedDigest('MemoriaMemory', message), wallet.signature);
    } catch { signer = null; }
    const address = String(wallet.address || '').toLowerCase();
    if (!signer || signer !== address) add('wallet', false, "the wallet signature doesn't match its typed data");
    else if (!['', memoryId].includes(message.memoryId)) add('wallet', false, 'the wallet signed a different memory');
    else if (fields && (['topic', 'note', 'reason', 'confidence'].some((f) => message[f] !== fields[f])
        || message.source !== (fields.source || '') || message.project !== (fields.project || 'default')
        || message.validUntil !== (fields.valid_until || '') || message.agentId !== fields.agent_id
        || message.account !== (fields.account || 'local'))) {
      add('wallet', false, 'the wallet signed different content');
    } else {
      add('wallet', true, `signed by wallet ${address}${fields ? '' : ' (its content not compared: no signed content)'}`);
    }
  }

  const { leaf, anchor } = receipt;
  if (!leaf) {
    skipped.push(`the leaf, proof and chain (${receipt.status})`);
  } else {
    const data = leaf.data || {};
    const server = (receipt.server_signature || {}).signature;
    const problems = [
      ['memory', data.memory_id === memoryId && data.version === version],
      ['content hash', data.content_sha256 === contentSha],
      ["Memoria's signature", server === undefined || server === null || data.server_signature === String(server).toLowerCase()],
      ['wallet signature', !wallet || data.wallet_signature === String(wallet.signature || '').toLowerCase()],
    ].filter(([, ok]) => !ok).map(([n]) => n);
    if (problems.length) {
      add('leaf', false, `the leaf's ${problems.join(', ')} don't match this receipt`);
    } else if (data.seq === null || data.seq === undefined || !leaf.hash) {
      skipped.push('the leaf hash, proof and chain (waiting for the hourly batch: fetch the receipt again with get_receipt)');
    } else if (leafHash(leaf.salt || '0x', data) !== leaf.hash) {
      add('leaf', false, "the leaf's data doesn't give its hash");
    } else {
      add('leaf', true, `leaf ${leaf.hash} (sequence ${data.seq})`);
      if (!anchor) {
        skipped.push('the proof and chain (no batch yet)');
      } else if (rootFromProof(leaf.hash, anchor.proof) !== String(anchor.root || '').toLowerCase()) {
        add('proof', false, "the Merkle proof doesn't lead to the root");
      } else {
        add('proof', true, `leads to root ${anchor.root} of batch ${anchor.batch}`);
        const posts = (anchor.posts || []).filter((p) => p.status === 'posted');
        if (!posts.length) skipped.push("the chain (the batch isn't posted yet)");
        else if (!checkChain) skipped.push('the chain (not asked)');
        else for (const post of posts) await checkPost(add, post, anchor, rpcUrl, rpc);
      }
    }
  }

  const ok = checks.length > 0 && checks.every((c) => c.ok);
  const failed = checks.filter((c) => !c.ok).map((c) => c.check);
  let summary = checks.length ? (ok ? 'Every check passed.' : `FAILED: ${failed.join(', ')}.`) : 'Nothing could be checked.';
  if (skipped.length) summary += ` Not checked: ${skipped.join('; ')}.`;
  return { ok, status: receipt.status ?? null, checks, summary };
}

/** memoria-agent receipt verify <file> [--rpc URL] [--no-chain] */
export async function runReceipt(args, { out = process.stdout, rpc } = {}) {
  const rest = [...args];
  const usage = 'Usage: memoria-agent receipt verify <receipt.json> [--rpc URL] [--no-chain]\n';
  let checkChain = true;
  let rpcUrl = null;
  const noChain = rest.indexOf('--no-chain');
  if (noChain >= 0) { rest.splice(noChain, 1); checkChain = false; }
  const at = rest.indexOf('--rpc');
  if (at >= 0) { rpcUrl = rest[at + 1] || null; rest.splice(at, 2); }
  if (rest[0] !== 'verify' || rest.length !== 2 || (at >= 0 && !rpcUrl)) {
    process.stderr.write(usage);
    return 2;
  }
  let receipt = JSON.parse(fs.readFileSync(rest[1], 'utf8'));
  if (receipt && typeof receipt.receipt === 'object' && receipt.receipt) receipt = receipt.receipt; // (a whole save_memory answer)
  const result = await verifyReceipt(receipt, { rpcUrl, checkChain, ...(rpc ? { rpc } : {}) });
  for (const c of result.checks) out.write(`${c.ok ? 'ok  ' : 'FAIL'}  ${c.check.padEnd(8)}  ${c.detail}\n`);
  out.write(result.summary + '\n');
  return result.ok ? 0 : 1;
}
