// Where everything lives. Every path is built from a context object, so tests can
// point the whole tool at a temporary home folder.
import os from 'node:os';
import path from 'node:path';

export function makeCtx(overrides = {}) {
  const env = overrides.env ?? process.env;
  const platform = overrides.platform ?? process.platform;
  const home = overrides.home ?? os.homedir();
  return { env, platform, home, now: overrides.now ?? (() => Date.now()) };
}

export function paths(ctx) {
  const { home, env, platform } = ctx;
  const memoriaDir = path.join(home, '.memoria');
  let desktopDir;
  if (platform === 'darwin') {
    desktopDir = path.join(home, 'Library', 'Application Support', 'Claude');
  } else if (platform === 'win32') {
    desktopDir = path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude');
  } else {
    desktopDir = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Claude');
  }
  return {
    memoriaDir,
    configFile: path.join(memoriaDir, 'config.json'),
    cacheDir: path.join(memoriaDir, 'cache'),
    stateDir: path.join(memoriaDir, 'state'),
    appDir: path.join(memoriaDir, 'app'),
    claudeDir: path.join(home, '.claude'),
    claudeSettings: path.join(home, '.claude', 'settings.json'),
    claudeJson: path.join(home, '.claude.json'),
    cursorDir: path.join(home, '.cursor'),
    cursorMcp: path.join(home, '.cursor', 'mcp.json'),
    desktopDir,
    desktopConfig: path.join(desktopDir, 'claude_desktop_config.json'),
  };
}
