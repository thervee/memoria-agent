import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runInit } from '../src/init.js';
import { runStatus, runUninstall } from '../src/status.js';
import { writeConfig } from '../src/config.js';
import { paths } from '../src/paths.js';
import { FAKE_KEY, FAKE_KEY_2, collectIo, snapshot, testCtx, tmpDir } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'memoria-agent.js');

function withClients(ctx) {
  const p = paths(ctx);
  fs.mkdirSync(p.claudeDir, { recursive: true });
  fs.mkdirSync(p.cursorDir, { recursive: true });
  fs.mkdirSync(p.desktopDir, { recursive: true });
  return p;
}

const OTHER_HOOK = { type: 'command', command: 'echo other-tool' };

test('init --dry-run changes no files', async () => {
  const ctx = testCtx({ key: null, env: { MEMORIA_API_KEY: FAKE_KEY_2 } });
  const p = withClients(ctx);
  fs.writeFileSync(p.claudeSettings, JSON.stringify({ hooks: { Stop: [{ hooks: [OTHER_HOOK] }] } }));
  const before = snapshot(ctx.home);
  const { io, text } = collectIo();
  const code = await runInit({ dryRun: true, promptRecall: true }, { ctx, io });
  assert.equal(code, 0);
  assert.deepEqual(snapshot(ctx.home), before);
  assert.match(text(), /would/);
  assert.ok(!text().includes(FAKE_KEY_2));
});

test('init sets up all clients, keeps other entries, and is idempotent', async () => {
  const ctx = testCtx({ key: null, env: { MEMORIA_API_KEY: FAKE_KEY_2 } });
  const p = withClients(ctx);
  fs.writeFileSync(p.claudeSettings, JSON.stringify({
    model: 'x',
    hooks: { SessionStart: [{ matcher: 'startup', hooks: [OTHER_HOOK] }], Stop: [{ hooks: [OTHER_HOOK] }] },
  }));
  fs.writeFileSync(p.cursorMcp, JSON.stringify({ mcpServers: { other: { command: 'other' } } }));

  const { io } = collectIo();
  assert.equal(await runInit({}, { ctx, io, globalInstalled: true }), 0);
  const once = snapshot(ctx.home);
  assert.equal(await runInit({}, { ctx, io, globalInstalled: true }), 0);
  const twice = snapshot(ctx.home);
  for (const f of Object.keys(once)) if (!f.includes('.memoria')) assert.equal(twice[f], once[f], f);

  const settings = JSON.parse(fs.readFileSync(p.claudeSettings, 'utf8'));
  assert.equal(settings.model, 'x');
  assert.equal(settings.hooks.SessionStart.length, 2);
  assert.deepEqual(settings.hooks.Stop, [{ hooks: [OTHER_HOOK] }]); // no save on Stop
  assert.equal(settings.hooks.SessionEnd.length, 1);
  assert.equal(settings.hooks.SessionEnd[0].hooks[0].timeout, 20);
  assert.match(settings.hooks.SessionEnd[0].hooks[0].command, /^memoria-agent hook session-end$/);
  assert.equal(settings.hooks.UserPromptSubmit, undefined);
  assert.ok(fs.existsSync(`${p.claudeSettings}.memoria-bak`));

  const cursor = JSON.parse(fs.readFileSync(p.cursorMcp, 'utf8'));
  assert.deepEqual(cursor.mcpServers.other, { command: 'other' });
  assert.ok(cursor.mcpServers.memoria.args.includes('mcp'));
  assert.ok(JSON.parse(fs.readFileSync(p.desktopConfig, 'utf8')).mcpServers.memoria);
  assert.ok(JSON.parse(fs.readFileSync(p.claudeJson, 'utf8')).mcpServers.memoria);

  // The key is only in ~/.memoria/config.json.
  for (const [file, content] of Object.entries(twice)) {
    if (content.includes(FAKE_KEY_2)) assert.equal(file, path.join('.memoria', 'config.json'));
  }

  // --prompt-recall adds exactly one UserPromptSubmit hook.
  await runInit({ promptRecall: true }, { ctx, io, globalInstalled: true });
  await runInit({ promptRecall: true }, { ctx, io, globalInstalled: true });
  const s2 = JSON.parse(fs.readFileSync(p.claudeSettings, 'utf8'));
  assert.equal(s2.hooks.UserPromptSubmit.length, 1);
  assert.equal(s2.hooks.SessionEnd.length, 1);
});

test('init leaves unparseable files alone and refuses demo keys', async () => {
  const ctx = testCtx({ key: null, env: { MEMORIA_API_KEY: FAKE_KEY_2 } });
  const p = withClients(ctx);
  fs.writeFileSync(p.cursorMcp, '{ broken');
  const { io, text } = collectIo();
  await runInit({ cursor: true }, { ctx, io, globalInstalled: true });
  assert.equal(fs.readFileSync(p.cursorMcp, 'utf8'), '{ broken');
  assert.match(text(), /left alone/);

  const demo = testCtx({ key: null, env: { MEMORIA_API_KEY: 'mem_aeab1c37b20d_FAKEdemoFAKEdemoFAKEdemo' } });
  const out = collectIo();
  assert.equal(await runInit({}, { ctx: demo, io: out.io }), 1);
  assert.match(out.text(), /demo/);
  assert.ok(!fs.existsSync(paths(demo).configFile));
});

test('init uses a local copy under ~/.memoria when no global command exists', async () => {
  const ctx = testCtx({ key: null, env: { MEMORIA_API_KEY: FAKE_KEY_2 } });
  const p = withClients(ctx);
  const { io } = collectIo();
  await runInit({ claudeCode: true }, { ctx, io, globalInstalled: false });
  assert.ok(fs.existsSync(path.join(p.appDir, 'bin', 'memoria-agent.js')));
  const settings = JSON.parse(fs.readFileSync(p.claudeSettings, 'utf8'));
  assert.match(settings.hooks.SessionStart[0].hooks[0].command, /^node ".*memoria-agent\.js" hook session-start$/);
  assert.ok(!settings.hooks.SessionStart[0].hooks[0].command.includes('npx'));
});

test('init and status via the CLI never write the key into the project or print it', () => {
  const home = tmpDir();
  const project = tmpDir('memoria-project-');
  fs.mkdirSync(path.join(home, '.claude'));
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
    HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'),
    MEMORIA_NO_CLAUDE_CLI: '1', MEMORIA_SKIP_CHECK: '1',
  };
  const init = spawnSync(process.execPath, [BIN, 'init'], { cwd: project, env, input: `${FAKE_KEY_2}\n`, encoding: 'utf8' });
  assert.equal(init.status, 0, init.stderr);
  const status = spawnSync(process.execPath, [BIN, 'status'], { cwd: project, env, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr);
  for (const out of [init.stdout, init.stderr, status.stdout, status.stderr]) {
    assert.ok(!out.includes(FAKE_KEY_2));
  }
  assert.match(status.stdout, /mem_…fake/);
  assert.deepEqual(snapshot(project), {});
  const cfg = JSON.parse(fs.readFileSync(path.join(home, '.memoria', 'config.json'), 'utf8'));
  assert.equal(cfg.apiKey, FAKE_KEY_2);
});

test('status masks the key', () => {
  const ctx = testCtx({ key: FAKE_KEY });
  const { io, text } = collectIo();
  runStatus({ ctx, io });
  assert.ok(!text().includes(FAKE_KEY));
  assert.match(text(), /mem_…real/);
});

test('config file is written with mode 0600 on Unix', { skip: process.platform === 'win32' }, () => {
  const ctx = testCtx({ key: null });
  writeConfig(ctx, { url: 'https://www.memoriaagent.site', apiKey: FAKE_KEY });
  assert.equal(fs.statSync(paths(ctx).configFile).mode & 0o777, 0o600);
});

test('uninstall removes only Memoria entries', async () => {
  const ctx = testCtx({ key: null, env: { MEMORIA_API_KEY: FAKE_KEY_2 } });
  const p = withClients(ctx);
  const original = {
    theme: 'dark',
    hooks: {
      SessionStart: [{ matcher: 'startup', hooks: [OTHER_HOOK] }],
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'lint.sh' }] }],
    },
  };
  fs.writeFileSync(p.claudeSettings, JSON.stringify(original));
  fs.writeFileSync(p.cursorMcp, JSON.stringify({ mcpServers: { other: { command: 'other' } } }));
  const { io } = collectIo();
  await runInit({ promptRecall: true }, { ctx, io, globalInstalled: true });

  const dry = snapshot(ctx.home);
  runUninstall({ dryRun: true }, { ctx, io });
  assert.deepEqual(snapshot(ctx.home), dry);

  const out = collectIo();
  runUninstall({}, { ctx, io: out.io });
  assert.deepEqual(JSON.parse(fs.readFileSync(p.claudeSettings, 'utf8')), original);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.cursorMcp, 'utf8')), { mcpServers: { other: { command: 'other' } } });
  assert.deepEqual(JSON.parse(fs.readFileSync(p.desktopConfig, 'utf8')).mcpServers, {});
  assert.ok(fs.existsSync(p.configFile));
  assert.match(out.text(), /config\.json/);
});

test('uninstall leaves a "memoria" server it did not add', () => {
  const ctx = testCtx();
  const p = withClients(ctx);
  const theirs = { mcpServers: { memoria: { url: 'https://www.memoriaagent.site/mcp' } } };
  fs.writeFileSync(p.cursorMcp, JSON.stringify(theirs));
  runUninstall({}, { ctx, io: collectIo().io });
  assert.deepEqual(JSON.parse(fs.readFileSync(p.cursorMcp, 'utf8')), theirs);
});
