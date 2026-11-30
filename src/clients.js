// Reading and merging the client config files (Claude Code, Cursor, Claude Desktop).
// Only entries this tool added are ever changed or removed.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paths } from './paths.js';

export const SERVER_NAME = 'memoria';
export const HOOK_RE = /memoria-agent(?:\.js)?["']?\s+hook\s+(session-start|session-end|user-prompt)\b/;
const MCP_RE = /memoria-agent(?:\.js)?["']?(?:\s+|,)mcp\b/;

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- JSON files ----------

/** { exists, data, error }: error is set when the file exists but isn't a JSON object. */
export function readJsonFile(file) {
  if (!fs.existsSync(file)) return { exists: false, data: {} };
  try {
    const text = fs.readFileSync(file, 'utf8');
    const data = text.trim() ? JSON.parse(text) : {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return { exists: true, error: 'it is not a JSON object' };
    }
    return { exists: true, data };
  } catch (err) {
    return { exists: true, error: `it could not be parsed (${err.message.split('\n')[0]})` };
  }
}

/** Back the file up (file.memoria-bak) if it exists, then write the new JSON. */
export function writeJsonWithBackup(file, data) {
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.memoria-bak`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + '\n');
}

// ---------- how to start memoria-agent ----------

export function which(cmd, ctx) {
  const dirs = (ctx.env.PATH || ctx.env.Path || '').split(path.delimiter).filter(Boolean);
  const exts = ctx.platform === 'win32'
    ? (ctx.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').map((e) => e.toLowerCase())
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(file).isFile()) return file;
      } catch {
        /* not here */
      }
    }
  }
  return null;
}

/**
 * The launcher every client config points at: the global `memoria-agent` command if it is
 * on PATH, otherwise a local copy of this package in ~/.memoria/app run with node.
 */
export function makeLauncher(ctx, kind) {
  if (kind === 'global') {
    return {
      kind,
      hook: (sub) => `memoria-agent hook ${sub}`,
      mcp: ctx.platform === 'win32'
        ? { command: 'cmd', args: ['/c', 'memoria-agent', 'mcp'] }
        : { command: 'memoria-agent', args: ['mcp'] },
    };
  }
  const bin = path.join(paths(ctx).appDir, 'bin', 'memoria-agent.js');
  const shown = ctx.platform === 'win32' ? bin.replace(/\\/g, '/') : bin;
  return {
    kind: 'local',
    bin,
    hook: (sub) => `node "${shown}" hook ${sub}`,
    mcp: { command: 'node', args: [shown, 'mcp'] },
  };
}

/** Copy this package (it has no dependencies) to ~/.memoria/app. */
export function installLocalCopy(ctx) {
  const dest = paths(ctx).appDir;
  if (path.resolve(dest) === PACKAGE_ROOT) return;
  fs.mkdirSync(dest, { recursive: true });
  for (const part of ['bin', 'src', 'package.json']) {
    fs.cpSync(path.join(PACKAGE_ROOT, part), path.join(dest, part), { recursive: true, force: true });
  }
}

// ---------- MCP server entries ----------

export function isOurServer(entry) {
  if (!entry || typeof entry !== 'object' || entry.url) return false;
  const cmd = [entry.command || '', ...(Array.isArray(entry.args) ? entry.args : [])].join(' ');
  return MCP_RE.test(cmd);
}

export function serverEntry(launcher, withType = false) {
  return withType
    ? { type: 'stdio', command: launcher.mcp.command, args: [...launcher.mcp.args], env: {} }
    : { command: launcher.mcp.command, args: [...launcher.mcp.args] };
}

/**
 * Add or refresh our server in data.mcpServers. Returns { data, status } where status is
 * 'added' | 'updated' | 'unchanged' | 'conflict' (someone else's "memoria" entry is there).
 */
export function mergeServer(data, entry) {
  const servers = data.mcpServers && typeof data.mcpServers === 'object' ? data.mcpServers : {};
  const existing = servers[SERVER_NAME];
  if (existing && !isOurServer(existing)) return { data, status: 'conflict' };
  if (existing && JSON.stringify(existing) === JSON.stringify(entry)) return { data, status: 'unchanged' };
  return {
    data: { ...data, mcpServers: { ...servers, [SERVER_NAME]: entry } },
    status: existing ? 'updated' : 'added',
  };
}

export function removeServer(data) {
  const servers = data.mcpServers;
  if (!servers || !isOurServer(servers[SERVER_NAME])) return { data, removed: false };
  const rest = { ...servers };
  delete rest[SERVER_NAME];
  return { data: { ...data, mcpServers: rest }, removed: true };
}

// ---------- Claude Code hooks ----------

function isOurHook(h) {
  return Boolean(h && typeof h.command === 'string' && HOOK_RE.test(h.command));
}

/** Remove every hook this tool added, leaving all other hooks and groups alone. */
export function removeHooks(settings) {
  if (!settings.hooks || typeof settings.hooks !== 'object') return { data: settings, removed: 0 };
  let removed = 0;
  const hooks = {};
  for (const [event, groups] of Object.entries(settings.hooks)) {
    if (!Array.isArray(groups)) {
      hooks[event] = groups;
      continue;
    }
    const kept = [];
    for (const group of groups) {
      if (!group || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const left = group.hooks.filter((h) => !isOurHook(h));
      removed += group.hooks.length - left.length;
      if (left.length === group.hooks.length) kept.push(group);
      else if (left.length) kept.push({ ...group, hooks: left });
    }
    if (kept.length || groups.length === 0) hooks[event] = kept;
  }
  const data = { ...settings, hooks };
  if (Object.keys(hooks).length === 0) delete data.hooks;
  return { data, removed };
}

/** Our hooks, merged into settings (any older copies of ours are replaced, never duplicated). */
export function mergeHooks(settings, launcher, { promptRecall }) {
  const { data } = removeHooks(settings);
  const hooks = { ...(data.hooks || {}) };
  const add = (event, group) => {
    hooks[event] = [...(Array.isArray(hooks[event]) ? hooks[event] : []), group];
  };
  add('SessionStart', {
    matcher: 'startup|resume|clear|compact|fork',
    hooks: [{ type: 'command', command: launcher.hook('session-start'), timeout: 15 }],
  });
  add('SessionEnd', {
    hooks: [{ type: 'command', command: launcher.hook('session-end'), timeout: 20 }],
  });
  if (promptRecall) {
    add('UserPromptSubmit', {
      hooks: [{ type: 'command', command: launcher.hook('user-prompt'), timeout: 10 }],
    });
  }
  return { ...data, hooks };
}

export function ourHookEvents(settings) {
  const events = [];
  for (const [event, groups] of Object.entries(settings.hooks || {})) {
    if (Array.isArray(groups) && groups.some((g) => Array.isArray(g?.hooks) && g.hooks.some(isOurHook))) {
      events.push(event);
    }
  }
  return events;
}

// ---------- the `claude` CLI ----------

export function claudeCli(ctx) {
  if (ctx.env.MEMORIA_NO_CLAUDE_CLI === '1') return null;
  const found = which('claude', ctx);
  if (!found) return null;
  return (args) => {
    const quoted = args.map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
    const res = ctx.platform === 'win32'
      ? spawnSync(`claude ${quoted.join(' ')}`, { shell: true, encoding: 'utf8', env: ctx.env, timeout: 30000 })
      : spawnSync(found, args, { encoding: 'utf8', env: ctx.env, timeout: 30000 });
    return res.status === 0;
  };
}
