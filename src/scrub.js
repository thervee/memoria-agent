// Pattern-based secret scrubbing. Runs on everything sent to Memoria and everything a hook
// prints. It catches common token shapes; it is not a guarantee.
import { readFileSync } from 'node:fs';

const R = '[REDACTED]';

const PATTERNS = [
  // PEM blocks (private keys, certificates, ...)
  [/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, R],
  // Memoria API keys
  [/\bmem_[A-Za-z0-9][A-Za-z0-9_-]{14,}/g, R],
  // Anthropic, then OpenAI-style sk- keys
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, R],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, R],
  // Stripe-style live/test secret keys
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}/g, R],
  // Bearer tokens (keep the word, hide the token)
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${R}`],
  // AWS access key IDs and secret keys written as assignments
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, R],
  [/(aws_secret_access_key\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi, `$1${R}`],
  // GitHub
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, R],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, R],
  // npm
  [/\bnpm_[A-Za-z0-9]{30,}/g, R],
  // Slack tokens and webhooks
  [/\bxox[abposre]-[A-Za-z0-9-]{10,}/g, R],
  [/https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, R],
  // Google API keys, OAuth access tokens and client secrets
  [/\bAIza[0-9A-Za-z_-]{35}/g, R],
  [/\bya29\.[0-9A-Za-z_-]{20,}/g, R],
  [/\bGOCSPX-[0-9A-Za-z_-]{20,}/g, R],
  // JWTs
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, R],
  // password=..., api_key: ..., secret = "..." (keep the label)
  [/\b((?:api[_-]?key|secret(?:[_-]?key)?|access[_-]?token|auth[_-]?token|password|passwd)\s*[=:]\s*["']?)[^\s"',;]{8,}/gi, `$1${R}`],
];

// ---------- wallet keys, seed phrases and other secrets ----------

const B58 = '1-9A-HJ-NP-Za-km-z'; // base58: no 0, O, I or l

// 1. EVM private keys: 0x + 64 hex, or 64 hex on their own (never 40-hex addresses).
const HEX64 = /(?<![0-9A-Za-z_])(?:0x)?[0-9a-fA-F]{64}(?![0-9A-Za-z_])/g;
// ...except transaction hashes: tx, txn, hash or transaction within the 5 words before it.
const TX_WORD = /^(?:tx|txn|txs|txns|hash|hashes|transaction|transactions)$/i;
function isTransactionHash(text, offset) {
  const words = text.slice(0, offset).split(/\s+/).filter(Boolean).slice(-5);
  // (each word split at non-letters and camelCase: "tx_hash" and "txHash" are tx + hash)
  return words.some((w) => (w.match(/[A-Z]?[a-z]+|[A-Z]+(?![a-z])/g) || [])
    .some((part) => TX_WORD.test(part)));
}
// 2. Solana private keys: base58 of 86-90 characters, or a JSON array of exactly 64 bytes.
const SOLANA_B58 = new RegExp(`(?<![${B58}])[${B58}]{86,90}(?![${B58}])`, 'g');
const BYTE = '(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
const SOLANA_BYTES = new RegExp(`\\[\\s*(?:${BYTE}\\s*,\\s*){63}${BYTE}\\s*\\]`, 'g');
// 3. Bitcoin private keys (WIF): base58 of 51 characters starting with 5, or 52 with K or L.
const WIF = new RegExp(`(?<![${B58}])(?:5[${B58}]{50}|[KL][${B58}]{51})(?![${B58}])`, 'g');
// 5. Resend API keys.
const RESEND = /\bre_[A-Za-z0-9_-]{20,}/g;
// 6. name=value or name: value where the name has key/secret/seed/mnemonic/private in it and
//    the value is 32+ random-looking characters (keep the name).
const NAMED = /\b([A-Za-z0-9_.-]*(?:key|secret|seed|mnemonic|private)[A-Za-z0-9_.-]*["']?\s*[=:]\s*["']?)([^\s"',;]{32,})/gi;
function looksRandom(value) {
  if (/^https?:\/\//i.test(value) || value.includes(R)) return false;
  const kinds = [/[a-z]/, /[A-Z]/, /[0-9]/].filter((re) => re.test(value)).length;
  return kinds >= 2 && new Set(value).size >= 12;
}

// 4. Seed phrases: 12-24 lowercase words in a row, every one in the BIP-39 English word list.
const BIP39 = new Set(readFileSync(new URL('./bip39-english.txt', import.meta.url), 'utf8')
  .split(/\r?\n/).map((w) => w.trim()).filter(Boolean));
function redactSeedPhrases(text) {
  const spans = [];
  let run = [];
  const close = () => {
    if (run.length >= 12) spans.push([run[0].index, run[run.length - 1].end]);
    run = [];
  };
  for (const m of text.matchAll(/\S+/g)) {
    // (punctuation around a word doesn't break a phrase: "abandon, ability, ... zoo.")
    const word = m[0].match(/^[^A-Za-z]*([a-z]+)[^A-Za-z]*$/);
    if (word && BIP39.has(word[1])) {
      const index = m.index + m[0].indexOf(word[1]);
      run.push({ index, end: index + word[1].length });
    } else close();
  }
  close();
  let out = text;
  for (const [start, end] of spans.reverse()) out = out.slice(0, start) + R + out.slice(end);
  return out;
}

/** Redact private keys, seed phrases and similar secrets (rules 1-6 above). */
function scrubWalletSecrets(text) {
  let out = text.replace(HEX64, (match, offset, whole) => (
    isTransactionHash(whole, offset) ? match : R));
  out = out.replace(SOLANA_BYTES, R).replace(SOLANA_B58, R).replace(WIF, R).replace(RESEND, R);
  out = out.replace(NAMED, (match, label, value) => (looksRandom(value) ? label + R : match));
  return redactSeedPhrases(out);
}

/**
 * True if the text still holds something the wallet-secret rules would redact (a private
 * key, seed phrase, Resend key or secret-looking value). Says nothing about what it is.
 */
export function stillHasSecrets(text) {
  if (text == null) return false;
  const s = String(text);
  return scrubWalletSecrets(s) !== s;
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Replace known secret patterns (and any extra literal secrets) with [REDACTED]. */
export function scrub(text, extraSecrets = []) {
  if (text == null) return '';
  let out = String(text);
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.replace(new RegExp(escapeRegExp(secret), 'g'), R);
    }
  }
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return scrubWalletSecrets(out);
}
