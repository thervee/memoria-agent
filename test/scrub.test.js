import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scrub } from '../src/scrub.js';
import { FAKE_KEY, FAKE_KEY_2 } from './helpers.js';

// All of these are fake, made-up values in the shape of real tokens.
const SAMPLES = {
  memoria: FAKE_KEY,
  memoria2: FAKE_KEY_2,
  anthropic: 'sk-ant-api03-FAKEfakeFAKEfakeFAKEfake0000',
  openai: 'sk-proj-FAKEfakeFAKEfakeFAKEfake1234',
  aws: 'AKIAFAKEFAKEFAKEFAKE',
  github: 'ghp_FAKEfakeFAKEfakeFAKEfakeFAKEfake1234',
  githubPat: 'github_pat_FAKEfake_FAKEfakeFAKEfakeFAKE',
  npm: 'npm_FAKEfakeFAKEfakeFAKEfakeFAKEfake12',
  slack: 'xoxb-1234567890-FAKEfakeFAKE',
  google: 'AIzaFAKEfakeFAKEfakeFAKEfakeFAKEfake123',
  jwt: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIn0.FAKEfakeFAKEsignature',
};

test('scrubs representative secret patterns', () => {
  for (const [name, secret] of Object.entries(SAMPLES)) {
    const out = scrub(`before ${secret} after`);
    assert.ok(!out.includes(secret), `${name} was not scrubbed: ${out}`);
    assert.match(out, /\[REDACTED\]/, name);
    assert.match(out, /^before .* after$/, name);
  }
});

test('scrubs Bearer tokens but keeps the word', () => {
  const out = scrub('Authorization: Bearer abcdefghijklmnop.qrstuv');
  assert.equal(out, 'Authorization: Bearer [REDACTED]');
});

test('scrubs PEM blocks', () => {
  const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIfakefakefake\nfakefake==\n-----END RSA PRIVATE KEY-----';
  const out = scrub(`key:\n${pem}\ndone`);
  assert.ok(!out.includes('MIIfake'));
  assert.equal(out, 'key:\n[REDACTED]\ndone');
});

test('scrubs password-style assignments and extra literal secrets', () => {
  assert.equal(scrub('password=hunter2hunter2'), 'password=[REDACTED]');
  assert.equal(scrub('my token is zzQQ-literal-99', ['zzQQ-literal-99']), 'my token is [REDACTED]');
});

test('leaves ordinary text alone', () => {
  const text = 'Fixed the login bug in src/auth.js and ran the tests.';
  assert.equal(scrub(text), text);
});
