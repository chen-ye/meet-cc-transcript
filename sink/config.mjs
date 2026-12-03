import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_CONFIG = Object.freeze({
  port: 27182,
  vaultDir: '',
  meetingsSubdir: 'Meetings',
  artifactsSubdir: 'Meetings/_artifacts',
  graceSeconds: 60,
  heartbeatTimeoutSeconds: 180,
  onSessionEndCommand: '',
  runHookOnBackfill: false,
  authToken: '',
});

/**
 * Resolve home directory cleanly.
 */
function normalizeHomeDir(homeDir) {
  return path.resolve(homeDir || os.homedir());
}

/**
 * Expand `~/...` and `$HOME/...` (or `${HOME}/...`) to an absolute path.
 * Returns `''` for empty inputs.
 */
export function expandHomePath(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (!trimmed) return '';

  const home = normalizeHomeDir(homeDir);

  if (trimmed === '~') {
    return home;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(home, trimmed.slice(2));
  }
  if (trimmed === '$HOME' || trimmed === '${HOME}') {
    return home;
  }
  if (trimmed.startsWith('$HOME/') || trimmed.startsWith('$HOME\\')) {
    return path.resolve(home, trimmed.slice('$HOME/'.length));
  }
  if (trimmed.startsWith('${HOME}/') || trimmed.startsWith('${HOME}\\')) {
    return path.resolve(home, trimmed.slice('${HOME}/'.length));
  }

  return path.resolve(trimmed);
}

/**
 * Contract paths inside `homeDir` back to `~/...` for config files and display output.
 * Returns `''` for empty inputs.
 */
export function contractHomePath(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (!trimmed) return '';

  const home = normalizeHomeDir(homeDir);
  const resolved = expandHomePath(trimmed, home);

  if (resolved === home) {
    return '~';
  }

  const homePrefix = home.endsWith(path.sep) ? home : `${home}${path.sep}`;
  if (resolved.startsWith(homePrefix)) {
    const rel = path.relative(home, resolved).split(path.sep).join('/');
    return `~/${rel}`;
  }

  return resolved;
}

/**
 * Resolve realpath for a target path that may not exist yet by resolving the
 * deepest existing ancestor and re-appending any non-existent trailing segments.
 */
function resolveRealPathOrFallback(targetPath) {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      return resolved;
    }
  }

  const missingSegments = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    missingSegments.unshift(path.basename(cursor));
    if (parent === cursor) {
      return resolved;
    }
    try {
      const realParent = fs.realpathSync(parent);
      return path.join(realParent, ...missingSegments);
    } catch (err) {
      if (err && err.code !== 'ENOENT') {
        return resolved;
      }
      cursor = parent;
    }
  }
}

function isDirectorySync(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    // Missing or inaccessible directory means .obsidian is not present here
    return false;
  }
}

/**
 * Resolve vault absolute path, walk parents to discover `.obsidian` root,
 * and derive meetings/artifacts absolute directories.
 */
export function resolveVaultPaths(
  vaultDir,
  {
    meetingsSubdir = DEFAULT_CONFIG.meetingsSubdir,
    artifactsSubdir = DEFAULT_CONFIG.artifactsSubdir,
    homeDir = os.homedir(),
  } = {},
) {
  const expanded = expandHomePath(vaultDir, homeDir);
  if (!expanded) {
    throw new Error(
      'vaultDir is not configured. Run: meet-sink config set --vault-dir "~/Documents/Obsidian"',
    );
  }

  const vaultDirAbs = resolveRealPathOrFallback(expanded);

  let obsidianRootAbs = vaultDirAbs;
  let cursor = vaultDirAbs;
  while (true) {
    if (isDirectorySync(path.join(cursor, '.obsidian'))) {
      obsidianRootAbs = cursor;
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }

  const meetingsRel = (meetingsSubdir || DEFAULT_CONFIG.meetingsSubdir).trim() || '.';
  const artifactsRel = (artifactsSubdir || DEFAULT_CONFIG.artifactsSubdir).trim() || '.';

  return {
    vaultDirAbs,
    vaultDirDisplay: contractHomePath(vaultDirAbs, homeDir),
    obsidianRootAbs,
    meetingsDirAbs: path.resolve(vaultDirAbs, meetingsRel),
    artifactsDirAbs: path.resolve(vaultDirAbs, artifactsRel),
  };
}

export function resolveConfigPath({ configPath, env = process.env, homeDir = os.homedir() } = {}) {
  const explicit = typeof configPath === 'string' && configPath.trim() ? configPath.trim() : '';
  const fromEnv =
    !explicit && env && typeof env.MEET_SINK_CONFIG === 'string' && env.MEET_SINK_CONFIG.trim()
      ? env.MEET_SINK_CONFIG.trim()
      : '';

  const chosen = explicit || fromEnv;
  if (chosen) {
    return expandHomePath(chosen, homeDir);
  }

  return path.join(normalizeHomeDir(homeDir), '.config', 'meet-sink', 'config.json');
}

function normalizePositiveInt(value, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || !Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Invalid integer configuration value: ${value}`);
  }
  return num;
}

function normalizeBoolean(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase();
    if (lower === 'true' || lower === '1' || lower === 'yes') return true;
    if (lower === 'false' || lower === '0' || lower === 'no') return false;
  }
  throw new Error(`Invalid boolean configuration value: ${value}`);
}

export function normalizeConfig(raw = {}, { homeDir = os.homedir() } = {}) {
  const merged = {
    ...DEFAULT_CONFIG,
    ...(raw && typeof raw === 'object' ? raw : {}),
  };

  const vaultRaw = typeof merged.vaultDir === 'string' ? merged.vaultDir.trim() : '';

  return {
    port: normalizePositiveInt(merged.port, DEFAULT_CONFIG.port, { min: 1, max: 65535 }),
    vaultDir: vaultRaw ? contractHomePath(vaultRaw, homeDir) : '',
    meetingsSubdir:
      typeof merged.meetingsSubdir === 'string' && merged.meetingsSubdir.trim()
        ? merged.meetingsSubdir.trim()
        : DEFAULT_CONFIG.meetingsSubdir,
    artifactsSubdir:
      typeof merged.artifactsSubdir === 'string' && merged.artifactsSubdir.trim()
        ? merged.artifactsSubdir.trim()
        : DEFAULT_CONFIG.artifactsSubdir,
    graceSeconds: normalizePositiveInt(merged.graceSeconds, DEFAULT_CONFIG.graceSeconds, { min: 0 }),
    heartbeatTimeoutSeconds: normalizePositiveInt(
      merged.heartbeatTimeoutSeconds,
      DEFAULT_CONFIG.heartbeatTimeoutSeconds,
      { min: 1 },
    ),
    onSessionEndCommand:
      typeof merged.onSessionEndCommand === 'string' ? merged.onSessionEndCommand : '',
    runHookOnBackfill: normalizeBoolean(merged.runHookOnBackfill, DEFAULT_CONFIG.runHookOnBackfill),
    authToken: typeof merged.authToken === 'string' ? merged.authToken : '',
  };
}

export async function loadConfig({ configPath, env = process.env, homeDir = os.homedir() } = {}) {
  const resolvedPath = resolveConfigPath({ configPath, env, homeDir });
  let parsed = {};
  let exists = false;

  try {
    const rawText = await fsp.readFile(resolvedPath, 'utf8');
    exists = true;
    if (rawText.trim()) {
      parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Config root must be a JSON object');
      }
    }
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      exists = false;
      parsed = {};
    } else {
      throw new Error(`Failed to load config from ${resolvedPath}: ${err.message}`, { cause: err });
    }
  }

  return {
    exists,
    configPath: resolvedPath,
    configPathDisplay: contractHomePath(resolvedPath, homeDir),
    config: normalizeConfig(parsed, { homeDir }),
  };
}

export async function saveConfig(
  updates,
  { configPath, env = process.env, homeDir = os.homedir(), replace = false } = {},
) {
  const resolvedPath = resolveConfigPath({ configPath, env, homeDir });
  let base = {};

  if (!replace) {
    const loaded = await loadConfig({ configPath: resolvedPath, env, homeDir });
    base = loaded.config;
  }

  const next = normalizeConfig({ ...base, ...updates }, { homeDir });
  const dir = path.dirname(resolvedPath);
  await fsp.mkdir(dir, { recursive: true });

  const tmpPath = `${resolvedPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = `${JSON.stringify(next, null, 2)}\n`;

  try {
    await fsp.writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
    await fsp.rename(tmpPath, resolvedPath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }

  return {
    configPath: resolvedPath,
    configPathDisplay: contractHomePath(resolvedPath, homeDir),
    config: next,
  };
}
