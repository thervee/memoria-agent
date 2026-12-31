import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ALREADY_STARTED, runHook, CACHE_TTL_MS, loadSession, resolveProject, slugifyProject } from '../src/hooks.js';
import {
  FAKE_KEY, SAMPLE_MEMORIES, SAMPLE_PACK, assistant, fakeClient, testCtx, tmpDir, user, writeTranscript,
} from './helpers.js';

function project() {
  const dir = path.join(tmpDir(), 'demo-app');
  fs.mkdirSync(dir);
  return dir;
}

const LONG_SESSION = [
  user('Please add a retry with backoff to the upload function in src/upload.js'),
  assistant('I added a retry loop with exponential backoff (3 tries, 500ms base) to upload() and a test that simulates two failures before success.'),
  user(`Also make sure the token ${FAKE_KEY} never shows up in the logs please`),
  assistant('Done: the logger now redacts API keys before writing. All 42 tests pass and the upload test covers the retry path.'),
];

test('SessionStart prints the hookSpecificOutput JSON shape', async () => {
  const ctx = testCtx();
  const fake = fakeClient({ start_context: SAMPLE_PACK, get_balance: { billing: 'on', actions: 18, credits: 9 } });
  const cwd = project();
  const out = await runHook('session-start', JSON.stringify({ session_id: 's1', cwd, source: 'startup' }),
    { ctx, clientFactory: fake.factory });
  const json = JSON.parse(out);
  assert.equal(json.hookSpecificOutput.hookEventName, 'SessionStart');
  const text = json.hookSpecificOutput.additionalContext;
  assert.match(text, /pnpm/);
  assert.match(text, /\(verified\)/);
  assert.match(text, /NOT verified/);
  assert.match(text, /18 actions left/);
  assert.ok(text.length <= 4000);
  assert.equal(fake.charged(), 1);
  assert.deepEqual(fake.calls[0], { name: 'start_context', args: { project: 'demo-app' } });
  assert.ok(text.split('\n')[0].includes(ALREADY_STARTED)); // so the agent doesn't pay for it twice
  assert.match(ALREADY_STARTED, /start_context was already called/);
  assert.match(ALREADY_STARTED, /find_memory later, only when you need something specific/);
});

test('SessionStart with no memories yet still says start_context was called', async () => {
  const ctx = testCtx();
  const cwd = project();
  const fake = fakeClient({ start_context: { memories: [], count: 0, more_available: false } });
  const run = (source) => runHook('session-start', JSON.stringify({ session_id: 'n', cwd, source }), { ctx, clientFactory: fake.factory });
  const out = await run('startup');
  assert.equal(JSON.parse(out).hookSpecificOutput.additionalContext,
    `Memoria: no memories for the project "demo-app" yet. ${ALREADY_STARTED}`);
  assert.equal(await run('compact'), out);
  assert.equal(fake.calls.length, 1);
});

test('an active policy is marked in the digest', async () => {
  const ctx = testCtx();
  const policy = { topic: 'policy/spending', note: 'Trade at most 100 USDG a day.', verification: 'verified', included_because: ['active_policy'] };
  const fake = fakeClient({ start_context: { memories: [policy, ...SAMPLE_MEMORIES] } });
  const out = await runHook('session-start', JSON.stringify({ session_id: 'p', cwd: project() }), { ctx, clientFactory: fake.factory });
  const lines = JSON.parse(out).hookSpecificOutput.additionalContext.split('\n');
  assert.equal(lines[2], '- [policy/spending] Trade at most 100 USDG a day. (verified, active policy)');
});

test('SessionStart without a project asks start_context for every project', async () => {
  const ctx = testCtx();
  const fake = fakeClient({ start_context: SAMPLE_PACK });
  const out = await runHook('session-start', JSON.stringify({ session_id: 's1', cwd: ctx.home }), { ctx, clientFactory: fake.factory });
  assert.deepEqual(fake.calls.filter((c) => c.name !== 'get_balance'), [{ name: 'start_context', args: {} }]);
  assert.match(JSON.parse(out).hookSpecificOutput.additionalContext, /most important memories from every project/);
});

test('a cached digest is re-used on compact and recent resume/clear without calling the API', async () => {
  let now = 1_000_000;
  const ctx = testCtx({ now: () => now });
  const cwd = project();
  const first = fakeClient({ start_context: SAMPLE_PACK });
  const out1 = await runHook('session-start', JSON.stringify({ session_id: 'a', cwd, source: 'startup' }),
    { ctx, clientFactory: first.factory });
  assert.equal(first.charged(), 1);

  for (const [sid, source] of [['a', 'compact'], ['b', 'resume'], ['c', 'clear']]) {
    const again = fakeClient({ start_context: SAMPLE_PACK });
    const out = await runHook('session-start', JSON.stringify({ session_id: sid, cwd, source }),
      { ctx, clientFactory: again.factory });
    assert.equal(again.calls.length, 0, `${source} must not call the API`);
    assert.equal(out, out1);
  }

  // The cache file holds no key.
  for (const f of fs.readdirSync(path.join(ctx.home, '.memoria', 'cache'))) {
    assert.ok(!fs.readFileSync(path.join(ctx.home, '.memoria', 'cache', f), 'utf8').includes(FAKE_KEY));
  }

  // An old cache is refreshed on resume.
  now += CACHE_TTL_MS + 1;
  const late = fakeClient({ start_context: SAMPLE_PACK });
  await runHook('session-start', JSON.stringify({ session_id: 'd', cwd, source: 'resume' }), { ctx, clientFactory: late.factory });
  assert.equal(late.charged(), 1);
});

test('no key, or a demo key, means no API call', async () => {
  for (const key of [null, 'mem_7bc3decac803_FAKEdemoFAKEdemoFAKEdemo']) {
    const ctx = testCtx({ key });
    const fake = fakeClient({ start_context: SAMPLE_PACK });
    const out = await runHook('session-start', JSON.stringify({ session_id: 's', cwd: project() }), { ctx, clientFactory: fake.factory });
    assert.equal(out, '');
    assert.equal(fake.calls.length, 0);
  }
});

test('SessionEnd skips empty and trivial transcripts', async () => {
  const ctx = testCtx();
  const dir = tmpDir();
  const fake = fakeClient();
  for (const entries of [[], [user('ok'), assistant('Sure.')], [user('thanks'), user('continue')]]) {
    const transcript = writeTranscript(dir, entries);
    await runHook('session-end', JSON.stringify({ session_id: 'e', transcript_path: transcript, cwd: project() }),
      { ctx, clientFactory: fake.factory });
  }
  await runHook('session-end', JSON.stringify({ session_id: 'e', transcript_path: path.join(dir, 'missing.jsonl') }),
    { ctx, clientFactory: fake.factory });
  assert.equal(fake.calls.length, 0);
});

test('SessionEnd saves a scrubbed summary once per session_id', async () => {
  const ctx = testCtx();
  const cwd = project();
  const transcript = writeTranscript(tmpDir(), LONG_SESSION);
  const fake = fakeClient({ save_memory: { memory_id: 'x' } });
  const input = JSON.stringify({ session_id: 'sess-1', transcript_path: transcript, cwd, reason: 'exit' });
  await runHook('session-end', input, { ctx, clientFactory: fake.factory });
  await runHook('session-end', input, { ctx, clientFactory: fake.factory });
  assert.equal(fake.calls.length, 1);
  const { args } = fake.calls[0];
  assert.equal(fake.calls[0].name, 'save_memory');
  assert.equal(args.topic, 'project/demo-app');
  assert.equal(args.project, 'demo-app');
  assert.equal(args.visibility, 'private');
  assert.equal(args.reason, 'Automatic summary of a Claude Code session.');
  assert.equal(args.source, 'claude-code session sess-1');
  assert.ok(args.note.length <= 1000);
  assert.ok(!args.note.includes(FAKE_KEY));
  assert.match(args.note, /retry/);
});

test('a failed save can be retried later', async () => {
  const ctx = testCtx();
  const transcript = writeTranscript(tmpDir(), LONG_SESSION);
  const input = JSON.stringify({ session_id: 'sess-f', transcript_path: transcript, cwd: project() });
  await runHook('session-end', input, { ctx, clientFactory: fakeClient({ save_memory: new Error('offline') }).factory });
  assert.equal(loadSession(ctx, 'sess-f').saved, false);
  const ok = fakeClient();
  await runHook('session-end', input, { ctx, clientFactory: ok.factory });
  assert.equal(ok.calls.length, 1);
});

test('credit caps: default 2 charged calls per session, prompt recall at most 1 extra', async () => {
  const ctx = testCtx();
  const cwd = project();
  const transcript = writeTranscript(tmpDir(), LONG_SESSION);
  const fake = fakeClient({ start_context: SAMPLE_PACK, find_memory: SAMPLE_MEMORIES, get_balance: { billing: 'on', actions: 10, credits: 5 } });
  const deps = { ctx, clientFactory: fake.factory };
  const start = (source) => runHook('session-start', JSON.stringify({ session_id: 'cap', cwd, source }), deps);
  const prompt = (text) => runHook('user-prompt', JSON.stringify({ session_id: 'cap', cwd, prompt: text }), deps);
  const end = () => runHook('session-end', JSON.stringify({ session_id: 'cap', cwd, transcript_path: transcript }), deps);

  // Default session: start (several times), end (several times).
  await start('startup');
  await start('startup');
  await start('compact');
  await end();
  await end();
  assert.equal(fake.charged(), 2);

  // With prompt recall: short prompts skipped, then only one extra find.
  for (const p of ['ok', 'thanks', 'continue', '', '/clear']) assert.equal(await prompt(p), '');
  assert.equal(fake.charged(), 2);
  const out = await prompt('How did we set up the deployment pipeline for this app?');
  assert.equal(JSON.parse(out).hookSpecificOutput.hookEventName, 'UserPromptSubmit');
  await prompt('And what about the database migrations we discussed earlier?');
  await prompt('Show me the notes about the staging environment please');
  assert.equal(fake.charged(), 3);
  assert.equal(loadSession(ctx, 'cap').charged, 3);
});

test('hooks never throw and print nothing on errors', async () => {
  const ctx = testCtx();
  const broken = fakeClient({ start_context: new Error(`boom ${FAKE_KEY}`) });
  const errors = [];
  const deps = { ctx, clientFactory: broken.factory, onError: (m) => errors.push(m) };
  assert.equal(await runHook('session-start', '{not json', deps), '');
  assert.equal(await runHook('session-start', JSON.stringify({ session_id: 'x', cwd: project() }), deps), '');
  assert.equal(await runHook('nope', '{}', deps), '');
  assert.ok(errors.length >= 2);
  for (const e of errors) assert.ok(!e.includes(FAKE_KEY), e);
});

// ---------- Memoria projects ----------

test('MEMORIA_PROJECT overrides the folder for start, find and save (topic stays project/<folder>)', async () => {
  const ctx = testCtx({ env: { MEMORIA_PROJECT: 'Shared Work' } });
  const cwd = project();
  const fake = fakeClient({ start_context: SAMPLE_PACK, find_memory: SAMPLE_MEMORIES, save_memory: { memory_id: 'x' } });
  const deps = { ctx, clientFactory: fake.factory };
  await runHook('session-start', JSON.stringify({ session_id: 'o', cwd, source: 'startup' }), deps);
  await runHook('user-prompt', JSON.stringify({ session_id: 'o', cwd,
    prompt: 'How did we set up the deployment pipeline for this app?' }), deps);
  const transcript = writeTranscript(tmpDir(), LONG_SESSION);
  await runHook('session-end', JSON.stringify({ session_id: 'o', cwd, transcript_path: transcript }), deps);
  const charged = fake.calls.filter((c) => c.name !== 'get_balance');
  assert.deepEqual(charged.map((c) => [c.name, c.args.project]),
    [['start_context', 'shared-work'], ['find_memory', 'shared-work'], ['save_memory', 'shared-work']]);
  assert.equal(charged[2].args.topic, 'project/demo-app');
  assert.equal(fake.charged(), 3); // the same budget as before: no extra calls
});

test('a "project" in ~/.memoria/config.json is used when MEMORIA_PROJECT is not set', async () => {
  const ctx = testCtx();
  const file = path.join(ctx.home, '.memoria', 'config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), project: 'client-x' }));
  assert.equal(resolveProject(ctx, project()), 'client-x');
  const env = testCtx({ env: { MEMORIA_PROJECT: 'env-wins' } });
  fs.writeFileSync(path.join(env.home, '.memoria', 'config.json'),
    JSON.stringify({ apiKey: FAKE_KEY, project: 'client-x' }));
  assert.equal(resolveProject(env, project()), 'env-wins');
});

test('the git repo name is used when the folder is inside a repo', () => {
  const ctx = testCtx();
  const sub = path.join(project(), 'src');
  fs.mkdirSync(sub);
  assert.equal(resolveProject(ctx, sub, { gitToplevel: () => path.join(tmpDir(), 'My Repo!') }), 'my-repo');
  assert.equal(resolveProject(ctx, sub, { gitToplevel: () => '' }), 'src'); // no repo: the folder
});

test('slugify: "My Repo!" becomes "my-repo"; too short or empty means no project', async () => {
  assert.equal(slugifyProject('My Repo!'), 'my-repo');
  assert.equal(slugifyProject('  --Hello__World--  '), 'hello-world');
  assert.equal(slugifyProject('x'.repeat(39) + '-yz'), 'x'.repeat(39));
  for (const none of ['', 'a', '!!', '-', null]) assert.equal(slugifyProject(none), '');

  const ctx = testCtx();
  const dir = path.join(tmpDir(), 'My Repo!');
  fs.mkdirSync(dir);
  const fake = fakeClient({ start_context: SAMPLE_PACK });
  await runHook('session-start', JSON.stringify({ session_id: 's', cwd: dir }), { ctx, clientFactory: fake.factory });
  assert.equal(fake.calls[0].args.project, 'my-repo');
});

test('no project at home: start_context for every project, and the save sends no project', async () => {
  const ctx = testCtx();
  assert.equal(resolveProject(ctx, ctx.home), '');
  const fake = fakeClient({ start_context: SAMPLE_PACK, save_memory: { memory_id: 'x' } });
  const deps = { ctx, clientFactory: fake.factory };
  await runHook('session-start', JSON.stringify({ session_id: 'h', cwd: ctx.home }), deps);
  const transcript = writeTranscript(tmpDir(), LONG_SESSION);
  await runHook('session-end', JSON.stringify({ session_id: 'h', cwd: ctx.home, transcript_path: transcript }), deps);
  const [start, save] = fake.calls.filter((c) => c.name !== 'get_balance');
  assert.equal(start.name, 'start_context');
  assert.ok(!('project' in start.args));
  assert.equal(save.name, 'save_memory');
  assert.equal(save.args.topic, 'project/home');
  assert.ok(!('project' in save.args));
});
