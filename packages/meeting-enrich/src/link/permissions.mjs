import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

export const DEFAULT_ALLOWED_COMMANDS = Object.freeze([
  'jira show',
  'jira search',
  'gws calendar events list',
  'gws calendar events get',
  'gws calendar calendarList list',
  'gws docs documents get',
  'gws drive files get',
  'gws drive files export',
  'gws drive files list',
  'acli confluence page view',
  'acli confluence blog view',
  'acli confluence blog list',
  'acli confluence space view',
  'acli confluence space list',
  'acli jira workitem view',
  'acli jira workitem search',
  'rg',
]);

export const BLOCKED_TOOL_KINDS = new Set(['edit', 'delete', 'move', 'switch_mode']);
export const PATH_SAFE_READ_ONLY_KINDS = new Set([
  'read',
  'search',
  'think',
  'glob',
  'grep',
  'list',
]);
export const ALLOWED_READ_ONLY_KINDS = new Set([
  ...PATH_SAFE_READ_ONLY_KINDS,
  'fetch',
  'other',
]);

export const MUTATING_VERBS = new Set([
  'write',
  'edit',
  'patch',
  'create',
  'update',
  'delete',
  'remove',
  'move',
  'post',
  'put',
  'send',
  'comment',
  'transition',
  'close',
  'push',
  'commit',
  'merge',
  'apply',
  'insert',
  'upsert',
  'append',
  'upload',
  'archive',
  'rename',
  'assign',
  'publish',
  'approve',
  'submit',
  'drop',
  'truncate',
  'exec',
  'execute',
  'run',
]);

const EXECUTE_GENERIC_VERBS = new Set(['exec', 'execute', 'run']);

export const SHELL_METACHAR_RE = /[;&|<>`\\$()\r\n\0]/;
const SINGLE_QUOTE_CONTROL_RE = /[\r\n\0]/;

const SAFE_FETCH_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function tokenizeIdentifier(value) {
  if (typeof value !== 'string' || !value.trim()) return [];
  const spaced = value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return spaced
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

export function findMutatingVerb(value, { ignoredVerbs = null } = {}) {
  const tokens = tokenizeIdentifier(value);
  for (const token of tokens) {
    if (ignoredVerbs && ignoredVerbs.has(token)) continue;
    if (MUTATING_VERBS.has(token)) {
      return token;
    }
  }
  return null;
}

export function buildOpencodeReadOnlyConfig() {
  return {
    permission: {
      '*': 'ask',
      bash: 'ask',
      read: 'ask',
      grep: 'ask',
      glob: 'ask',
      list: 'ask',
      webfetch: 'ask',
      task: 'deny',
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      todowrite: 'deny',
      execute: 'deny',
    },
  };
}

export function isOpencodeCommand(command, args = []) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const base = path.basename(command.trim(), path.extname(command.trim())).toLowerCase();
  if (base === 'opencode') return true;
  if (base === 'env' && Array.isArray(args)) {
    for (const arg of args) {
      if (typeof arg !== 'string') continue;
      if (arg.startsWith('-') || arg.includes('=')) continue;
      return path.basename(arg, path.extname(arg)).toLowerCase() === 'opencode';
    }
  }
  return false;
}

export function buildAcpChildEnv(command, args = [], baseEnv = process.env) {
  const env = { ...baseEnv };
  if (isOpencodeCommand(command, args)) {
    let existing = {};
    if (typeof env.OPENCODE_CONFIG_CONTENT === 'string' && env.OPENCODE_CONFIG_CONTENT.trim()) {
      try {
        const parsed = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existing = parsed;
        }
      } catch {
        existing = {};
      }
    }
    const readOnlyCfg = buildOpencodeReadOnlyConfig();
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      ...existing,
      permission: {
        ...readOnlyCfg.permission,
      },
    });
  }
  return env;
}

export function extractExecuteCommand(toolCall) {
  const rawInput = toolCall?.rawInput;
  if (typeof rawInput === 'string') {
    return rawInput.trim();
  }
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    if (typeof rawInput.command === 'string') {
      const extraArgs = Array.isArray(rawInput.args)
        ? rawInput.args.map((a) => String(a)).join(' ')
        : '';
      return extraArgs ? `${rawInput.command} ${extraArgs}`.trim() : rawInput.command.trim();
    }
    if (Array.isArray(rawInput.command)) {
      return rawInput.command.map((a) => String(a)).join(' ').trim();
    }
    if (typeof rawInput.cmd === 'string') {
      const extraArgs = Array.isArray(rawInput.args)
        ? rawInput.args.map((a) => String(a)).join(' ')
        : '';
      return extraArgs ? `${rawInput.cmd} ${extraArgs}`.trim() : rawInput.cmd.trim();
    }
    if (Array.isArray(rawInput.cmd)) {
      return rawInput.cmd.map((a) => String(a)).join(' ').trim();
    }
  }
  if (rawInput == null && typeof toolCall?.title === 'string') {
    return toolCall.title.trim();
  }
  return '';
}

function normalizeAllowedPrefixes(allowedCommands) {
  const list = Array.isArray(allowedCommands) ? allowedCommands : DEFAULT_ALLOWED_COMMANDS;
  return list
    .filter((entry) => typeof entry === 'string')
    .map((entry) => entry.trim().replace(/\s+/g, ' '))
    .filter((entry) => entry.length > 0 && !SHELL_METACHAR_RE.test(entry));
}

function tokenizeExecuteCommand(command) {
  if (typeof command !== 'string') {
    return { ok: false, reason: 'Execute tool call missing command string' };
  }
  const tokens = [];
  let current = '';
  let quote = '';
  let hasToken = false;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = '';
      } else if (SINGLE_QUOTE_CONTROL_RE.test(ch)) {
        return { ok: false, reason: 'Blocked shell metacharacters in execute command' };
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = '';
      } else if (SHELL_METACHAR_RE.test(ch)) {
        return { ok: false, reason: 'Blocked shell metacharacters in execute command' };
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (SHELL_METACHAR_RE.test(ch)) {
      return { ok: false, reason: 'Blocked shell metacharacters in execute command' };
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote) {
    return { ok: false, reason: 'Blocked malformed or unterminated quote in execute command' };
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    return { ok: false, reason: 'Execute tool call missing command string' };
  }
  return { ok: true, tokens };
}

function hasDisallowedRgFlag(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok === '--pre' ||
      tok.startsWith('--pre=') ||
      tok === '--hostname-bin' ||
      tok.startsWith('--hostname-bin=')
    ) {
      return true;
    }
  }
  return false;
}

export function hasDisallowedGwsFlag(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (
      tok === '-o' ||
      tok === '--output' ||
      tok.startsWith('--output=') ||
      tok.startsWith('-o=')
    ) {
      return true;
    }
  }
  return false;
}

export function hasDisallowedAcliFlag(tokens) {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '-w' || tok === '--web' || tok.startsWith('--web=')) {
      return true;
    }
  }
  return false;
}

function isWithinRootSync(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolvePathViaNearestAncestorSync(targetPath) {
  let cursor = path.resolve(targetPath);
  for (;;) {
    try {
      const realCursor = fs.realpathSync(cursor);
      const relTail = path.relative(cursor, targetPath);
      return relTail ? path.resolve(realCursor, relTail) : realCursor;
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        const parent = path.dirname(cursor);
        if (parent === cursor) return path.resolve(targetPath);
        cursor = parent;
        continue;
      }
      throw err;
    }
  }
}

function resolveRootsSync(allowedReadRoots) {
  const lexicalRoots = [];
  const realRoots = [];
  const seenLexical = new Set();
  const seenReal = new Set();

  for (const rawRoot of Array.isArray(allowedReadRoots) ? allowedReadRoots : []) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const abs = path.resolve(rawRoot.trim());
    if (!seenLexical.has(abs)) {
      seenLexical.add(abs);
      lexicalRoots.push(abs);
    }
    try {
      const real = resolvePathViaNearestAncestorSync(abs);
      if (!seenReal.has(real)) {
        seenReal.add(real);
        realRoots.push(real);
      }
    } catch {
      if (!seenReal.has(abs)) {
        seenReal.add(abs);
        realRoots.push(abs);
      }
    }
  }

  return { lexicalRoots, realRoots };
}

function extractToolCallPaths(toolCall) {
  const paths = [];
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc === 'string') {
        paths.push(loc);
      } else if (loc && typeof loc === 'object' && loc.path !== undefined) {
        paths.push(loc.path);
      }
    }
  }
  if (toolCall?.rawInput && typeof toolCall.rawInput === 'object' && !Array.isArray(toolCall.rawInput)) {
    for (const key of ['filePath', 'path', 'file_path']) {
      if (toolCall.rawInput[key] !== undefined && toolCall.rawInput[key] !== null) {
        paths.push(toolCall.rawInput[key]);
      }
    }
  }
  return paths;
}

function isTitleMatchingToolPath(title, candidatePaths) {
  if (!title || !Array.isArray(candidatePaths) || candidatePaths.length === 0) {
    return false;
  }
  const trimmedTitle = title.trim();
  for (const rawPath of candidatePaths) {
    if (typeof rawPath !== 'string') continue;
    const p = rawPath.trim();
    if (!p) continue;
    if (trimmedTitle === p || p.endsWith(`/${trimmedTitle}`) || p.endsWith(`\\${trimmedTitle}`)) {
      return true;
    }
  }
  return false;
}

function validateToolCallPaths(toolCall, allowedReadRoots, candidatePaths = extractToolCallPaths(toolCall)) {
  if (candidatePaths.length === 0) {
    return { ok: true };
  }

  const { lexicalRoots, realRoots } = resolveRootsSync(allowedReadRoots);
  if (lexicalRoots.length === 0) {
    return {
      ok: false,
      reason: 'Blocked path access: no allowedReadRoots configured',
    };
  }

  const baseRoot = lexicalRoots[0];
  for (const rawPath of candidatePaths) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
      return { ok: false, reason: 'Blocked invalid file path in tool call' };
    }
    const trimmed = rawPath.trim();
    const lexicalTarget = path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(baseRoot, trimmed);

    const allowedLexically =
      lexicalRoots.some((root) => isWithinRootSync(lexicalTarget, root)) ||
      realRoots.some((root) => isWithinRootSync(lexicalTarget, root));
    if (!allowedLexically) {
      return {
        ok: false,
        reason: `Blocked path "${rawPath}" outside allowedReadRoots`,
      };
    }

    // Walk up to nearest existing ancestor to catch symlink escapes even for non-existent paths
    let realResolved;
    try {
      realResolved = resolvePathViaNearestAncestorSync(lexicalTarget);
    } catch {
      return {
        ok: false,
        reason: `Unable to verify path containment for "${rawPath}"`,
      };
    }
    if (!realRoots.some((root) => isWithinRootSync(realResolved, root))) {
      return {
        ok: false,
        reason: `Blocked symlink/resolved path "${rawPath}" outside allowedReadRoots`,
      };
    }
  }

  return { ok: true };
}

export function evaluateToolPermission(
  toolCall,
  {
    allowedCommands = DEFAULT_ALLOWED_COMMANDS,
    allowedReadRoots = [],
    allowedExactToolNames = [],
  } = {},
) {
  if (!toolCall || typeof toolCall !== 'object') {
    return { allowed: false, reason: 'Missing toolCall payload' };
  }

  const kind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  const title = typeof toolCall.title === 'string' ? toolCall.title.trim() : '';

  if (BLOCKED_TOOL_KINDS.has(kind)) {
    return { allowed: false, reason: `Blocked mutating tool kind "${kind}"` };
  }

  const exactAllowedSet = new Set(
    Array.isArray(allowedExactToolNames)
      ? allowedExactToolNames
          .filter((entry) => typeof entry === 'string' && entry.trim())
          .map((entry) => entry.trim())
      : [],
  );
  const toolName = name || title;
  if (toolName && exactAllowedSet.has(toolName)) {
    const hasAllowedKind = kind === 'other' || kind === '';
    const hasEmptyLocations =
      toolCall.locations == null ||
      (Array.isArray(toolCall.locations) && toolCall.locations.length === 0);
    const hasNoPaths = hasEmptyLocations && extractToolCallPaths(toolCall).length === 0;
    if (hasAllowedKind && hasNoPaths) {
      return { allowed: true, reason: `Allowed exact output tool "${toolName}"` };
    }
    return {
      allowed: false,
      reason: !hasAllowedKind
        ? `Blocked exact output tool "${toolName}" with unsupported kind "${kind}"`
        : `Blocked exact output tool "${toolName}" with non-empty locations or file path`,
    };
  }

  if (kind === 'execute') {
    const nameVerb = findMutatingVerb(name, { ignoredVerbs: EXECUTE_GENERIC_VERBS });
    if (nameVerb) {
      return { allowed: false, reason: `Blocked mutating tool name verb "${nameVerb}"` };
    }

    const command = extractExecuteCommand(toolCall);
    if (!command) {
      return { allowed: false, reason: 'Execute tool call missing command string' };
    }

    const tokenized = tokenizeExecuteCommand(command);
    if (!tokenized.ok) {
      return { allowed: false, reason: tokenized.reason };
    }
    const { tokens } = tokenized;

    const normalizedCmd = command.replace(/\s+/g, ' ').trim();
    const prefixes = normalizeAllowedPrefixes(allowedCommands);
    const matchedPrefix = prefixes.find(
      (prefix) => normalizedCmd === prefix || normalizedCmd.startsWith(`${prefix} `),
    );
    if (!matchedPrefix) {
      return {
        allowed: false,
        reason: `Execute command is not in allowedCommands allowlist`,
      };
    }

    if ((matchedPrefix === 'rg' || tokens[0] === 'rg') && hasDisallowedRgFlag(tokens)) {
      return { allowed: false, reason: 'Blocked preprocessor flag on rg command' };
    }

    if ((matchedPrefix.startsWith('gws ') || tokens[0] === 'gws') && hasDisallowedGwsFlag(tokens)) {
      return { allowed: false, reason: 'Blocked output file flag (-o/--output) on gws command' };
    }

    if ((matchedPrefix.startsWith('acli ') || tokens[0] === 'acli') && hasDisallowedAcliFlag(tokens)) {
      return { allowed: false, reason: 'Blocked web browser flag (-w/--web) on acli command' };
    }

    const pathCheck = validateToolCallPaths(toolCall, allowedReadRoots);
    if (!pathCheck.ok) {
      return { allowed: false, reason: pathCheck.reason };
    }

    return { allowed: true, reason: `Allowed read-only command prefix "${matchedPrefix}"` };
  }

  if (!ALLOWED_READ_ONLY_KINDS.has(kind)) {
    return { allowed: false, reason: `Blocked unsupported tool kind "${kind || 'unknown'}"` };
  }

  const nameVerb = findMutatingVerb(name);
  if (nameVerb) {
    return {
      allowed: false,
      reason: `Blocked mutating verb "${nameVerb}" in tool name "${name}"`,
    };
  }

  const candidatePaths = extractToolCallPaths(toolCall);
  if (!PATH_SAFE_READ_ONLY_KINDS.has(kind) && !isTitleMatchingToolPath(title, candidatePaths)) {
    const titleVerb = findMutatingVerb(title);
    if (titleVerb) {
      return {
        allowed: false,
        reason: `Blocked mutating verb "${titleVerb}" in tool title "${title}"`,
      };
    }
  }

  if (kind === 'fetch' && toolCall.rawInput && typeof toolCall.rawInput === 'object') {
    const method =
      typeof toolCall.rawInput.method === 'string'
        ? toolCall.rawInput.method.trim().toUpperCase()
        : '';
    if (method && !SAFE_FETCH_METHODS.has(method)) {
      return { allowed: false, reason: `Blocked non-read-only HTTP method "${method}"` };
    }
  }

  const pathCheck = validateToolCallPaths(toolCall, allowedReadRoots, candidatePaths);
  if (!pathCheck.ok) {
    return { allowed: false, reason: pathCheck.reason };
  }

  return { allowed: true, reason: `Allowed read-only tool kind "${kind}"` };
}

export function selectPermissionOutcome(options, allowed) {
  const list = Array.isArray(options) ? options : [];
  if (allowed) {
    const allowOpt =
      list.find((opt) => opt && opt.kind === 'allow_once') ||
      list.find((opt) => opt && opt.kind === 'allow_always');
    if (allowOpt?.optionId) {
      return { outcome: { outcome: 'selected', optionId: allowOpt.optionId } };
    }
  } else {
    const rejectOpt =
      list.find((opt) => opt && opt.kind === 'reject_once') ||
      list.find((opt) => opt && opt.kind === 'reject_always');
    if (rejectOpt?.optionId) {
      return { outcome: { outcome: 'selected', optionId: rejectOpt.optionId } };
    }
  }
  return { outcome: { outcome: 'cancelled' } };
}
