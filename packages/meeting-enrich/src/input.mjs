import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export function formatUtteranceId(index) {
  if (!Number.isInteger(index) || index < 0) {
    throw new Error(`Invalid utterance index: ${index}`);
  }
  return `u${String(index + 1).padStart(3, '0')}`;
}

export function formatLocalHms(ms) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${min}:${ss}`;
}

export function computeUtterancesSha256(utterances) {
  const canonical = utterances
    .map((u) => `${u.utteranceId}\t${u.timestamp}\t${u.speaker}\t${u.text}`)
    .join('\n');
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

function parseHmsSeconds(hms) {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(hms);
  if (!m) return null;
  const hh = Number(m[1]);
  const min = Number(m[2]);
  const ss = Number(m[3]);
  if (hh > 23 || min > 59 || ss > 59) return null;
  return hh * 3600 + min * 60 + ss;
}

function circularSecondsDiff(a, b) {
  const diff = Math.abs(a - b);
  return Math.min(diff, 86400 - diff);
}

function resolveUtteranceTimestamp(rawTimestamp, startMs, endMs) {
  const timestamp = typeof rawTimestamp === 'string' ? rawTimestamp.trim() : '';
  const hasFiniteStart = typeof startMs === 'number' && Number.isFinite(startMs);
  const hasPositiveIntStart = Number.isInteger(startMs) && startMs > 0;

  if (!timestamp) {
    return hasFiniteStart ? formatLocalHms(startMs) : '00:00:00';
  }

  if (
    hasPositiveIntStart &&
    typeof endMs === 'number' &&
    Number.isFinite(endMs) &&
    endMs - startMs > 15_000
  ) {
    const startHms = formatLocalHms(startMs);
    const endHms = formatLocalHms(endMs);
    if (timestamp !== startHms) {
      if (timestamp === endHms) {
        return startHms;
      }
      const tsSec = parseHmsSeconds(timestamp);
      const startSec = parseHmsSeconds(startHms);
      const endSec = parseHmsSeconds(endHms);
      if (
        tsSec !== null &&
        startSec !== null &&
        endSec !== null &&
        circularSecondsDiff(tsSec, endSec) <= 2 &&
        circularSecondsDiff(tsSec, startSec) > 2
      ) {
        return startHms;
      }
    }
  }

  return timestamp;
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * Normalize transcript JSON from:
 * - meet-sink JSON ({ sessionId, title, startTime, utterances })
 * - meet-transcript.user.js export JSON ({ meetingTitle, meetingCode, generatedAt, utterances })
 * - bare { utterances }
 */
export function normalizeTranscriptInput(
  rawInput,
  { fallbackTitle = 'Untitled Meeting', fallbackSessionId = '' } = {},
) {
  let obj = rawInput;
  if (typeof rawInput === 'string') {
    if (!rawInput.trim()) {
      throw new Error('Transcript input is empty; expected a JSON object with an "utterances" array.');
    }
    try {
      obj = JSON.parse(rawInput);
    } catch (err) {
      throw new Error(`Invalid transcript JSON: ${err.message}`, { cause: err });
    }
  }

  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(
      'Invalid transcript input: expected a JSON object containing an "utterances" array.',
    );
  }

  if (!Array.isArray(obj.utterances)) {
    throw new Error(
      'Invalid transcript input: missing required "utterances" array (expected meet-sink JSON, meet-transcript.user.js export JSON, or { utterances: [...] }).',
    );
  }

  let sourceFormat = 'bare';
  if (typeof obj.sessionId === 'string' && obj.sessionId.trim()) {
    sourceFormat = 'meet-sink';
  } else if (
    typeof obj.meetingTitle === 'string' ||
    typeof obj.generatedAt === 'string' ||
    typeof obj.meetingCode === 'string'
  ) {
    sourceFormat = 'userscript-export';
  }

  const utterances = obj.utterances.map((raw, i) => {
    const utteranceId = formatUtteranceId(i);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(
        `Invalid utterance at index ${i} (${utteranceId}): expected an object with a "text" field.`,
      );
    }
    if (typeof raw.text !== 'string') {
      throw new Error(
        `Invalid utterance at index ${i} (${utteranceId}): missing string "text" field.`,
      );
    }

    const startMs =
      typeof raw.startMs === 'number' && Number.isFinite(raw.startMs) ? raw.startMs : null;
    const endMs =
      typeof raw.endMs === 'number' && Number.isFinite(raw.endMs) ? raw.endMs : null;
    const speaker =
      typeof raw.speaker === 'string' && raw.speaker.trim() ? raw.speaker.trim() : 'Speaker';
    const timestamp = resolveUtteranceTimestamp(raw.timestamp, startMs, endMs);

    return {
      index: i,
      utteranceId,
      id: typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null,
      speaker,
      timestamp,
      text: raw.text.trim(),
      startMs,
      endMs,
    };
  });

  const speakers = [];
  const seenSpeakers = new Set();
  for (const u of utterances) {
    if (!seenSpeakers.has(u.speaker)) {
      seenSpeakers.add(u.speaker);
      speakers.push(u.speaker);
    }
  }

  const meetingCode = typeof obj.meetingCode === 'string' ? obj.meetingCode.trim() : '';
  const generatedAt =
    typeof obj.generatedAt === 'string' && obj.generatedAt.trim() ? obj.generatedAt.trim() : null;
  const startTime =
    parseTimestampMs(obj.startTime) ??
    parseTimestampMs(generatedAt) ??
    parseTimestampMs(obj.date);
  const lastUpdated = parseTimestampMs(obj.lastUpdated) ?? startTime;

  const title =
    (typeof obj.title === 'string' && obj.title.trim()) ||
    (typeof obj.meetingTitle === 'string' && obj.meetingTitle.trim()) ||
    (meetingCode ? `Meet - ${meetingCode}` : '') ||
    fallbackTitle;

  const sessionId =
    (typeof obj.sessionId === 'string' && obj.sessionId.trim()) ||
    (typeof fallbackSessionId === 'string' && fallbackSessionId.trim()) ||
    (meetingCode && startTime !== null ? `${meetingCode}_${startTime}` : meetingCode || 'session');

  return {
    sourceFormat,
    sessionId,
    meetingCode,
    title,
    startTime,
    lastUpdated,
    generatedAt,
    speakers,
    utterances,
    utterancesSha256: computeUtterancesSha256(utterances),
  };
}

async function readStreamUtf8(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function readTranscriptInput(
  sourcePath = '-',
  { stdin = process.stdin, ...options } = {},
) {
  const raw =
    !sourcePath || sourcePath === '-'
      ? await readStreamUtf8(stdin)
      : await fsp.readFile(sourcePath, 'utf8');
  return normalizeTranscriptInput(raw, options);
}

export function formatCitationTimestamp(timestamp, startMs = null) {
  let ts = typeof timestamp === 'string' ? timestamp.trim() : '';
  if (!ts && typeof startMs === 'number' && Number.isFinite(startMs)) {
    ts = formatLocalHms(startMs);
  }
  if (!ts) return '00:00';
  if (/^\d{2}:\d{2}:00$/.test(ts)) {
    return ts.slice(0, 5);
  }
  return ts;
}

/**
 * Format an utterance citation as a vault-relative Obsidian wikilink when vault
 * context is available (`--citation-style obsidian` / `auto`), or degrade cleanly
 * to `[HH:MM ^u###]` in standalone mode.
 */
export function formatUtteranceCitation(
  utteranceOrId,
  {
    timestamp,
    startMs = null,
    citationStyle = 'auto',
    sessionId = '',
    obsidianRoot = '',
    artifactsDir = '',
    transcriptPath = '',
    relTranscriptTarget = '',
  } = {},
) {
  const utteranceId =
    typeof utteranceOrId === 'string'
      ? utteranceOrId.trim()
      : String(utteranceOrId?.utteranceId || '').trim();
  if (!utteranceId) {
    throw new Error('formatUtteranceCitation requires an utteranceId');
  }

  const tsLabel = formatCitationTimestamp(
    timestamp ?? (typeof utteranceOrId === 'object' ? utteranceOrId?.timestamp : ''),
    startMs ?? (typeof utteranceOrId === 'object' ? utteranceOrId?.startMs : null),
  );

  if (citationStyle !== 'standalone') {
    let target = typeof relTranscriptTarget === 'string' ? relTranscriptTarget.trim() : '';
    if (!target && obsidianRoot) {
      const rootAbs = path.resolve(obsidianRoot);
      const targetAbs = transcriptPath
        ? path.resolve(transcriptPath)
        : artifactsDir && sessionId
          ? path.resolve(artifactsDir, `${sessionId}-transcript.md`)
          : '';
      if (targetAbs) {
        const rel = path.relative(rootAbs, targetAbs).split(path.sep).join('/');
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          target = rel.endsWith('.md') ? rel.slice(0, -3) : rel;
        }
      }
    }
    if (target) {
      return `[[${target}#^${utteranceId}|${tsLabel}]]`;
    }
  }

  return `[${tsLabel} ^${utteranceId}]`;
}
