// Command-line entry point.
import { runHook } from './hooks.js';
import { runInit } from './init.js';
import { runProxy } from './proxy.js';
import { runStatus, runUninstall } from './status.js';
import { runReceipt } from './receipt.js';
import { runWallet } from './walletcli.js';
import { VERSION } from './mcpclient.js';
import { scrub } from './scrub.js';

const HELP = `memoria-agent ${VERSION}: Memoria long-term memory for Claude Code, Cursor and Claude Desktop

Usage:
  memoria-agent init [--dry-run] [--claude-code] [--cursor] [--claude-desktop] [--prompt-recall] [--all]
  memoria-agent status
  memoria-agent uninstall [--dry-run]
  memoria-agent wallet [new | import | link]   (sign your memories with your own wallet)
  memoria-agent receipt verify <file> [--rpc URL] [--no-chain]   (check a memory's receipt without Memoria)
  memoria-agent mcp                       (local stdio MCP server, used by the clients)
  memoria-agent hook session-start | session-end | user-prompt   (used by Claude Code)

Docs: https://www.memoriaagent.site/docs
`;

const FLAGS = {
  '--dry-run': 'dryRun',
  '--claude-code': 'claudeCode',
  '--cursor': 'cursor',
  '--claude-desktop': 'claudeDesktop',
  '--prompt-recall': 'promptRecall',
  '--all': 'all',
};

function parseFlags(args, allowed) {
  const opts = {};
  for (const a of args) {
    if (!allowed.includes(a)) throw new Error(`Unknown option: ${a}`);
    opts[FLAGS[a]] = true;
  }
  return opts;
}

function readStdin(timeoutMs) {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve('');
    let data = '';
    const done = () => resolve(data);
    const timer = setTimeout(done, timeoutMs);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => { data += c; });
    process.stdin.on('end', () => { clearTimeout(timer); done(); });
    process.stdin.on('error', () => { clearTimeout(timer); done(); });
  });
}

async function hookMain(name) {
  const debug = process.env.MEMORIA_DEBUG === '1';
  const report = (msg) => { if (debug) process.stderr.write(`memoria-agent: ${msg}\n`); };
  const quit = () => process.exit(0); // a hook always exits 0: it must never block Claude Code
  process.on('uncaughtException', () => { report('unexpected error'); quit(); });
  process.on('unhandledRejection', () => { report('unexpected error'); quit(); });
  let out = '';
  try {
    const raw = await readStdin(5000);
    out = await runHook(name, raw, { onError: report });
  } catch {
    report('unexpected error');
  }
  if (out) process.stdout.write(out + '\n', quit);
  else quit();
}

export async function main(argv) {
  const [cmd, ...rest] = argv;
  if (cmd === 'hook') return hookMain(rest[0]);
  try {
    let code = 0;
    switch (cmd) {
      case 'init':
        code = await runInit(parseFlags(rest, Object.keys(FLAGS)));
        break;
      case 'status':
        code = runStatus();
        break;
      case 'uninstall':
        code = runUninstall(parseFlags(rest, ['--dry-run']));
        break;
      case 'wallet':
        code = await runWallet(rest);
        break;
      case 'receipt':
        code = await runReceipt(rest);
        break;
      case 'mcp':
        await runProxy({
          log: (m) => { if (process.env.MEMORIA_DEBUG === '1') process.stderr.write(`memoria-agent: ${m}\n`); },
        });
        break;
      case '--version':
      case '-v':
        process.stdout.write(VERSION + '\n');
        break;
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        process.stdout.write(HELP);
        break;
      default:
        process.stderr.write(`Unknown command: ${cmd}\n\n${HELP}`);
        code = 1;
    }
    process.exitCode = code;
  } catch (err) {
    process.stderr.write(`memoria-agent: ${scrub(err.message, [process.env.MEMORIA_API_KEY || ''])}\n`);
    process.exitCode = 1;
  }
}
