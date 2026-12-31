// Test helpers. Only fake keys are used; real environment secrets are never read.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeCtx } from '../src/paths.js';

export const FAKE_KEY = 'mem_test_fake_not_real';
export const FAKE_KEY_2 = 'mem_0123456789ab_fakefakefakefakefakefakefake';

export function tmpDir(prefix = 'memoria-agent-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** A context whose home, env and PATH are all isolated in a temp folder. */
export function testCtx({ key = FAKE_KEY, env = {}, now } = {}) {
  const home = tmpDir();
  const cleanEnv = {
    PATH: '',
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    MEMORIA_NO_CLAUDE_CLI: '1',
    MEMORIA_SKIP_CHECK: '1',
    ...env,
  };
  const ctx = makeCtx({ home, env: cleanEnv, now });
  if (key) {
    fs.mkdirSync(path.join(home, '.memoria'), { recursive: true });
    fs.writeFileSync(path.join(home, '.memoria', 'config.json'),
      JSON.stringify({ url: 'http://127.0.0.1:9/never', apiKey: key }));
  }
  return ctx;
}

/** A fake Memoria client that records every tool call. */
export function fakeClient(responses = {}) {
  const calls = [];
  const factory = () => ({
    async callTool(name, args) {
      calls.push({ name, args });
      const r = responses[name];
      if (r instanceof Error) throw r;
      return typeof r === 'function' ? r(args) : r ?? [];
    },
    async close() {},
  });
  return { calls, factory, charged: () => calls.filter((c) => c.name !== 'get_balance').length };
}

export const SAMPLE_MEMORIES = [
  { topic: 'project/demo-app', note: 'We use pnpm, not npm.', verification: 'verified', stale: false },
  { topic: 'project/demo-app', note: 'Deploys go through staging first.', verification: 'NOT verified' },
];

/** The same memories as start_context returns them. */
export const SAMPLE_PACK = { memories: SAMPLE_MEMORIES, count: 2, more_available: false };

export function writeTranscript(dir, entries) {
  const file = path.join(dir, 'transcript.jsonl');
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return file;
}

export const user = (text) => ({ type: 'user', message: { role: 'user', content: text } });
export const assistant = (text) => ({
  type: 'assistant',
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

/** Every file under dir, with its contents. */
export function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const f = path.join(d, name);
      if (fs.statSync(f).isDirectory()) walk(f);
      else out[path.relative(dir, f)] = fs.readFileSync(f, 'utf8');
    }
  };
  walk(dir);
  return out;
}

export function collectIo() {
  let text = '';
  return { io: { out: (s) => { text += s; } }, text: () => text };
}
