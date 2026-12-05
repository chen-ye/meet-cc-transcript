import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { parseNdjsonPages } from './match.mjs';

const execFileAsync = promisify(execFile);

function resolveCommandBinary(command = 'gws') {
  const raw = typeof command === 'string' && command.trim() ? command.trim() : 'gws';
  if (raw === '~') return os.homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return path.resolve(os.homedir(), raw.slice(2));
  }
  return raw;
}

export async function runGws(args, { command = 'gws', runner, timeoutMs } = {}) {
  const cmd = resolveCommandBinary(command);
  if (typeof runner === 'function') {
    const result = await runner(args, { command: cmd });
    if (typeof result === 'string') return result;
    if (result && typeof result.stdout === 'string') return result.stdout;
    return '';
  }

  try {
    const { stdout } = await execFileAsync(cmd, args, {
      encoding: 'utf8',
      maxBuffer: 25 * 1024 * 1024,
      ...(typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? { timeout: timeoutMs }
        : {}),
    });
    return stdout;
  } catch (err) {
    const detail = err?.stderr || err?.stdout || err?.message || String(err);
    throw new Error(`gws command failed (${cmd} ${args.join(' ')}): ${detail}`, { cause: err });
  }
}

export async function exportGoogleDocText(
  fileId,
  { command = 'gws', runner, maxChars = 4000, timeoutMs = 10000 } = {},
) {
  const cleanId = typeof fileId === 'string' ? fileId.trim() : '';
  if (!cleanId) return null;
  try {
    const stdout = await runGws(
      [
        'drive',
        'files',
        'export',
        '--params',
        JSON.stringify({ fileId: cleanId, mimeType: 'text/plain' }),
      ],
      { command, runner, timeoutMs },
    );
    const text = typeof stdout === 'string' ? stdout.trim() : '';
    if (!text) return null;
    const cap = typeof maxChars === 'number' && maxChars > 0 ? Math.floor(maxChars) : 4000;
    const truncated = text.length > cap;
    return {
      fileId: cleanId,
      text: truncated ? text.slice(0, cap).trimEnd() : text,
      truncated,
    };
  } catch {
    return null;
  }
}

export async function resolveCalendarIds({
  calendarIds = [],
  primaryOnly = false,
  command = 'gws',
  runner,
} = {}) {
  const explicit = Array.isArray(calendarIds)
    ? calendarIds.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  if (explicit.length > 0) {
    return Array.from(new Set(explicit));
  }
  if (primaryOnly) {
    return ['primary'];
  }

  const out = await runGws(
    ['calendar', 'calendarList', 'list', '--params', JSON.stringify({ maxResults: 100 }), '--format', 'json'],
    { command, runner },
  );
  const firstBrace = out.indexOf('{');
  const parsed = firstBrace >= 0 ? JSON.parse(out.slice(firstBrace)) : {};
  const ids = ['primary'];
  const seen = new Set(ids);
  for (const cal of parsed.items || []) {
    if (!cal?.id) continue;
    if (cal.primary || cal.accessRole === 'owner' || cal.accessRole === 'writer') {
      const id = cal.primary ? 'primary' : cal.id;
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

export async function fetchCalendarEvents(
  calendarId,
  { timeMinIso, timeMaxIso, pageLimit = 20, command = 'gws', runner } = {},
) {
  const params = {
    calendarId,
    maxResults: 250,
    singleEvents: true,
    orderBy: 'startTime',
    ...(timeMinIso ? { timeMin: timeMinIso } : {}),
    ...(timeMaxIso ? { timeMax: timeMaxIso } : {}),
  };
  const stdout = await runGws(
    [
      'calendar',
      'events',
      'list',
      '--params',
      JSON.stringify(params),
      '--page-all',
      '--page-limit',
      String(pageLimit),
      '--format',
      'json',
    ],
    { command, runner },
  );
  return parseNdjsonPages(stdout);
}

export async function fetchEventsForWindow({
  timeMinIso,
  timeMaxIso,
  calendarIds = [],
  primaryOnly = false,
  pageLimit = 20,
  command = 'gws',
  runner,
  onWarning,
} = {}) {
  const explicitProvided = Array.isArray(calendarIds) && calendarIds.some((c) => String(c || '').trim());
  const resolvedIds = await resolveCalendarIds({
    calendarIds,
    primaryOnly,
    command,
    runner,
  });

  const events = [];
  for (const calId of resolvedIds) {
    try {
      const evs = await fetchCalendarEvents(calId, {
        timeMinIso,
        timeMaxIso,
        pageLimit,
        command,
        runner,
      });
      events.push(...evs);
    } catch (err) {
      if (calId === 'primary' || explicitProvided) {
        throw err;
      }
      if (typeof onWarning === 'function') {
        onWarning(`Skipping calendar "${calId}": ${err?.message || err}`);
      }
    }
  }

  return {
    calendarIds: resolvedIds,
    events,
  };
}

export async function loadEventsFromFile(filePath) {
  const raw = await fsp.readFile(filePath, 'utf8');
  const trimmed = raw.trim();
  if (!trimmed) return [];

  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.items)) return parsed.items;
      if (Array.isArray(parsed.events)) return parsed.events;
    }
  } catch {
    // Fall through to NDJSON parsing
  }

  return parseNdjsonPages(raw);
}
