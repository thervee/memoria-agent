// Wallet-signed memories. With a wallet set up (`memoria-agent wallet new` or `wallet import`,
// then `wallet link`), every save_memory, update_memory and delete_memory this tool sends is
// also signed by the agent's own wallet (EIP-712), so anyone can check the agent wrote it
// without trusting whoever runs Memoria. Memoria checks the signature and stores it as is.
//
// No dependencies: keccak-256 is written out below, and the secp256k1 maths that touches the
// private key (the public key and k*G) is done by Node's own crypto (OpenSSL). The wallet key
// lives only in ~/.memoria/wallet.json (mode 0600) and is never printed, logged or sent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';

// ---------- keccak-256 (the hash Ethereum uses: SHA-3 with the original padding) ----------

const MASK = (1n << 64n) - 1n;
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an, 0x8000000080008000n,
  0x000000000000808bn, 0x0000000080000001n, 0x8000000080008081n, 0x8000000000008009n,
  0x000000000000008an, 0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n, 0x8000000000008003n,
  0x8000000000008002n, 0x8000000000000080n, 0x000000000000800an, 0x800000008000000an,
  0x8000000080008081n, 0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n,
];
// Rotation offsets r[x][y].
const ROT = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61],
  [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]].map((col) => col.map(BigInt));
const rotl = (v, n) => (n === 0n ? v : ((v << n) | (v >> (64n - n))) & MASK);

function keccakF(A) {
  const C = new Array(5);
  const B = new Array(25);
  for (let round = 0; round < 24; round++) {
    for (let x = 0; x < 5; x++) C[x] = A[x] ^ A[x + 5] ^ A[x + 10] ^ A[x + 15] ^ A[x + 20];
    for (let x = 0; x < 5; x++) {
      const D = C[(x + 4) % 5] ^ rotl(C[(x + 1) % 5], 1n);
      for (let y = 0; y < 25; y += 5) A[x + y] ^= D;
    }
    for (let x = 0; x < 5; x++) {
      for (let y = 0; y < 5; y++) B[y + 5 * ((2 * x + 3 * y) % 5)] = rotl(A[x + 5 * y], ROT[x][y]);
    }
    for (let y = 0; y < 25; y += 5) {
      for (let x = 0; x < 5; x++) A[x + y] = B[x + y] ^ (~B[((x + 1) % 5) + y] & MASK & B[((x + 2) % 5) + y]);
    }
    A[0] ^= RC[round];
  }
}

export function keccak256(data) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
  const rate = 136;
  const padded = Buffer.alloc((Math.floor(bytes.length / rate) + 1) * rate);
  bytes.copy(padded);
  padded[bytes.length] ^= 0x01;
  padded[padded.length - 1] ^= 0x80;
  const A = new Array(25).fill(0n);
  for (let off = 0; off < padded.length; off += rate) {
    for (let i = 0; i < rate / 8; i++) A[i] ^= padded.readBigUInt64LE(off + i * 8);
    keccakF(A);
  }
  const out = Buffer.alloc(32);
  for (let i = 0; i < 4; i++) out.writeBigUInt64LE(A[i], i * 8);
  return out;
}

// ---------- secp256k1 signatures (deterministic, RFC 6979, as every Ethereum wallet) ----------

const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const HALF_N = N >> 1n;
const toBig = (buf) => BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
const to32 = (n) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');

function modPow(base, exp, mod) {
  let result = 1n;
  base %= mod;
  while (exp > 0n) {
    if (exp & 1n) result = (result * base) % mod;
    base = (base * base) % mod;
    exp >>= 1n;
  }
  return result;
}

/** The uncompressed public key (65 bytes) for a 32-byte private key, from OpenSSL. */
function publicKey(priv) {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(priv);
  return ecdh.getPublicKey(null, 'uncompressed');
}

export function isPrivateKey(hex) {
  if (typeof hex !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(hex.trim())) return false;
  const d = toBig(Buffer.from(hex.trim().replace(/^0x/, ''), 'hex'));
  return d > 0n && d < N;
}

function privBytes(hex) {
  if (!isPrivateKey(hex)) throw new Error('That is not a wallet private key (64 hex characters).');
  return Buffer.from(hex.trim().replace(/^0x/, ''), 'hex');
}

/** The wallet address (lowercase 0x...) for a private key. */
export function addressOf(privateKeyHex) {
  return '0x' + keccak256(publicKey(privBytes(privateKeyHex)).subarray(1)).subarray(12).toString('hex');
}

export function newPrivateKey() {
  for (;;) {
    const k = crypto.randomBytes(32);
    const d = toBig(k);
    if (d > 0n && d < N) return '0x' + k.toString('hex');
  }
}

const hmac = (key, ...parts) => crypto.createHmac('sha256', key).update(Buffer.concat(parts)).digest();

/** Sign a 32-byte digest: 0x + r + s + v (65 bytes, v 27 or 28, low s). */
export function signDigest(privateKeyHex, digest) {
  const priv = privBytes(privateKeyHex);
  const d = toBig(priv);
  const z = toBig(digest);
  const h1 = to32(z % N);
  let V = Buffer.alloc(32, 1);
  let K = Buffer.alloc(32, 0);
  K = hmac(K, V, Buffer.from([0]), priv, h1);
  V = hmac(K, V);
  K = hmac(K, V, Buffer.from([1]), priv, h1);
  V = hmac(K, V);
  for (;;) {
    V = hmac(K, V);
    const k = toBig(V);
    if (k > 0n && k < N) {
      const R = publicKey(V); // k*G, done by OpenSSL
      const rx = toBig(R.subarray(1, 33));
      const r = rx % N;
      let s = (modPow(k, N - 2n, N) * ((z + r * d) % N)) % N;
      let recovery = (R[64] & 1) | (rx >= N ? 2 : 0);
      if (r !== 0n && s !== 0n) {
        if (s > HALF_N) {
          s = N - s;
          recovery ^= 1;
        }
        return '0x' + to32(r).toString('hex') + to32(s).toString('hex') + (27 + (recovery & 1)).toString(16);
      }
    }
    K = hmac(K, V, Buffer.from([0]));
    V = hmac(K, V);
  }
}

// ---------- what is signed ----------

/** EIP-191 personal_sign, as wallet_challenge asks for. */
export function personalDigest(text) {
  const body = Buffer.from(String(text), 'utf8');
  return keccak256(Buffer.concat([Buffer.from(`\x19Ethereum Signed Message:\n${body.length}`, 'utf8'), body]));
}

// The same typed data Memoria's server checks (walletsig.py).
export const DOMAIN = { name: 'Memoria', version: '1' };
const TYPES = {
  MemoriaMemory: [['account', 'string'], ['agentId', 'string'], ['memoryId', 'string'],
    ['topic', 'string'], ['note', 'string'], ['reason', 'string'], ['confidence', 'string'],
    ['source', 'string'], ['project', 'string'], ['validUntil', 'string'],
    ['signedAt', 'uint64'], ['nonce', 'bytes32']],
  MemoriaDelete: [['account', 'string'], ['agentId', 'string'], ['memoryId', 'string'],
    ['signedAt', 'uint64'], ['nonce', 'bytes32']],
};

function encodeField(type, value) {
  if (type === 'string') return keccak256(String(value));
  if (type === 'uint64') return to32(BigInt(value));
  if (type === 'bytes32') return Buffer.from(String(value).replace(/^0x/, ''), 'hex');
  throw new Error(`unsupported type ${type}`);
}

function structHash(name, fields, message) {
  const typeString = `${name}(${fields.map(([n, t]) => `${t} ${n}`).join(',')})`;
  return keccak256(Buffer.concat([keccak256(typeString),
    ...fields.map(([n, t]) => encodeField(t, message[n]))]));
}

export function typedDigest(kind, message) {
  const domain = structHash('EIP712Domain', [['name', 'string'], ['version', 'string']], DOMAIN);
  return keccak256(Buffer.concat([Buffer.from([0x19, 0x01]), domain, structHash(kind, TYPES[kind], message)]));
}

// The fields as Memoria stores them, so the signature matches what the server checks.
const text = (v) => (v === undefined || v === null ? '' : String(v)).trim();

export function canonicalValidUntil(value) {
  const t = text(value);
  if (!t) return '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return `${t}T23:59:59+00:00`;
  const zoned = /([zZ]|[+-]\d{2}:?\d{2})$/.test(t) ? t : `${t}Z`; // no zone: UTC
  const when = new Date(zoned);
  if (Number.isNaN(when.getTime())) return t; // (Memoria will refuse it and say why)
  return when.toISOString().slice(0, 19) + '+00:00';
}

/** A memory's signed fields, from save_memory arguments (or a memory with changes on top). */
export function memoryFields({ topic, note, reason, confidence, source, project, valid_until: validUntil }) {
  return {
    topic: text(topic),
    note: text(note),
    reason: text(reason),
    confidence: text(confidence || 'medium').toLowerCase(),
    source: (source === undefined || source === null ? '' : String(source)).split(/\s+/).filter(Boolean).join(' '),
    project: text(project).toLowerCase() || 'default',
    validUntil: canonicalValidUntil(validUntil),
  };
}

/** The fields of a memory as find_memory / list_memories / save_memory show it. */
export function fieldsOfShown(mem) {
  return {
    topic: text(mem.topic),
    note: text(mem.note),
    reason: text(mem.reason),
    confidence: text(mem.confidence).toLowerCase(),
    source: mem.has_source === false ? '' : (mem.source && mem.source !== 'no source' ? String(mem.source) : ''),
    project: text(mem.project).toLowerCase() || 'default',
    validUntil: canonicalValidUntil(mem.valid_until),
  };
}

/** The wallet_signature argument for a memory (memoryId '' for a save) or a delete. */
export function signMemory(wallet, fields, memoryId = '', { now = Date.now() } = {}) {
  const message = { account: wallet.account, agentId: wallet.agent, memoryId, ...fields,
    signedAt: Math.floor(now / 1000), nonce: '0x' + crypto.randomBytes(32).toString('hex') };
  return { address: wallet.address, signature: signDigest(wallet.privateKey, typedDigest('MemoriaMemory', message)),
    signed_at: message.signedAt, nonce: message.nonce };
}

export function signDelete(wallet, memoryId, { now = Date.now() } = {}) {
  const message = { account: wallet.account, agentId: wallet.agent, memoryId: String(memoryId),
    signedAt: Math.floor(now / 1000), nonce: '0x' + crypto.randomBytes(32).toString('hex') };
  return { address: wallet.address, signature: signDigest(wallet.privateKey, typedDigest('MemoriaDelete', message)),
    signed_at: message.signedAt, nonce: message.nonce };
}

// ---------- the wallet file ----------

export function walletFile(ctx) {
  return path.join(paths(ctx).memoriaDir, 'wallet.json');
}

/** The wallet, or null. {address, privateKey, account?, agent?} (account and agent once linked). */
export function readWallet(ctx) {
  try {
    const data = JSON.parse(fs.readFileSync(walletFile(ctx), 'utf8'));
    if (!data || !isPrivateKey(data.privateKey)) return null;
    return { ...data, address: addressOf(data.privateKey) };
  } catch {
    return null;
  }
}

/** The wallet if it's linked, so memories should be signed with it; null otherwise. */
export function signingWallet(ctx) {
  const w = readWallet(ctx);
  return w && w.account && w.agent ? w : null;
}

export function writeWallet(ctx, wallet) {
  const file = walletFile(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(wallet, null, 2) + '\n', { mode: 0o600 });
  if (ctx.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
  if (ctx.platform !== 'win32') fs.chmodSync(file, 0o600);
}

// ---------- signing tool calls ----------

const SIGNED_TOOLS = new Set(['save_memory', 'update_memory', 'delete_memory']);

export class NeedsMemoryError extends Error {}

/**
 * The tool arguments with a wallet_signature added (a copy), for save_memory, update_memory
 * and delete_memory; other tools, and calls that already carry one, are left as they are.
 * known(id) gives the memory as last shown, needed to sign an update's full new version.
 */
export function signToolArgs(wallet, name, args = {}, { known = () => null, now = Date.now() } = {}) {
  if (!wallet || !SIGNED_TOOLS.has(name) || !args || typeof args !== 'object' || args.wallet_signature) return args;
  if (name === 'save_memory') return { ...args, wallet_signature: signMemory(wallet, memoryFields(args), '', { now }) };
  const id = text(args.memory_id);
  if (name === 'delete_memory') return { ...args, wallet_signature: signDelete(wallet, id, { now }) };
  const before = known(id);
  if (!before) {
    throw new NeedsMemoryError(`Your memories are signed with your wallet, so an update signs the whole new version. Look the memory up first (find_memory or list_memories), then call update_memory again.`);
  }
  const fields = {
    ...before,
    note: text(args.new_note),
    reason: text(args.reason),
    ...(text(args.confidence) ? { confidence: text(args.confidence).toLowerCase() } : {}),
    ...(text(args.topic) ? { topic: text(args.topic) } : {}),
    ...(text(args.valid_until) ? { validUntil: canonicalValidUntil(args.valid_until) } : {}),
    ...(args.project !== undefined && args.project !== null ? { project: text(args.project).toLowerCase() || 'default' } : {}),
  };
  return { ...args, wallet_signature: signMemory(wallet, fields, id, { now }) };
}
