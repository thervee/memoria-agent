// `memoria-agent init`: store the key in ~/.memoria/config.json and set up each client.
import fs from 'node:fs';
import { makeCtx, paths } from './paths.js';
import {
  DEFAULT_URL, isDemoKey, looksLikeKey, maskKey, mcpEndpoint, readConfig, writeConfig,
} from './config.js';
import {
  claudeCli, installLocalCopy, isOurServer, makeLauncher, mergeHooks, mergeServer,
  readJsonFile, serverEntry, SERVER_NAME, which, writeJsonWithBackup,
} from './clients.js';
import { McpHttpClient } from './mcpclient.js';

export const SIGNUP_URL = 'https://www.memoriaagent.site/docs';

/** Which clients to set up: flags win; --all means all three; no flags means all found. */
export function chooseClients(ctx, opts) {
  const p = paths(ctx);
  const flagged = opts.claudeCode || opts.cursor || opts.claudeDesktop;
  if (opts.all) return { claudeCode: true, cursor: true, claudeDesktop: true };
  if (flagged) {
    return { claudeCode: !!opts.claudeCode, cursor: !!opts.cursor, claudeDesktop: !!opts.claudeDesktop };
  }
  return {
    claudeCode: fs.existsSync(p.claudeDir),
    cursor: fs.existsSync(p.cursorDir),
    claudeDesktop: fs.existsSync(p.desktopDir),
  };
}

function keyProblem(key) {
  if (!key) return 'No API key was given.';
  if (isDemoKey(key)) {
    return 'That is one of the public read-only demo keys from the docs. It can only search the demo '
      + `memories and cannot save anything. Sign up for your own key at ${SIGNUP_URL}`;
  }
  if (!looksLikeKey(key)) return 'That does not look like a Memoria API key (they start with mem_).';
  return null;
}

/** One file merge, planned and (unless dry-run) applied. Returns a line for the report. */
function applyJson(file, label, change, { dryRun }) {
  const current = readJsonFile(file);
  if (current.error) return `${label}: left alone: ${file} exists but ${current.error}.`;
  const result = change(current.data);
  if (result.status === 'conflict') {
    return `${label}: left alone: ${file} already has a different "${SERVER_NAME}" server. `
      + 'Remove it and run init again to use the keyless local one.';
  }
  if (result.status === 'unchanged') return `${label}: already set up (${file}).`;
  if (dryRun) return `${label}: would update ${file}${current.exists ? ' (backup: .memoria-bak)' : ''}.`;
  writeJsonWithBackup(file, result.data);
  return `${label}: updated ${file}${current.exists ? ` (backup: ${file}.memoria-bak)` : ''}.`;
}

function setupClaudeCodeMcp(ctx, launcher, { dryRun }) {
  const p = paths(ctx);
  const current = readJsonFile(p.claudeJson);
  const existing = current.data?.mcpServers?.[SERVER_NAME];
  const entry = serverEntry(launcher, true);
  if (current.error) return `Claude Code MCP: left alone: ${p.claudeJson} exists but ${current.error}.`;
  if (existing && !isOurServer(existing)) {
    return `Claude Code MCP: left alone: there is already a different "${SERVER_NAME}" server in ${p.claudeJson}.`;
  }
  if (existing && existing.command === entry.command
      && JSON.stringify(existing.args) === JSON.stringify(entry.args)) {
    return 'Claude Code MCP: already set up (user scope).';
  }
  const cli = claudeCli(ctx);
  if (cli) {
    if (dryRun) return `Claude Code MCP: would run: claude mcp add -s user ${SERVER_NAME} -- ${[entry.command, ...entry.args].join(' ')}`;
    if (existing) cli(['mcp', 'remove', '-s', 'user', SERVER_NAME]);
    if (cli(['mcp', 'add', '-s', 'user', SERVER_NAME, '--', entry.command, ...entry.args])) {
      return 'Claude Code MCP: added with `claude mcp add -s user` (user scope).';
    }
  }
  return applyJson(p.claudeJson, 'Claude Code MCP', (data) => mergeServer(data, entry), { dryRun });
}

async function promptForKey(io) {
  if (!io.stdin.isTTY) {
    // Piped input: read the first line.
    let data = '';
    for await (const chunk of io.stdin) {
      data += chunk;
      if (data.includes('\n')) break;
    }
    return data.split(/\r?\n/)[0].trim();
  }
  io.out(`Paste your Memoria API key (it will not be shown; get one at ${SIGNUP_URL}): `);
  return new Promise((resolve) => {
    let key = '';
    const stdin = io.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.off('data', onData);
          io.out('\n');
          return resolve(key.trim());
        }
        if (ch === '\u0003') {
          stdin.setRawMode(false);
          io.out('\n');
          process.exit(130);
        }
        if (ch === '\u007f' || ch === '\b') key = key.slice(0, -1);
        else key += ch;
      }
    };
    stdin.on('data', onData);
  });
}

async function checkKey(ctx, url, apiKey) {
  const client = new McpHttpClient({ endpoint: mcpEndpoint(url), apiKey, timeoutMs: 10000 });
  try {
    const bal = await client.callTool('get_balance', {}); // free
    return typeof bal?.actions === 'number'
      ? `Key works. ${bal.actions} actions left (${bal.credits} credits).`
      : 'Key works.';
  } catch (err) {
    return `Could not check the key right now (${err.message}). It is saved; the hooks will use it.`;
  } finally {
    await client.close();
  }
}

export async function runInit(opts = {}, deps = {}) {
  const ctx = deps.ctx || makeCtx();
  const io = deps.io || {
    out: (s) => process.stdout.write(s),
    stdin: process.stdin,
  };
  const say = (s = '') => io.out(s + '\n');
  const p = paths(ctx);
  const dryRun = !!opts.dryRun;

  say(dryRun ? 'memoria-agent init (dry run: nothing will be written)' : 'memoria-agent init');
  say('');

  // 1. The key.
  const cfg = readConfig(ctx);
  const envKey = (ctx.env.MEMORIA_API_KEY || '').trim();
  let key = envKey || (typeof cfg.apiKey === 'string' ? cfg.apiKey : '');
  let from = envKey ? 'MEMORIA_API_KEY' : key ? p.configFile : '';
  if (!key) {
    if (dryRun) {
      say(`Key: would ask for your API key and save it to ${p.configFile}.`);
    } else {
      key = (await (deps.promptForKey || promptForKey)(io)).trim();
      from = 'what you typed';
    }
  }
  if (key || !dryRun) {
    const problem = keyProblem(key);
    if (problem) {
      say(problem);
      return 1;
    }
    say(`Key: ${maskKey(key)} (from ${from}).`);
  }

  // 2. Where the hooks and MCP entries point.
  const onPath = deps.globalInstalled ?? Boolean(which('memoria-agent', ctx));
  const launcher = makeLauncher(ctx, onPath ? 'global' : 'local');
  if (launcher.kind === 'local') {
    if (dryRun) say(`Command: would copy memoria-agent to ${p.appDir} (no global install found).`);
    else {
      installLocalCopy(ctx);
      say(`Command: copied memoria-agent to ${p.appDir} (no global install found).`);
      say('  To use a global command instead: npm install -g memoria-agent  then run init again.');
    }
  } else {
    say('Command: using the installed memoria-agent on PATH.');
  }

  // 3. The config file (the only place the key is stored).
  const clients = chooseClients(ctx, opts);
  const chosen = Object.entries(clients).filter(([, on]) => on).map(([k]) => k);
  const newCfg = {
    ...cfg,
    url: cfg.url || DEFAULT_URL,
    apiKey: key || cfg.apiKey,
    promptRecall: !!opts.promptRecall,
    promptRecallMax: Number.isInteger(cfg.promptRecallMax) ? cfg.promptRecallMax : 1,
    clients: chosen,
  };
  if (dryRun) say(`Config: would write ${p.configFile} (mode 0600).`);
  else {
    writeConfig(ctx, newCfg);
    say(`Config: saved to ${p.configFile}${ctx.platform === 'win32' ? '' : ' (mode 0600)'}.`);
  }
  say('');

  // 4. The clients.
  if (!chosen.length) {
    say('No clients found (looked for ~/.claude, ~/.cursor and the Claude Desktop folder).');
    say('Use --claude-code, --cursor, --claude-desktop or --all to set one up anyway.');
  }
  if (clients.claudeCode) {
    say(applyJson(p.claudeSettings, 'Claude Code hooks',
      (data) => {
        const merged = mergeHooks(data, launcher, { promptRecall: !!opts.promptRecall });
        return { data: merged, status: JSON.stringify(merged) === JSON.stringify(data) ? 'unchanged' : 'updated' };
      }, { dryRun }));
    say(setupClaudeCodeMcp(ctx, launcher, { dryRun }));
  }
  if (clients.cursor) {
    say(applyJson(p.cursorMcp, 'Cursor', (data) => mergeServer(data, serverEntry(launcher)), { dryRun }));
  }
  if (clients.claudeDesktop) {
    say(applyJson(p.desktopConfig, 'Claude Desktop', (data) => mergeServer(data, serverEntry(launcher)), { dryRun }));
    say('  Fully quit and reopen Claude Desktop to load it.');
  }

  // 5. Costs.
  say('');
  if (clients.claudeCode) {
    say('Cost: each Claude Code session uses 2 actions (1 credit): one recall when it starts,');
    say('one summary saved when it ends. Resumes and compactions reuse a cached recall.');
  }
  if (opts.promptRecall) {
    say('WARNING: --prompt-recall is on. It can search once more per session when you send a');
    say('real request (short replies like "ok" are skipped): up to 1 extra action per session.');
  }
  if (!dryRun && key && ctx.env.MEMORIA_SKIP_CHECK !== '1') {
    say(await (deps.checkKey || checkKey)(ctx, ctx.env.MEMORIA_URL || newCfg.url, key));
  }
  say(dryRun ? 'Dry run finished: no files were changed.' : `Done. Run \`${launcher.kind === 'global' ? '' : 'npx '}memoria-agent status\` to check.`);
  return 0;
}
