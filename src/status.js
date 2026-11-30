// `memoria-agent status` and `memoria-agent uninstall`.
import fs from 'node:fs';
import { makeCtx, paths } from './paths.js';
import { isDemoKey, maskKey, resolveSettings } from './config.js';
import {
  claudeCli, isOurServer, ourHookEvents, readJsonFile, removeHooks, removeServer,
  SERVER_NAME, writeJsonWithBackup,
} from './clients.js';

function defaultIo() {
  return { out: (s) => process.stdout.write(s) };
}

export function runStatus(deps = {}) {
  const ctx = deps.ctx || makeCtx();
  const say = (s = '') => (deps.io || defaultIo()).out(s + '\n');
  const p = paths(ctx);
  const s = resolveSettings(ctx);

  say('memoria-agent status');
  if (s.apiKey) {
    const where = s.keySource === 'MEMORIA_API_KEY' ? 'MEMORIA_API_KEY environment variable' : p.configFile;
    say(`  Key:     ${maskKey(s.apiKey)} (from ${where})${isDemoKey(s.apiKey) ? ' — read-only demo key, cannot save' : ''}`);
  } else {
    say('  Key:     not set. Run: npx memoria-agent init');
  }
  say(`  URL:     ${s.url}`);
  say(`  Config:  ${fs.existsSync(p.configFile) ? p.configFile : 'none yet'}`);
  say(`  Prompt recall: ${s.cfg.promptRecall ? 'on (up to 1 extra search per session)' : 'off'}`);
  say('');

  const settings = readJsonFile(p.claudeSettings);
  const events = settings.error ? [] : ourHookEvents(settings.data);
  const claudeJson = readJsonFile(p.claudeJson);
  const ccMcp = !claudeJson.error && isOurServer(claudeJson.data?.mcpServers?.[SERVER_NAME]);
  say(`  Claude Code:    hooks: ${events.length ? events.join(', ') : 'none'}; MCP server: ${ccMcp ? 'yes' : 'no'}`);
  for (const [label, file] of [['Cursor', p.cursorMcp], ['Claude Desktop', p.desktopConfig]]) {
    const f = readJsonFile(file);
    const ok = !f.error && isOurServer(f.data?.mcpServers?.[SERVER_NAME]);
    say(`  ${(label + ':').padEnd(15)} MCP server: ${ok ? 'yes' : f.exists ? 'no' : 'no (no config file)'}`);
  }
  return 0;
}

export function runUninstall(opts = {}, deps = {}) {
  const ctx = deps.ctx || makeCtx();
  const say = (s = '') => (deps.io || defaultIo()).out(s + '\n');
  const p = paths(ctx);
  const dryRun = !!opts.dryRun;
  say(dryRun ? 'memoria-agent uninstall (dry run: nothing will be written)' : 'memoria-agent uninstall');

  const edit = (file, label, change) => {
    const cur = readJsonFile(file);
    if (!cur.exists) return;
    if (cur.error) return say(`${label}: left alone: ${file} exists but ${cur.error}.`);
    const { data, removed } = change(cur.data);
    if (!removed) return say(`${label}: nothing of ours in ${file}.`);
    if (dryRun) return say(`${label}: would remove Memoria entries from ${file}.`);
    writeJsonWithBackup(file, data);
    say(`${label}: removed Memoria entries from ${file} (backup: ${file}.memoria-bak).`);
  };

  edit(p.claudeSettings, 'Claude Code hooks', removeHooks);

  const claudeJson = readJsonFile(p.claudeJson);
  const cli = claudeCli(ctx);
  if (!claudeJson.error && isOurServer(claudeJson.data?.mcpServers?.[SERVER_NAME]) && cli && !dryRun
      && cli(['mcp', 'remove', '-s', 'user', SERVER_NAME])) {
    say('Claude Code MCP: removed with `claude mcp remove -s user memoria`.');
  } else {
    edit(p.claudeJson, 'Claude Code MCP', removeServer);
  }
  edit(p.cursorMcp, 'Cursor', removeServer);
  edit(p.desktopConfig, 'Claude Desktop', removeServer);

  say('');
  say(`Your key stays in ${p.configFile} (and cached digests in ${p.memoriaDir}).`);
  say(`Delete ${p.memoriaDir} yourself if you want them gone.`);
  return 0;
}
