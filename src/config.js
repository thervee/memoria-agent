// The user config in ~/.memoria/config.json. This is the ONLY place the API key is stored.
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';

export const DEFAULT_URL = 'https://www.memoriaagent.site';

// Key IDs of the public, read-only demo keys on memoriaagent.site/docs. These are
// key IDs (the public part of a key), not secrets. Demo keys may only use find_memory,
// so automatic saving can never work with them.
const DEMO_KEY_IDS = new Set(['7bc3decac803', 'aeab1c37b20d']);

export function isDemoKey(key) {
  const m = /^mem_([0-9a-f]{12})_/.exec(key || '');
  return Boolean(m && DEMO_KEY_IDS.has(m[1]));
}

export function looksLikeKey(key) {
  return typeof key === 'string' && /^mem_[A-Za-z0-9][A-Za-z0-9_-]{15,200}$/.test(key);
}

export function maskKey(key) {
  if (!key) return '(not set)';
  return `mem_…${String(key).slice(-4)}`;
}

export function readConfig(ctx) {
  const file = paths(ctx).configFile;
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

export function writeConfig(ctx, cfg) {
  const { memoriaDir, configFile } = paths(ctx);
  fs.mkdirSync(memoriaDir, { recursive: true, mode: 0o700 });
  const tmp = path.join(memoriaDir, `.config.${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  if (ctx.platform !== 'win32') fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, configFile);
  if (ctx.platform !== 'win32') fs.chmodSync(configFile, 0o600);
}

// The settings actually in force: MEMORIA_API_KEY / MEMORIA_URL win over the config file.
export function resolveSettings(ctx) {
  const cfg = readConfig(ctx);
  const envKey = (ctx.env.MEMORIA_API_KEY || '').trim();
  const apiKey = envKey || (typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '');
  const url = (ctx.env.MEMORIA_URL || '').trim() || cfg.url || DEFAULT_URL;
  return {
    cfg,
    apiKey,
    keySource: envKey ? 'MEMORIA_API_KEY' : apiKey ? 'config' : null,
    url,
    // A key that can actually save: present, well formed and not a read-only demo key.
    usable: looksLikeKey(apiKey) && !isDemoKey(apiKey),
  };
}

export const INSECURE_URL_MESSAGE = 'Memoria URL must use https:// so your API key stays private.';
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

/**
 * Refuse a Memoria URL that would send the API key unencrypted: it must use https://,
 * except on this computer (localhost or 127.0.0.1), where http:// is allowed.
 * Returns the URL unchanged when it's fine; throws INSECURE_URL_MESSAGE otherwise.
 */
export function assertSecureUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url));
  } catch {
    throw new Error(INSECURE_URL_MESSAGE);
  }
  const ok = parsed.protocol === 'https:'
    || (parsed.protocol === 'http:' && LOCAL_HOSTS.has(parsed.hostname));
  if (!ok) throw new Error(INSECURE_URL_MESSAGE);
  return url;
}

export function mcpEndpoint(url) {
  const u = String(url || DEFAULT_URL).replace(/\/+$/, '');
  assertSecureUrl(u);
  return /\/mcp$/.test(u) ? u : `${u}/mcp`;
}
