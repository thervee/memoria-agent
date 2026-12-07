// Wallet keys, seed phrases and similar secrets are redacted before anything reaches Memoria,
// and a session summary that still holds one is never saved. Every key-shaped value here is
// made up at random when the test runs: nothing real is stored in this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { scrub, stillHasSecrets } from '../src/scrub.js';
import { runHook, loadSession } from '../src/hooks.js';
import { assistant, fakeClient, testCtx, tmpDir, user, writeTranscript } from './helpers.js';

const R = '[REDACTED]';
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const WORDS = fs.readFileSync(new URL('../src/bip39-english.txt', import.meta.url), 'utf8')
  .split(/\r?\n/).filter(Boolean);

const hex = (n) => crypto.randomBytes(n / 2).toString('hex');
const pick = (alphabet, n) => Array.from(crypto.randomBytes(n), (b) => alphabet[b % alphabet.length]).join('');
const base58 = (n) => pick(B58, n);
const words = (n) => Array.from({ length: n }, () => WORDS[crypto.randomInt(WORDS.length)]);
const redacted = (text, secret) => {
  const out = scrub(text);
  return !out.includes(secret) && out.includes(R);
};

test('the BIP-39 English word list is complete', () => {
  assert.equal(WORDS.length, 2048);
  assert.equal(WORDS[0], 'abandon');
  assert.equal(WORDS.at(-1), 'zoo');
});

// ---------- 1. EVM private keys, transaction hashes and addresses ----------

test('EVM private keys are redacted, with or without 0x', () => {
  for (const key of ['0x' + hex(64), hex(64), '0x' + hex(64).toUpperCase()]) {
    assert.ok(redacted(`my wallet key is ${key} keep it safe`, key), key.slice(0, 6));
    assert.ok(stillHasSecrets(`wallet ${key}`));
  }
});

test('transaction hashes are kept when tx, txn, hash or transaction comes shortly before', () => {
  for (const text of [`tx 0x${hex(64)}`, `Sent it, txn: 0x${hex(64)}`,
    `the hash was ${hex(64)}`, `transaction confirmed: 0x${hex(64)}`,
    `txHash=0x${hex(64)}`, `tx_hash: 0x${hex(64)}`,
    `the transaction went through and is 0x${hex(64)}`]) { // (5 words before: kept)
    assert.equal(scrub(text), text);
    assert.equal(stillHasSecrets(text), false);
  }
  // Six or more words away, it no longer counts as a transaction hash.
  const far = `transaction notes one two three four five 0x${hex(64)}`;
  assert.ok(scrub(far).endsWith(R));
});

test('wallet addresses (0x + 40 hex) are never redacted', () => {
  const text = `Paid 0x${hex(40)} and 0x${hex(40).toUpperCase()} from the treasury.`;
  assert.equal(scrub(text), text);
  assert.equal(stillHasSecrets(text), false);
});

// ---------- 2. Solana private keys ----------

test('Solana keys are redacted: 86-90 base58 characters, or a JSON array of 64 bytes', () => {
  for (const n of [86, 88, 90]) {
    const key = base58(n);
    assert.ok(redacted(`solana secret ${key} here`, key), `${n} chars`);
  }
  const bytes = JSON.stringify(Array.from(crypto.randomBytes(64)));
  assert.ok(redacted(`keypair.json: ${bytes}`, bytes));
  const spaced = '[' + Array.from(crypto.randomBytes(64)).join(', ') + ']';
  assert.ok(redacted(`bytes ${spaced}`, spaced));
  for (const kept of [base58(60), base58(100),
    JSON.stringify(Array.from(crypto.randomBytes(63))),  // 63 numbers
    JSON.stringify([...Array.from(crypto.randomBytes(63)), 300])]) { // a number over 255
    assert.equal(scrub(`value ${kept}`), `value ${kept}`);
  }
});

// ---------- 3. Bitcoin WIF private keys ----------

test('Bitcoin WIF keys are redacted: 51 characters starting with 5, or 52 with K or L', () => {
  for (const key of ['5' + base58(50), 'K' + base58(51), 'L' + base58(51)]) {
    assert.ok(redacted(`btc ${key}`, key), key[0]);
  }
  for (const kept of ['5' + base58(49), 'M' + base58(51), 'K' + base58(49)]) {
    assert.equal(scrub(`value ${kept}`), `value ${kept}`);
  }
});

// ---------- 4. Seed phrases ----------

test('seed phrases of 12 to 24 BIP-39 words are redacted', () => {
  for (const n of [12, 18, 24]) {
    const phrase = words(n).join(' ');
    const out = scrub(`My recovery words: ${phrase}. Done.`);
    assert.ok(!out.includes(phrase) && out.includes(R), `${n} words`);
    assert.ok(stillHasSecrets(phrase));
  }
  const lines = words(12).join('\n');  // one word per line counts too
  assert.ok(redacted(`seed:\n${lines}`, lines));
  const commas = words(12).join(', ');  // and with commas between the words
  assert.ok(redacted(`seed: ${commas}.`, commas));
});

test('fewer than 12 words, a word not on the list, or capitals are not a seed phrase', () => {
  const eleven = words(11).join(' ');
  const offList = [...words(6), 'memoria', ...words(6)].join(' ');
  const capitals = words(12).map((w) => w[0].toUpperCase() + w.slice(1)).join(' ');
  for (const text of [eleven, offList, capitals,
    'Fixed the login bug in src/auth.js and ran the tests again before lunch today.']) {
    assert.equal(scrub(text), text);
  }
});

// ---------- 5. Resend keys ----------

test('Resend keys are redacted', () => {
  const key = 're_' + pick('ABCDEFabcdef0123456789_', 28);
  assert.ok(redacted(`RESEND_API_KEY ${key}`, key));
  assert.equal(scrub('re_short_one'), 're_short_one');
});

// ---------- 6. Values of key/secret/seed/mnemonic/private names ----------

test('random-looking values of names with key, secret, seed, mnemonic or private are redacted', () => {
  for (const name of ['PRIVATE_KEY', 'wallet_secret', 'seed', 'MNEMONIC_WORDS', 'signerPrivate', 'hmacKey']) {
    const value = pick('ABCDEFGHJKMNPQRSTabcdefghijkmnpqrst23456789', 40);
    const out = scrub(`${name}=${value}`);
    assert.equal(out, `${name}=${R}`, name);
    assert.equal(scrub(`${name}: "${value}"`), `${name}: "${R}"`, name);
  }
  // Not random-looking, or a web address: kept.
  for (const text of ['seed_source=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'keyboard_layout=english_united_kingdom_extended_layout',
    'private_url=https://example.com/a/very/long/path/that/goes/on']) {
    assert.equal(scrub(text), text);
  }
});

// ---------- the session summary is skipped if one is still there ----------

const SESSION = [
  user('Please fix the payment retry logic in src/pay.js'),
  assistant('Done: payments now retry three times with backoff, and the tests pass.'),
];

function endSession(note, sessionId = 'wallet-1') {
  const ctx = testCtx();
  const dir = path.join(tmpDir(), 'demo-app');
  fs.mkdirSync(dir);
  const fake = fakeClient({ save_memory: { memory_id: 'x' } });
  const errors = [];
  const transcript = writeTranscript(tmpDir(), SESSION);
  return runHook('session-end', JSON.stringify({ session_id: sessionId, cwd: dir, transcript_path: transcript }),
    { ctx, clientFactory: fake.factory, onError: (m) => errors.push(m), summarize: () => note })
    .then(() => ({ ctx, fake, errors }));
}

test('a summary that still holds a secret is not saved, and only the skip is logged', async () => {
  const key = '0x' + hex(64);
  const { ctx, fake, errors } = await endSession(`Session summary. Wallet ${key} was used.`);
  assert.equal(fake.calls.length, 0);  // nothing sent to Memoria
  assert.deepEqual(errors, ['Session summary not saved: it may contain a private key or other secret.']);
  assert.ok(!errors.join(' ').includes(key.slice(2, 20)));  // never the value
  const state = loadSession(ctx, 'wallet-1');
  assert.equal(state.saved, false);
  assert.equal(state.charged, 0);  // no action used
});

test('a summary with a transaction hash and a wallet address is saved with both kept', async () => {
  const tx = '0x' + hex(64);
  const address = '0x' + hex(40);
  const note = `Session summary. Paid ${address}; tx ${tx} confirmed.`;
  const { fake, errors } = await endSession(note, 'wallet-2');
  assert.deepEqual(errors, []);
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].name, 'save_memory');
  assert.ok(fake.calls[0].args.note.includes(tx) && fake.calls[0].args.note.includes(address));
});
