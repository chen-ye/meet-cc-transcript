import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { DEFAULT_CONFIG, contractHomePath, resolveVaultPaths } from './config.mjs';

export const SUMMARY_IN_PROGRESS =
  '> *Call in progress — summary will be generated when the meeting ends.*\n';

export const SUMMARY_NO_HOOK =
  '> *Call ended — no post-call summary hook configured yet.*\n';

export const VALID_LIFECYCLES = new Set([
  'prejoin',
  'live',
  'page_unload',
  'left_call',
  'backfill',
]);

export function sha256Hex(content) {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

export function isValidSessionId(sessionId) {
  if (typeof sessionId !== 'string') return false;
  if (sessionId.length === 0 || sessionId.length > 200) return false;
  if (sessionId === '.' || sessionId === '..' || sessionId.includes('..')) return false;
  return /^[A-Za-z0-9._-]+$/.test(sessionId);
}

export function formatLocalDate(ms) {
  const d = new Date(ms);
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

export function formatLocalMinuteStamp(ms) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  return `${hh}${min}`;
}

export function formatLocalHms(ms) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${min}:${ss}`;
}

export function formatLocalIsoTimestamp(ms) {
  const d = new Date(ms);
  const datePart = formatLocalDate(ms);
  const hmsPart = formatLocalHms(ms);
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const absMin = Math.abs(offsetMin);
  const offH = String(Math.floor(absMin / 60)).padStart(2, '0');
  const offM = String(absMin % 60).padStart(2, '0');
  return `${datePart}T${hmsPart}${sign}${offH}:${offM}`;
}

/**
 * Strip Google Meet prefixes/suffixes and return empty string for generic/code-only titles.
 */
export function cleanMeetingTitle(rawTitle, meetingCode = '') {
  if (!rawTitle || typeof rawTitle !== 'string') return '';
  let clean = rawTitle.trim();
  clean = clean.replace(/^Google Meet\s*[-–—:]\s*/i, '');
  clean = clean.replace(/^Meet\s*[-–—:]\s*/i, '');
  clean = clean.replace(/\s*[-–—:]\s*Google Meet$/i, '');
  clean = clean.replace(/\s*[-–—:]\s*Meet$/i, '');
  clean = clean.trim();

  const lower = clean.toLowerCase();
  const codeLower = typeof meetingCode === 'string' ? meetingCode.trim().toLowerCase() : '';
  if (
    !clean ||
    lower === 'google meet' ||
    lower === 'meet' ||
    lower.split('ready to join?').join('').replace(/[.\s]+/g, '') === '' ||
    lower.split('ready to join').join('').replace(/[.\s]+/g, '') === '' ||
    (codeLower && (
      lower === codeLower ||
      lower === `google meet (${codeLower})` ||
      lower.split(codeLower).join('').replace(/\s+/g, '') === ''
    ))
  ) {
    return '';
  }
  return clean;
}

/**
 * Sanitize a meeting title for filesystem and Obsidian link compatibility.
 */
export function sanitizeTitleForFilename(rawTitle, meetingCode = '') {
  const cleaned = cleanMeetingTitle(rawTitle, meetingCode);
  const source = cleaned || (typeof meetingCode === 'string' && meetingCode.trim()) || 'Google Meet';

  let safe = source
    .replace(/[/\\?%*:|"<>#^[\]]/g, ' ')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  safe = safe.replace(/^\.+|\.+$/g, '').trim();
  if (safe.length > 120) {
    safe = safe.slice(0, 120).trim();
  }

  if (!safe) {
    const codeFallback = String(meetingCode || '')
      .replace(/[/\\?%*:|"<>#^[\]]/g, ' ')
      .replace(/\p{Cc}/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '')
      .trim();
    return codeFallback || 'Meeting';
  }

  return safe;
}

function toPosixRelPath(fromRootAbs, targetAbs) {
  return path.relative(fromRootAbs, targetAbs).split(path.sep).join('/');
}

function toVaultLinkTarget(obsidianRootAbs, targetMdAbs) {
  const rel = toPosixRelPath(obsidianRootAbs, targetMdAbs);
  return rel.endsWith('.md') ? rel.slice(0, -3) : rel;
}

function inferCodeAndStartFromSessionId(sessionId, fallbackNow) {
  const match = /^(.+)_(\d{10,16})$/.exec(sessionId);
  if (match) {
    const parsedTime = Number(match[2]);
    return {
      meetingCode: match[1],
      startTime: Number.isFinite(parsedTime) ? parsedTime : fallbackNow,
    };
  }
  return {
    meetingCode: sessionId,
    startTime: fallbackNow,
  };
}

function yamlQuote(value) {
  return JSON.stringify(String(value ?? '').replace(/[\r\n]+/g, ' ').trim());
}

function renderHumanNote({
  title,
  startTime,
  meetingCode,
  sessionId,
  transcriptLinkTarget,
  summaryLinkTarget,
}) {
  const dateStr = formatLocalDate(startTime);
  const startedAt = formatLocalIsoTimestamp(startTime);

  return [
    '---',
    'type: meeting',
    `title: ${yamlQuote(title)}`,
    `date: ${dateStr}`,
    `started_at: ${startedAt}`,
    `meeting_code: ${meetingCode}`,
    `session_id: ${sessionId}`,
    `transcript: "[[${transcriptLinkTarget}]]"`,
    `summary: "[[${summaryLinkTarget}]]"`,
    '---',
    '',
    '## Notes',
    '- ',
    '',
    '## Summary',
    `![[${summaryLinkTarget}]]`,
    '',
    '> [!abstract]- Raw Transcript',
    `> ![[${transcriptLinkTarget}]]`,
    '',
  ].join('\n');
}

function normalizeUtterance(u) {
  if (!u || typeof u !== 'object') return null;
  const speaker = typeof u.speaker === 'string' && u.speaker.trim() ? u.speaker.trim() : 'Speaker';
  const text = typeof u.text === 'string' ? u.text.trim() : '';
  const startMs = typeof u.startMs === 'number' && Number.isFinite(u.startMs) ? u.startMs : undefined;
  const endMs = typeof u.endMs === 'number' && Number.isFinite(u.endMs) ? u.endMs : undefined;
  let timestamp = typeof u.timestamp === 'string' ? u.timestamp.trim() : '';
  if (!timestamp && startMs !== undefined) {
    timestamp = formatLocalHms(startMs);
  }
  if (!timestamp) {
    timestamp = '00:00:00';
  }

  const normalized = {
    speaker,
    timestamp,
    text,
  };
  if (typeof u.id === 'string' && u.id) normalized.id = u.id;
  if (typeof u.avatar === 'string' && u.avatar) normalized.avatar = u.avatar;
  if (startMs !== undefined) normalized.startMs = startMs;
  if (endMs !== undefined) normalized.endMs = endMs;
  return normalized;
}

function renderTranscriptMarkdown({
  sessionId,
  meetingCode,
  title,
  startTime,
  lastUpdated,
  utterances,
}) {
  const speakers = [];
  const seenSpeakers = new Set();
  for (const u of utterances) {
    const sp = (u.speaker || 'Speaker').trim();
    if (!seenSpeakers.has(sp)) {
      seenSpeakers.add(sp);
      speakers.push(sp);
    }
  }

  const lines = [
    '---',
    `session_id: ${sessionId}`,
    `meeting_code: ${meetingCode}`,
    `title: ${yamlQuote(title)}`,
    `started_at: ${formatLocalIsoTimestamp(startTime)}`,
    `last_updated: ${formatLocalIsoTimestamp(lastUpdated)}`,
    `utterance_count: ${utterances.length}`,
  ];

  if (speakers.length === 0) {
    lines.push('speakers: []');
  } else {
    lines.push('speakers:');
    for (const sp of speakers) {
      lines.push(`  - ${yamlQuote(sp)}`);
    }
  }

  lines.push('---', '');

  if (utterances.length === 0) {
    lines.push('> *No transcript utterances recorded yet.*', '');
  } else {
    for (let i = 0; i < utterances.length; i += 1) {
      const u = utterances[i];
      const ts = u.timestamp || (typeof u.startMs === 'number' ? formatLocalHms(u.startMs) : '00:00:00');
      const sp = u.speaker || 'Speaker';
      const text = u.text || '';
      lines.push(`**[${ts}] ${sp}:** ${text}`);
      if (i < utterances.length - 1) {
        lines.push('');
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

function renderTranscriptJson({
  sessionId,
  meetingCode,
  title,
  startTime,
  lastUpdated,
  utterances,
}) {
  return `${JSON.stringify(
    {
      sessionId,
      meetingCode,
      title,
      startTime,
      lastUpdated,
      utterances,
    },
    null,
    2,
  )}\n`;
}

async function writeFileAtomic(targetPath, content) {
  const dir = path.dirname(targetPath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
    await fsp.rename(tmpPath, targetPath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

async function readFileIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

async function writeExclusiveNote(meetingsDirAbs, { startTime, safeTitle, meetingCode, content }) {
  const prefix = `${formatLocalDate(startTime)} ${formatLocalMinuteStamp(startTime)}`;
  const baseName = `${prefix} ${safeTitle}`;
  const safeCode = sanitizeTitleForFilename(meetingCode, 'call');

  const candidates = [`${baseName}.md`];
  if (safeCode && safeTitle.toLowerCase() !== safeCode.toLowerCase()) {
    candidates.push(`${baseName} (${safeCode}).md`);
  }
  for (let n = 2; n <= 99; n += 1) {
    candidates.push(`${baseName}-${n}.md`);
  }

  await fsp.mkdir(meetingsDirAbs, { recursive: true });

  for (const filename of candidates) {
    const absPath = path.join(meetingsDirAbs, filename);
    try {
      await fsp.writeFile(absPath, content, { flag: 'wx', encoding: 'utf8' });
      return absPath;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        continue;
      }
      throw err;
    }
  }

  throw new Error(`Unable to allocate unique meeting note filename for "${baseName}"`);
}

export async function defaultOpenExternal(uri) {
  const cmd =
    process.platform === 'darwin'
      ? '/usr/bin/open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', uri] : [uri];

  await new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
    });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export async function defaultSpawnHook({ command, env, cwd }) {
  const isWin = process.platform === 'win32';
  const shellBin = isWin ? process.env.ComSpec || 'cmd.exe' : '/bin/sh';
  const shellArgs = isWin ? ['/d', '/s', '/c', command] : ['-c', command];

  return await new Promise((resolve, reject) => {
    const child = spawn(shellBin, shellArgs, {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';

    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });

    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({ code, signal, stdout, stderr });
    });
  });
}

export class SinkValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SinkValidationError';
    this.statusCode = 400;
  }
}

export class SinkNotFoundError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SinkNotFoundError';
    this.statusCode = 404;
  }
}

export class SinkEngine {
  constructor({
    config,
    homeDir = os.homedir(),
    now = () => Date.now(),
    openExternal = defaultOpenExternal,
    spawnHook = defaultSpawnHook,
    logger = console,
  } = {}) {
    this.config = {
      ...DEFAULT_CONFIG,
      ...(config && typeof config === 'object' ? config : {}),
    };
    this.homeDir = homeDir;
    this.now = now;
    this.openExternal = openExternal;
    this.spawnHook = spawnHook;
    this.logger = logger;

    this.paths = null;
    this.stateFilePath = '';
    this.sessions = new Map();
    this._utteranceCache = new Map();
    this._initialized = false;
    this._initPromise = null;
    this._lockChain = Promise.resolve();
    this._runningHooks = new Map();
  }

  _withLock(fn) {
    const next = this._lockChain.then(fn, fn);
    this._lockChain = next.catch(() => {
      // Keep mutex chain alive across rejected operations
    });
    return next;
  }

  _ensurePaths() {
    if (!this.paths) {
      this.paths = resolveVaultPaths(this.config.vaultDir, {
        meetingsSubdir: this.config.meetingsSubdir,
        artifactsSubdir: this.config.artifactsSubdir,
        homeDir: this.homeDir,
      });
      this.stateFilePath = path.join(this.paths.artifactsDirAbs, '.state.json');
    }
    return this.paths;
  }

  getVaultDirDisplay() {
    if (this.paths) return this.paths.vaultDirDisplay;
    if (!this.config.vaultDir) return '';
    return contractHomePath(this.config.vaultDir, this.homeDir);
  }

  async init() {
    if (this._initialized) return;
    if (!this._initPromise) {
      this._initPromise = (async () => {
        const paths = this._ensurePaths();
        await fsp.mkdir(paths.meetingsDirAbs, { recursive: true });
        await fsp.mkdir(paths.artifactsDirAbs, { recursive: true });

        const raw = await readFileIfExists(this.stateFilePath);
        if (raw && raw.trim()) {
          const parsed = JSON.parse(raw);
          const sessionMap = parsed && typeof parsed === 'object' ? parsed.sessions : null;
          if (sessionMap && typeof sessionMap === 'object') {
            for (const [id, rec] of Object.entries(sessionMap)) {
              if (rec && typeof rec === 'object') {
                this.sessions.set(id, { ...rec });
              }
            }
          }
        }
        this._initialized = true;
      })();
    }
    try {
      await this._initPromise;
    } catch (err) {
      this._initPromise = null;
      throw err;
    }
  }

  async _persistState() {
    const payload = {
      version: 1,
      sessions: Object.fromEntries(this.sessions.entries()),
    };
    await writeFileAtomic(this.stateFilePath, `${JSON.stringify(payload, null, 2)}\n`);
  }

  _toSessionSummary(record) {
    return {
      sessionId: record.sessionId,
      meetingCode: record.meetingCode,
      title: record.title,
      status: record.status,
      startTime: record.startTime,
      syncedUpdatedAt: record.syncedUpdatedAt,
      lastSeenAt: record.lastSeenAt,
      graceDeadlineAt: record.graceDeadlineAt,
      utteranceCount: record.utteranceCount,
      titleHydrated: Boolean(record.titleHydrated),
      noteOpened: Boolean(record.noteOpened),
      noteRelPath: record.noteRelPath,
      transcriptRelPath: record.transcriptRelPath,
      summaryRelPath: record.summaryRelPath,
    };
  }

  _toDetailedSession(record) {
    return {
      ...this._toSessionSummary(record),
      noteAbsPath: record.noteAbsPath,
      transcriptMdAbsPath: record.transcriptMdAbsPath,
      transcriptJsonAbsPath: record.transcriptJsonAbsPath,
      summaryAbsPath: record.summaryAbsPath,
      hookRunning: this._runningHooks.has(record.sessionId),
      pendingRerun: Boolean(record.pendingRerun),
    };
  }

  _buildHookEnv(record) {
    const paths = this._ensurePaths();
    return {
      MEET_SESSION_ID: record.sessionId,
      MEET_CODE: record.meetingCode,
      MEET_TITLE: record.title,
      MEET_VAULT_DIR: paths.vaultDirAbs,
      MEET_OBSIDIAN_ROOT: paths.obsidianRootAbs,
      MEET_NOTE_PATH: record.noteAbsPath,
      MEET_TRANSCRIPT_PATH: record.transcriptMdAbsPath,
      MEET_TRANSCRIPT_JSON_PATH: record.transcriptJsonAbsPath,
      MEET_SUMMARY_PATH: record.summaryAbsPath,
    };
  }

  async _loadUtterancesForRecord(record) {
    if (this._utteranceCache.has(record.sessionId)) {
      return this._utteranceCache.get(record.sessionId);
    }
    const raw = await readFileIfExists(record.transcriptJsonAbsPath);
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.utterances)) {
          this._utteranceCache.set(record.sessionId, parsed.utterances);
          return parsed.utterances;
        }
      } catch {
        // Ignore corrupt transcript json cache and treat as empty
      }
    }
    return [];
  }

  async _writeTranscriptFiles(record, utterances) {
    const mdContent = renderTranscriptMarkdown({
      sessionId: record.sessionId,
      meetingCode: record.meetingCode,
      title: record.title,
      startTime: record.startTime,
      lastUpdated: record.syncedUpdatedAt,
      utterances,
    });
    const jsonContent = renderTranscriptJson({
      sessionId: record.sessionId,
      meetingCode: record.meetingCode,
      title: record.title,
      startTime: record.startTime,
      lastUpdated: record.syncedUpdatedAt,
      utterances,
    });
    await Promise.all([
      writeFileAtomic(record.transcriptMdAbsPath, mdContent),
      writeFileAtomic(record.transcriptJsonAbsPath, jsonContent),
    ]);
  }

  async _ensureSummaryArtifact(record) {
    try {
      await fsp.writeFile(record.summaryAbsPath, SUMMARY_IN_PROGRESS, {
        flag: 'wx',
        encoding: 'utf8',
      });
      record.summaryPlaceholderSha256 = sha256Hex(SUMMARY_IN_PROGRESS);
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        if (!record.summaryPlaceholderSha256) {
          const existing = await readFileIfExists(record.summaryAbsPath);
          if (existing === SUMMARY_IN_PROGRESS) {
            record.summaryPlaceholderSha256 = sha256Hex(SUMMARY_IN_PROGRESS);
          }
        }
      } else {
        throw err;
      }
    }
  }

  async _maybeUpdateSummaryNoHook(record) {
    if (this.config.onSessionEndCommand && this.config.onSessionEndCommand.trim()) {
      return;
    }
    if (!record.summaryPlaceholderSha256) {
      return;
    }
    const current = await readFileIfExists(record.summaryAbsPath);
    if (current !== null && sha256Hex(current) === record.summaryPlaceholderSha256) {
      await writeFileAtomic(record.summaryAbsPath, SUMMARY_NO_HOOK);
      record.summaryPlaceholderSha256 = sha256Hex(SUMMARY_NO_HOOK);
    }
  }

  async _isHumanNoteModified(record) {
    const current = await readFileIfExists(record.noteAbsPath);
    if (current === null) {
      return false;
    }
    return sha256Hex(current) !== record.stubSha256;
  }

  async _upsertSessionInternal(sessionId, payload = {}) {
    if (!isValidSessionId(sessionId)) {
      throw new SinkValidationError(`Invalid sessionId: "${sessionId}"`);
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new SinkValidationError('Session payload must be a JSON object');
    }

    const paths = this._ensurePaths();
    const currentNow = this.now();
    const existing = this.sessions.get(sessionId) || null;
    const inferred = inferCodeAndStartFromSessionId(sessionId, currentNow);

    const lifecycle =
      typeof payload.lifecycle === 'string' && payload.lifecycle.trim()
        ? payload.lifecycle.trim()
        : 'live';
    if (!VALID_LIFECYCLES.has(lifecycle)) {
      throw new SinkValidationError(`Invalid lifecycle "${lifecycle}"`);
    }

    const meetingCode =
      (typeof payload.meetingCode === 'string' && payload.meetingCode.trim()) ||
      existing?.meetingCode ||
      inferred.meetingCode;

    const startTime =
      typeof payload.startTime === 'number' && Number.isFinite(payload.startTime)
        ? payload.startTime
        : existing?.startTime || inferred.startTime;

    const syncedUpdatedAt =
      typeof payload.lastUpdated === 'number' && Number.isFinite(payload.lastUpdated)
        ? payload.lastUpdated
        : typeof payload.syncedUpdatedAt === 'number' && Number.isFinite(payload.syncedUpdatedAt)
          ? payload.syncedUpdatedAt
          : existing?.syncedUpdatedAt || currentNow;

    const rawTitle = typeof payload.title === 'string' ? payload.title : '';
    const cleanedTitle = cleanMeetingTitle(rawTitle, meetingCode);
    const hasIncomingRealTitle = cleanedTitle.length > 0;

    let utterances;
    let utterancesUpdated = false;
    if (Array.isArray(payload.utterances)) {
      utterances = payload.utterances.map(normalizeUtterance).filter(Boolean);
      this._utteranceCache.set(sessionId, utterances);
      utterancesUpdated = true;
    } else if (existing) {
      utterances = await this._loadUtterancesForRecord(existing);
    } else {
      utterances = [];
      this._utteranceCache.set(sessionId, utterances);
      utterancesUpdated = true;
    }

    let record = existing;
    let shouldWriteTranscript = utterancesUpdated;
    let pendingHooksToLaunch = [];

    if (!record) {
      const displayTitle = cleanedTitle || meetingCode || 'Google Meet';
      const safeTitle = sanitizeTitleForFilename(displayTitle, meetingCode);

      const transcriptMdAbsPath = path.join(paths.artifactsDirAbs, `${sessionId}-transcript.md`);
      const transcriptJsonAbsPath = path.join(paths.artifactsDirAbs, `${sessionId}-transcript.json`);
      const summaryAbsPath = path.join(paths.artifactsDirAbs, `${sessionId}-summary.md`);

      const transcriptLinkTarget = toVaultLinkTarget(paths.obsidianRootAbs, transcriptMdAbsPath);
      const summaryLinkTarget = toVaultLinkTarget(paths.obsidianRootAbs, summaryAbsPath);

      const noteContent = renderHumanNote({
        title: displayTitle,
        startTime,
        meetingCode,
        sessionId,
        transcriptLinkTarget,
        summaryLinkTarget,
      });

      const noteAbsPath = await writeExclusiveNote(paths.meetingsDirAbs, {
        startTime,
        safeTitle,
        meetingCode,
        content: noteContent,
      });

      record = {
        sessionId,
        meetingCode,
        title: displayTitle,
        startTime,
        syncedUpdatedAt,
        status: lifecycle === 'prejoin' ? 'prejoin' : lifecycle === 'backfill' ? 'ended' : 'live',
        lastSeenAt: lifecycle === 'live' || lifecycle === 'page_unload' ? currentNow : null,
        graceDeadlineAt: null,
        utteranceCount: utterances.length,
        titleHydrated: false,
        hasGenericNoteTitle: !hasIncomingRealTitle,
        noteOpened: false,
        noteRenameBlocked: false,
        endedCycleHandled: false,
        pendingRerun: false,
        pendingManualRerun: false,
        pendingRerunCmd: '',
        stubSha256: sha256Hex(noteContent),
        summaryPlaceholderSha256: '',
        noteAbsPath,
        noteRelPath: toPosixRelPath(paths.obsidianRootAbs, noteAbsPath),
        transcriptMdAbsPath,
        transcriptRelPath: toPosixRelPath(paths.obsidianRootAbs, transcriptMdAbsPath),
        transcriptJsonAbsPath,
        summaryAbsPath,
        summaryRelPath: toPosixRelPath(paths.obsidianRootAbs, summaryAbsPath),
      };

      await this._ensureSummaryArtifact(record);
      shouldWriteTranscript = true;
      this.sessions.set(sessionId, record);
    } else {
      const prevTitle = record.title;
      const prevSyncedAt = record.syncedUpdatedAt;

      record.meetingCode = meetingCode;
      record.syncedUpdatedAt = syncedUpdatedAt;
      if (utterancesUpdated) {
        record.utteranceCount = utterances.length;
      }

      if (hasIncomingRealTitle) {
        // Attempt title hydration rename at most once when upgrading from generic/code fallback
        if (
          !record.titleHydrated &&
          !record.noteOpened &&
          !record.noteRenameBlocked &&
          record.hasGenericNoteTitle
        ) {
          const currentDisk = await readFileIfExists(record.noteAbsPath);
          if (currentDisk !== null && sha256Hex(currentDisk) === record.stubSha256) {
            const transcriptLinkTarget = toVaultLinkTarget(
              paths.obsidianRootAbs,
              record.transcriptMdAbsPath,
            );
            const summaryLinkTarget = toVaultLinkTarget(
              paths.obsidianRootAbs,
              record.summaryAbsPath,
            );
            const updatedNoteContent = renderHumanNote({
              title: cleanedTitle,
              startTime: record.startTime,
              meetingCode: record.meetingCode,
              sessionId: record.sessionId,
              transcriptLinkTarget,
              summaryLinkTarget,
            });
            const newSafeTitle = sanitizeTitleForFilename(cleanedTitle, record.meetingCode);
            const newNoteAbsPath = await writeExclusiveNote(paths.meetingsDirAbs, {
              startTime: record.startTime,
              safeTitle: newSafeTitle,
              meetingCode: record.meetingCode,
              content: updatedNoteContent,
            });
            const oldNoteAbsPath = record.noteAbsPath;
            if (newNoteAbsPath !== oldNoteAbsPath) {
              try {
                await fsp.unlink(oldNoteAbsPath);
              } catch (err) {
                if (!err || err.code !== 'ENOENT') {
                  throw err;
                }
              }
            }
            record.noteAbsPath = newNoteAbsPath;
            record.noteRelPath = toPosixRelPath(paths.obsidianRootAbs, newNoteAbsPath);
            record.stubSha256 = sha256Hex(updatedNoteContent);
            record.titleHydrated = true;
            record.hasGenericNoteTitle = false;
          } else {
            record.noteRenameBlocked = true;
          }
        }
        record.title = cleanedTitle;
      }

      if (record.title !== prevTitle || record.syncedUpdatedAt !== prevSyncedAt) {
        shouldWriteTranscript = true;
      }

      await this._ensureSummaryArtifact(record);
    }

    // Apply lifecycle state transitions
    if (lifecycle === 'prejoin') {
      if (record.status !== 'live' && record.status !== 'grace' && record.status !== 'ended') {
        record.status = 'prejoin';
      }
    } else if (lifecycle === 'live') {
      if (record.status === 'ended') {
        record.endedCycleHandled = false;
      }
      record.status = 'live';
      record.lastSeenAt = currentNow;
      record.graceDeadlineAt = null;
    } else if (lifecycle === 'page_unload') {
      if (record.status === 'live') {
        record.lastSeenAt = currentNow;
      }
    } else if (lifecycle === 'left_call') {
      if (record.status === 'live') {
        if (this.config.graceSeconds <= 0) {
          const hookJob = await this._finalizeSessionInternal(record);
          if (hookJob) pendingHooksToLaunch.push(hookJob);
        } else {
          record.status = 'grace';
          record.graceDeadlineAt = currentNow + this.config.graceSeconds * 1000;
        }
      }
    } else if (lifecycle === 'backfill') {
      if (record.status !== 'live' && record.status !== 'grace') {
        record.status = 'ended';
        record.graceDeadlineAt = null;
        if (!record.endedCycleHandled) {
          if (this.config.runHookOnBackfill) {
            const hookJob = await this._finalizeSessionInternal(record);
            if (hookJob) pendingHooksToLaunch.push(hookJob);
          } else {
            record.endedCycleHandled = true;
            await this._maybeUpdateSummaryNoHook(record);
          }
        }
      }
    }

    if (shouldWriteTranscript) {
      await this._writeTranscriptFiles(record, utterances);
    }

    await this._persistState();
    return { record, pendingHooksToLaunch };
  }

  async _finalizeSessionInternal(record) {
    record.status = 'ended';
    record.graceDeadlineAt = null;

    await this._maybeUpdateSummaryNoHook(record);

    if (record.endedCycleHandled) {
      return null;
    }

    record.endedCycleHandled = true;

    const cmd = (this.config.onSessionEndCommand || '').trim();
    if (!cmd) {
      return null;
    }

    const noteModified = await this._isHumanNoteModified(record);
    const hasContent = (record.utteranceCount || 0) > 0 || noteModified;
    if (!hasContent) {
      return null;
    }

    if (this._runningHooks.has(record.sessionId)) {
      record.pendingRerun = true;
      record.pendingRerunCmd = cmd;
      return null;
    }

    return this._prepareHookLaunch(record, cmd);
  }

  _prepareHookLaunch(record, cmd) {
    const paths = this._ensurePaths();
    return {
      sessionId: record.sessionId,
      command: cmd,
      env: this._buildHookEnv(record),
      cwd: paths.vaultDirAbs,
    };
  }

  _launchHookDetached(hookJob) {
    if (!hookJob) return null;
    const { sessionId, command, env, cwd } = hookJob;

    const runPromise = (async () => {
      try {
        const result = await this.spawnHook({ command, env, cwd, sessionId });
        if (result && typeof result.code === 'number' && result.code !== 0) {
          this.logger.warn?.(
            `[meet-sink] Session hook exited with code ${result.code} for ${sessionId}`,
          );
        }
        return result;
      } catch (err) {
        this.logger.warn?.(
          `[meet-sink] Session hook failed for ${sessionId}: ${err?.message || err}`,
        );
        return { code: 1, error: err };
      } finally {
        let nextJob = null;
        await this._withLock(async () => {
          this._runningHooks.delete(sessionId);
          const rec = this.sessions.get(sessionId);
          if (
            rec &&
            (rec.pendingManualRerun || (rec.status === 'ended' && rec.pendingRerun))
          ) {
            const rerunCmd = (rec.pendingRerunCmd || this.config.onSessionEndCommand || '').trim();
            rec.pendingRerun = false;
            rec.pendingManualRerun = false;
            rec.pendingRerunCmd = '';
            await this._persistState();
            if (rerunCmd) {
              nextJob = this._prepareHookLaunch(rec, rerunCmd);
            }
          }
        });
        if (nextJob) {
          this._launchHookDetached(nextJob);
        }
      }
    })();

    this._runningHooks.set(sessionId, runPromise);
    return runPromise;
  }

  async upsertSession(sessionId, payload = {}) {
    await this.init();
    const { record, pendingHooksToLaunch } = await this._withLock(() =>
      this._upsertSessionInternal(sessionId, payload),
    );
    for (const job of pendingHooksToLaunch) {
      this._launchHookDetached(job);
    }
    return this._toSessionSummary(record);
  }

  async openSessionNote(sessionId, payload) {
    await this.init();
    const { record, pendingHooksToLaunch } = await this._withLock(async () => {
      let current = this.sessions.get(sessionId) || null;
      let hooks = [];
      const hasPayload =
        payload && typeof payload === 'object' && !Array.isArray(payload) && Object.keys(payload).length > 0;

      if (hasPayload) {
        const res = await this._upsertSessionInternal(sessionId, payload);
        current = res.record;
        hooks = res.pendingHooksToLaunch;
      } else if (!current) {
        throw new SinkNotFoundError(`Session not found: ${sessionId}`);
      }

      current.noteOpened = true;
      await this._persistState();
      return { record: current, pendingHooksToLaunch: hooks };
    });

    for (const job of pendingHooksToLaunch) {
      this._launchHookDetached(job);
    }

    const obsidianUri = `obsidian://open?path=${encodeURIComponent(record.noteAbsPath)}`;
    await this.openExternal(obsidianUri);

    return {
      opened: true,
      obsidianUri,
      session: this._toSessionSummary(record),
    };
  }

  async tick() {
    await this.init();
    const { finalizedIds, pendingHooksToLaunch } = await this._withLock(async () => {
      const currentNow = this.now();
      const timeoutMs = this.config.heartbeatTimeoutSeconds * 1000;
      const finalized = [];
      const hooks = [];

      for (const record of this.sessions.values()) {
        if (
          record.status === 'live' &&
          typeof record.lastSeenAt === 'number' &&
          currentNow - record.lastSeenAt >= timeoutMs
        ) {
          const job = await this._finalizeSessionInternal(record);
          if (job) hooks.push(job);
          finalized.push(record.sessionId);
        } else if (
          record.status === 'grace' &&
          typeof record.graceDeadlineAt === 'number' &&
          currentNow >= record.graceDeadlineAt
        ) {
          const job = await this._finalizeSessionInternal(record);
          if (job) hooks.push(job);
          finalized.push(record.sessionId);
        }
      }

      if (finalized.length > 0) {
        await this._persistState();
      }

      return { finalizedIds: finalized, pendingHooksToLaunch: hooks };
    });

    for (const job of pendingHooksToLaunch) {
      this._launchHookDetached(job);
    }

    return finalizedIds;
  }

  async runSessionHook(sessionId, { cmd, dryRun = false, wait = false } = {}) {
    await this.init();
    if (!isValidSessionId(sessionId)) {
      throw new SinkValidationError(`Invalid sessionId: "${sessionId}"`);
    }

    const plan = await this._withLock(async () => {
      const record = this.sessions.get(sessionId);
      if (!record) {
        throw new SinkNotFoundError(`Session not found: ${sessionId}`);
      }

      const command = (typeof cmd === 'string' ? cmd : this.config.onSessionEndCommand || '').trim();

      if (dryRun) {
        return {
          status: 'dry_run',
          result: {
            ok: true,
            triggered: false,
            queued: false,
            dryRun: true,
            command,
            env: this._buildHookEnv(record),
            reason: command ? 'dry_run' : 'dry_run_no_command',
          },
        };
      }

      if (!command) {
        return {
          status: 'no_command',
          result: {
            ok: true,
            triggered: false,
            queued: false,
            reason: 'no_command_configured',
          },
        };
      }

      if (this._runningHooks.has(sessionId)) {
        record.pendingRerun = true;
        record.pendingManualRerun = true;
        record.pendingRerunCmd = command;
        await this._persistState();
        return {
          status: 'queued',
          result: {
            ok: true,
            triggered: false,
            queued: true,
            reason: 'queued_after_inflight_hook',
          },
        };
      }

      return {
        status: 'launch',
        hookJob: this._prepareHookLaunch(record, command),
      };
    });

    if (plan.status !== 'launch') {
      return plan.result;
    }

    const runPromise = this._launchHookDetached(plan.hookJob);
    if (wait && runPromise) {
      const execResult = await runPromise;
      return {
        ok: true,
        triggered: true,
        queued: false,
        reason: 'completed',
        exitCode: execResult?.code ?? 0,
        signal: execResult?.signal ?? null,
        stdout: execResult?.stdout ?? '',
        stderr: execResult?.stderr ?? '',
      };
    }

    return {
      ok: true,
      triggered: true,
      queued: false,
      reason: 'triggered',
    };
  }

  async waitForHooks() {
    while (this._runningHooks.size > 0) {
      await Promise.allSettled(this._runningHooks.values());
    }
  }

  async listSessions() {
    await this.init();
    const list = Array.from(this.sessions.values()).map((r) => this._toDetailedSession(r));
    list.sort((a, b) => (b.syncedUpdatedAt || b.startTime || 0) - (a.syncedUpdatedAt || a.startTime || 0));
    return list;
  }

  async getSession(sessionId) {
    await this.init();
    const rec = this.sessions.get(sessionId);
    return rec ? this._toDetailedSession(rec) : null;
  }

  async getStats() {
    await this.init();
    let activeSessions = 0;
    for (const rec of this.sessions.values()) {
      if (rec.status === 'live' || rec.status === 'grace') {
        activeSessions += 1;
      }
    }
    return {
      activeSessions,
      totalSessions: this.sessions.size,
      vaultDir: this.getVaultDirDisplay(),
    };
  }
}
