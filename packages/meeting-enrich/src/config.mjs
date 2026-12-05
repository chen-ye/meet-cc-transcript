import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:1234/v1';
export const DEFAULT_LOCAL_MODEL = 'local:default';

export const DEFAULT_ENRICH_CONFIG = Object.freeze({
  sinkUrl: 'http://127.0.0.1:27182',
  sinkConfigPath: '~/.config/meet-sink/config.json',
  vaultDir: '',
  meetingsSubdir: 'Meetings',
  artifactsSubdir: 'Meetings/_artifacts',
  cacheDir: '~/.cache/meeting-enrich',
  providers: {
    local: {
      baseURL: DEFAULT_LOCAL_BASE_URL,
      apiKey: '',
      defaultModel: 'default',
      supportsStructuredOutputs: true,
    },
    google: {
      apiKey: '$GOOGLE_GENERATIVE_AI_API_KEY',
      baseURL: '',
    },
    anthropic: {
      apiKey: '$ANTHROPIC_API_KEY',
      baseURL: '',
    },
    openai: {
      apiKey: '$OPENAI_API_KEY',
      baseURL: '',
    },
    apple: {
      enabled: true,
    },
    custom: {},
  },
  minutes: {
    model: DEFAULT_LOCAL_MODEL,
    chatter: 'aside',
    temperature: 0.1,
  },
  summarize: {
    model: DEFAULT_LOCAL_MODEL,
    preset: 'auto',
    temperature: 0.2,
  },
  link: {
    acpCommand: '',
    timeoutMs: 120000,
    maxVerified: 10,
    maxPossibleRelated: 3,
    allowedReadRoots: [],
  },
  glossary: {
    sources: [],
    confusionPairsPath: '',
    implicit: {
      enabled: false,
      vault: true,
      workspaceRoots: [],
      calendarWindowDays: 14,
      maxMatchedNotes: 5,
      confluence: {
        enabled: false,
        urlEnv: 'CONFLUENCE_URL',
        usernameEnv: 'CONFLUENCE_USERNAME',
        tokenEnv: 'CONFLUENCE_API_TOKEN',
        timeoutMs: 4000,
      },
    },
  },
  calendar: {
    gwsCommand: 'gws',
    calendarId: '',
  },
});

function normalizeHomeDir(homeDir) {
  return path.resolve(homeDir || os.homedir());
}

export function expandHomePath(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (!trimmed) return '';

  const home = normalizeHomeDir(homeDir);
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(home, trimmed.slice(2));
  }
  if (trimmed === '$HOME' || trimmed === '${HOME}') return home;
  if (trimmed.startsWith('$HOME/') || trimmed.startsWith('$HOME\\')) {
    return path.resolve(home, trimmed.slice('$HOME/'.length));
  }
  if (trimmed.startsWith('${HOME}/') || trimmed.startsWith('${HOME}\\')) {
    return path.resolve(home, trimmed.slice('${HOME}/'.length));
  }
  return path.resolve(trimmed);
}

/**
 * Resolve `$ENV_VAR` or `${ENV_VAR}` token references against `env`.
 * Literal strings without `$VAR` syntax pass through unchanged.
 */
export function resolveEnvToken(value, env = process.env) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';

  const simpleMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)$/.exec(trimmed);
  if (simpleMatch) {
    const val = env?.[simpleMatch[1]];
    return typeof val === 'string' ? val : '';
  }

  const bracedMatch = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(trimmed);
  if (bracedMatch) {
    const val = env?.[bracedMatch[1]];
    return typeof val === 'string' ? val : '';
  }

  return trimmed;
}

export function resolveEnrichConfigPath({
  configPath,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const explicit = typeof configPath === 'string' && configPath.trim() ? configPath.trim() : '';
  const fromEnv =
    !explicit && env && typeof env.MEETING_ENRICH_CONFIG === 'string' && env.MEETING_ENRICH_CONFIG.trim()
      ? env.MEETING_ENRICH_CONFIG.trim()
      : '';

  const chosen = explicit || fromEnv;
  if (chosen) {
    return expandHomePath(chosen, homeDir);
  }

  return path.join(normalizeHomeDir(homeDir), '.config', 'meeting-enrich', 'config.json');
}

function resolveHeaders(rawHeaders, env) {
  if (!rawHeaders || typeof rawHeaders !== 'object' || Array.isArray(rawHeaders)) {
    return {};
  }
  const out = {};
  for (const [key, val] of Object.entries(rawHeaders)) {
    if (typeof val === 'string') {
      const resolved = resolveEnvToken(val, env);
      if (resolved) {
        out[key] = resolved;
      }
    }
  }
  return out;
}

function normalizeCustomProviders(rawCustom, env) {
  if (!rawCustom || typeof rawCustom !== 'object' || Array.isArray(rawCustom)) {
    return {};
  }
  const reserved = new Set(['local', 'google', 'anthropic', 'openai', 'apple']);
  const out = {};
  for (const [id, spec] of Object.entries(rawCustom)) {
    if (!id || reserved.has(id) || !spec || typeof spec !== 'object' || Array.isArray(spec)) {
      continue;
    }
    const baseURL = typeof spec.baseURL === 'string' ? spec.baseURL.trim() : '';
    if (!baseURL) continue;
    out[id] = {
      baseURL,
      apiKey: resolveEnvToken(spec.apiKey, env),
      defaultModel:
        typeof spec.defaultModel === 'string' && spec.defaultModel.trim()
          ? spec.defaultModel.trim()
          : '',
      supportsStructuredOutputs:
        typeof spec.supportsStructuredOutputs === 'boolean'
          ? spec.supportsStructuredOutputs
          : true,
      headers: resolveHeaders(spec.headers, env),
    };
  }
  return out;
}

function normalizePathList(rawList, homeDir) {
  if (!Array.isArray(rawList)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of rawList) {
    if (typeof entry !== 'string' || !entry.trim()) continue;
    const expanded = expandHomePath(entry, homeDir);
    if (expanded && !seen.has(expanded)) {
      seen.add(expanded);
      out.push(expanded);
    }
  }
  return out;
}

function normalizeConfluenceImplicitConfig(rawConfluence) {
  const conf =
    rawConfluence && typeof rawConfluence === 'object' && !Array.isArray(rawConfluence)
      ? rawConfluence
      : {};
  const defaults = DEFAULT_ENRICH_CONFIG.glossary.implicit.confluence;
  return {
    enabled: typeof conf.enabled === 'boolean' ? conf.enabled : defaults.enabled,
    urlEnv:
      typeof conf.urlEnv === 'string' && conf.urlEnv.trim()
        ? conf.urlEnv.trim()
        : defaults.urlEnv,
    usernameEnv:
      typeof conf.usernameEnv === 'string' && conf.usernameEnv.trim()
        ? conf.usernameEnv.trim()
        : defaults.usernameEnv,
    tokenEnv:
      typeof conf.tokenEnv === 'string' && conf.tokenEnv.trim()
        ? conf.tokenEnv.trim()
        : defaults.tokenEnv,
    timeoutMs:
      typeof conf.timeoutMs === 'number' &&
      Number.isFinite(conf.timeoutMs) &&
      conf.timeoutMs > 0
        ? Math.floor(conf.timeoutMs)
        : defaults.timeoutMs,
  };
}

function normalizeGlossaryImplicitConfig(rawImplicit, homeDir) {
  const imp = rawImplicit && typeof rawImplicit === 'object' && !Array.isArray(rawImplicit)
    ? rawImplicit
    : {};
  const defaults = DEFAULT_ENRICH_CONFIG.glossary.implicit;
  return {
    enabled: typeof imp.enabled === 'boolean' ? imp.enabled : defaults.enabled,
    vault: typeof imp.vault === 'boolean' ? imp.vault : defaults.vault,
    workspaceRoots: normalizePathList(imp.workspaceRoots, homeDir),
    calendarWindowDays:
      typeof imp.calendarWindowDays === 'number' &&
      Number.isFinite(imp.calendarWindowDays) &&
      imp.calendarWindowDays >= 0
        ? Math.floor(imp.calendarWindowDays)
        : defaults.calendarWindowDays,
    maxMatchedNotes:
      typeof imp.maxMatchedNotes === 'number' &&
      Number.isInteger(imp.maxMatchedNotes) &&
      imp.maxMatchedNotes >= 0
        ? imp.maxMatchedNotes
        : defaults.maxMatchedNotes,
    confluence: normalizeConfluenceImplicitConfig(imp.confluence),
  };
}

function normalizeGlossarySources(rawSources, homeDir) {
  if (!Array.isArray(rawSources)) return [];
  return rawSources
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      ...item,
      ...(typeof item.path === 'string' && item.path.trim()
        ? { path: expandHomePath(item.path, homeDir) }
        : {}),
    }));
}

export function normalizeEnrichConfig(
  raw = {},
  { env = process.env, homeDir = os.homedir() } = {},
) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawProviders =
    input.providers && typeof input.providers === 'object' && !Array.isArray(input.providers)
      ? input.providers
      : {};

  const localRaw =
    rawProviders.local && typeof rawProviders.local === 'object' ? rawProviders.local : {};
  const googleRaw =
    rawProviders.google && typeof rawProviders.google === 'object' ? rawProviders.google : {};
  const anthropicRaw =
    rawProviders.anthropic && typeof rawProviders.anthropic === 'object'
      ? rawProviders.anthropic
      : {};
  const openaiRaw =
    rawProviders.openai && typeof rawProviders.openai === 'object' ? rawProviders.openai : {};
  const appleRaw =
    rawProviders.apple && typeof rawProviders.apple === 'object' ? rawProviders.apple : {};

  const minutesRaw = input.minutes && typeof input.minutes === 'object' ? input.minutes : {};
  const summarizeRaw =
    input.summarize && typeof input.summarize === 'object' ? input.summarize : {};
  const linkRaw = input.link && typeof input.link === 'object' ? input.link : {};
  const glossaryRaw = input.glossary && typeof input.glossary === 'object' ? input.glossary : {};
  const calendarRaw = input.calendar && typeof input.calendar === 'object' ? input.calendar : {};

  const cacheDirRaw =
    typeof input.cacheDir === 'string' && input.cacheDir.trim()
      ? input.cacheDir
      : DEFAULT_ENRICH_CONFIG.cacheDir;
  const sinkConfigRaw =
    typeof input.sinkConfigPath === 'string' && input.sinkConfigPath.trim()
      ? input.sinkConfigPath
      : DEFAULT_ENRICH_CONFIG.sinkConfigPath;

  const envFallback = (rawVal, fallbackVarNames) => {
    if (typeof rawVal === 'string' && rawVal.trim()) {
      return resolveEnvToken(rawVal, env);
    }
    for (const varName of fallbackVarNames) {
      if (typeof env?.[varName] === 'string' && env[varName]) {
        return env[varName];
      }
    }
    return '';
  };

  return {
    sinkUrl:
      typeof input.sinkUrl === 'string' && input.sinkUrl.trim()
        ? input.sinkUrl.trim()
        : DEFAULT_ENRICH_CONFIG.sinkUrl,
    sinkConfigPath: expandHomePath(sinkConfigRaw, homeDir),
    vaultDir:
      typeof input.vaultDir === 'string' && input.vaultDir.trim()
        ? expandHomePath(input.vaultDir, homeDir)
        : '',
    meetingsSubdir:
      typeof input.meetingsSubdir === 'string' && input.meetingsSubdir.trim()
        ? input.meetingsSubdir.trim()
        : DEFAULT_ENRICH_CONFIG.meetingsSubdir,
    artifactsSubdir:
      typeof input.artifactsSubdir === 'string' && input.artifactsSubdir.trim()
        ? input.artifactsSubdir.trim()
        : DEFAULT_ENRICH_CONFIG.artifactsSubdir,
    cacheDir: expandHomePath(cacheDirRaw, homeDir),
    providers: {
      local: {
        baseURL:
          typeof localRaw.baseURL === 'string' && localRaw.baseURL.trim()
            ? localRaw.baseURL.trim()
            : DEFAULT_LOCAL_BASE_URL,
        apiKey: resolveEnvToken(localRaw.apiKey, env),
        defaultModel:
          typeof localRaw.defaultModel === 'string' && localRaw.defaultModel.trim()
            ? localRaw.defaultModel.trim()
            : 'default',
        supportsStructuredOutputs:
          typeof localRaw.supportsStructuredOutputs === 'boolean'
            ? localRaw.supportsStructuredOutputs
            : true,
        headers: resolveHeaders(localRaw.headers, env),
      },
      google: {
        apiKey: envFallback(googleRaw.apiKey, ['GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY']),
        baseURL: typeof googleRaw.baseURL === 'string' ? googleRaw.baseURL.trim() : '',
      },
      anthropic: {
        apiKey: envFallback(anthropicRaw.apiKey, ['ANTHROPIC_API_KEY']),
        baseURL: typeof anthropicRaw.baseURL === 'string' ? anthropicRaw.baseURL.trim() : '',
      },
      openai: {
        apiKey: envFallback(openaiRaw.apiKey, ['OPENAI_API_KEY']),
        baseURL: typeof openaiRaw.baseURL === 'string' ? openaiRaw.baseURL.trim() : '',
      },
      apple: {
        enabled: typeof appleRaw.enabled === 'boolean' ? appleRaw.enabled : true,
      },
      custom: normalizeCustomProviders(rawProviders.custom, env),
    },
    minutes: {
      model:
        typeof minutesRaw.model === 'string' && minutesRaw.model.trim()
          ? minutesRaw.model.trim()
          : DEFAULT_LOCAL_MODEL,
      chatter:
        minutesRaw.chatter === 'aside' ||
        minutesRaw.chatter === 'omit' ||
        minutesRaw.chatter === 'keep'
          ? minutesRaw.chatter
          : DEFAULT_ENRICH_CONFIG.minutes.chatter,
      temperature:
        typeof minutesRaw.temperature === 'number' && Number.isFinite(minutesRaw.temperature)
          ? minutesRaw.temperature
          : DEFAULT_ENRICH_CONFIG.minutes.temperature,
    },
    summarize: {
      model:
        typeof summarizeRaw.model === 'string' && summarizeRaw.model.trim()
          ? summarizeRaw.model.trim()
          : DEFAULT_LOCAL_MODEL,
      preset:
        typeof summarizeRaw.preset === 'string' && summarizeRaw.preset.trim()
          ? summarizeRaw.preset.trim()
          : DEFAULT_ENRICH_CONFIG.summarize.preset,
      temperature:
        typeof summarizeRaw.temperature === 'number' && Number.isFinite(summarizeRaw.temperature)
          ? summarizeRaw.temperature
          : DEFAULT_ENRICH_CONFIG.summarize.temperature,
    },
    link: {
      acpCommand: typeof linkRaw.acpCommand === 'string' ? linkRaw.acpCommand.trim() : '',
      timeoutMs:
        typeof linkRaw.timeoutMs === 'number' &&
        Number.isFinite(linkRaw.timeoutMs) &&
        linkRaw.timeoutMs > 0
          ? linkRaw.timeoutMs
          : DEFAULT_ENRICH_CONFIG.link.timeoutMs,
      maxVerified:
        typeof linkRaw.maxVerified === 'number' &&
        Number.isInteger(linkRaw.maxVerified) &&
        linkRaw.maxVerified >= 0
          ? linkRaw.maxVerified
          : DEFAULT_ENRICH_CONFIG.link.maxVerified,
      maxPossibleRelated:
        typeof linkRaw.maxPossibleRelated === 'number' &&
        Number.isInteger(linkRaw.maxPossibleRelated) &&
        linkRaw.maxPossibleRelated >= 0
          ? linkRaw.maxPossibleRelated
          : DEFAULT_ENRICH_CONFIG.link.maxPossibleRelated,
      allowedReadRoots: normalizePathList(linkRaw.allowedReadRoots, homeDir),
    },
    glossary: {
      sources: normalizeGlossarySources(glossaryRaw.sources, homeDir),
      confusionPairsPath:
        typeof glossaryRaw.confusionPairsPath === 'string' && glossaryRaw.confusionPairsPath.trim()
          ? expandHomePath(glossaryRaw.confusionPairsPath, homeDir)
          : typeof input.confusionPairsPath === 'string' && input.confusionPairsPath.trim()
            ? expandHomePath(input.confusionPairsPath, homeDir)
            : '',
      implicit: normalizeGlossaryImplicitConfig(glossaryRaw.implicit, homeDir),
    },
    calendar: {
      gwsCommand:
        typeof calendarRaw.gwsCommand === 'string' && calendarRaw.gwsCommand.trim()
          ? calendarRaw.gwsCommand.trim()
          : DEFAULT_ENRICH_CONFIG.calendar.gwsCommand,
      calendarId:
        typeof calendarRaw.calendarId === 'string' && calendarRaw.calendarId.trim()
          ? calendarRaw.calendarId.trim()
          : DEFAULT_ENRICH_CONFIG.calendar.calendarId,
    },
  };
}

/**
 * Redact all secret values (apiKey, authToken, sensitive headers) before
 * logging or returning config metadata over HTTP.
 */
export function redactEnrichConfig(config) {
  const SECRET_KEY_RE = /(?:apiKey|authToken|secret|password|authorization|x-api-key|token(?!Env$))/i;
  function visit(node, keyName = '') {
    if (Array.isArray(node)) {
      return node.map((item) => visit(item));
    }
    if (node && typeof node === 'object') {
      const out = {};
      for (const [k, v] of Object.entries(node)) {
        out[k] = visit(v, k);
      }
      return out;
    }
    if (typeof node === 'string' && keyName && SECRET_KEY_RE.test(keyName)) {
      return node ? '[REDACTED]' : '';
    }
    return node;
  }
  return visit(config);
}

async function readOptionalJsonObject(filePath) {
  if (!filePath) return null;
  try {
    const rawText = await fsp.readFile(filePath, 'utf8');
    if (!rawText.trim()) return null;
    const parsed = JSON.parse(rawText);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function loadEnrichConfig({
  configPath,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const resolvedPath = resolveEnrichConfigPath({ configPath, env, homeDir });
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
      throw new Error(`Failed to load meeting-enrich config from ${resolvedPath}: ${err.message}`, {
        cause: err,
      });
    }
  }

  const config = normalizeEnrichConfig(parsed, { env, homeDir });

  // Fall back to meet-sink's config when vaultDir is unset/empty in meeting-enrich config.
  if (!config.vaultDir) {
    const hasExplicitSinkConfigPath =
      typeof parsed.sinkConfigPath === 'string' && Boolean(parsed.sinkConfigPath.trim());
    const effectiveSinkConfigPath =
      !hasExplicitSinkConfigPath &&
      env &&
      typeof env.MEET_SINK_CONFIG === 'string' &&
      env.MEET_SINK_CONFIG.trim()
        ? expandHomePath(env.MEET_SINK_CONFIG, homeDir)
        : config.sinkConfigPath;

    const sinkCfg = await readOptionalJsonObject(effectiveSinkConfigPath);
    if (sinkCfg && typeof sinkCfg.vaultDir === 'string' && sinkCfg.vaultDir.trim()) {
      config.vaultDir = expandHomePath(sinkCfg.vaultDir, homeDir);
      if (
        !(typeof parsed.meetingsSubdir === 'string' && parsed.meetingsSubdir.trim()) &&
        typeof sinkCfg.meetingsSubdir === 'string' &&
        sinkCfg.meetingsSubdir.trim()
      ) {
        config.meetingsSubdir = sinkCfg.meetingsSubdir.trim();
      }
      if (
        !(typeof parsed.artifactsSubdir === 'string' && parsed.artifactsSubdir.trim()) &&
        typeof sinkCfg.artifactsSubdir === 'string' &&
        sinkCfg.artifactsSubdir.trim()
      ) {
        config.artifactsSubdir = sinkCfg.artifactsSubdir.trim();
      }
    }
  }

  return {
    exists,
    configPath: resolvedPath,
    config,
  };
}
