import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export const CANONICAL_STAGES = Object.freeze([
  'calendar',
  'glossary',
  'minutes',
  'link',
  'summarize',
]);

const VALID_STAGE_SET = new Set(CANONICAL_STAGES);

function parseTruthyEnv(value) {
  if (typeof value !== 'string') return false;
  const norm = value.trim().toLowerCase();
  return norm === '1' || norm === 'true' || norm === 'yes';
}

export function parseStagesList(rawStages) {
  if (rawStages === undefined || rawStages === null || rawStages === '') {
    return [...CANONICAL_STAGES];
  }

  const tokens = Array.isArray(rawStages)
    ? rawStages.flatMap((s) => String(s || '').split(','))
    : String(rawStages).split(',');

  const requested = new Set();
  for (const tok of tokens) {
    const trimmed = tok.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed === 'all') {
      return [...CANONICAL_STAGES];
    }
    if (!VALID_STAGE_SET.has(trimmed)) {
      throw new Error(
        `Invalid stage "${tok.trim()}". Expected one of: ${CANONICAL_STAGES.join(', ')}`,
      );
    }
    requested.add(trimmed);
  }

  if (requested.size === 0) {
    throw new Error('At least one stage must be specified.');
  }

  // Preserve canonical DAG topological order
  return CANONICAL_STAGES.filter((s) => requested.has(s));
}

export function parseMeetEnvironment(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : {};
  const str = (key) => (typeof safeEnv[key] === 'string' ? safeEnv[key].trim() : '');

  return {
    sessionId: str('MEET_SESSION_ID'),
    meetingCode: str('MEET_CODE'),
    title: str('MEET_TITLE'),
    vaultDir: str('MEET_VAULT_DIR'),
    obsidianRoot: str('MEET_OBSIDIAN_ROOT'),
    artifactsDir: str('MEET_ARTIFACTS_DIR'),
    notePath: str('MEET_NOTE_PATH'),
    transcriptPath: str('MEET_TRANSCRIPT_PATH'),
    transcriptJsonPath: str('MEET_TRANSCRIPT_JSON_PATH'),
    summaryPath: str('MEET_SUMMARY_PATH'),
    minutesPath: str('MEET_MINUTES_PATH'),
    minutesJsonPath: str('MEET_MINUTES_JSON_PATH'),
    linksJsonPath: str('MEET_LINKS_JSON_PATH'),
    enrichStagesRaw: str('MEET_ENRICH_STAGES'),
    enrichStages: str('MEET_ENRICH_STAGES') ? parseStagesList(str('MEET_ENRICH_STAGES')) : null,
    preset: str('MEET_ENRICH_PRESET'),
    instructions: typeof safeEnv.MEET_ENRICH_INSTRUCTIONS === 'string'
      ? safeEnv.MEET_ENRICH_INSTRUCTIONS.trim()
      : '',
    minutesModel: str('MEET_ENRICH_MINUTES_MODEL'),
    summarizeModel: str('MEET_ENRICH_SUMMARIZE_MODEL'),
    chatter: str('MEET_ENRICH_CHATTER'),
    noLink: parseTruthyEnv(safeEnv.MEET_ENRICH_NO_LINK),
    allowOverwriteEdited: parseTruthyEnv(safeEnv.MEET_ENRICH_ALLOW_OVERWRITE_EDITED),
  };
}

function isDirectorySync(targetPath) {
  try {
    return fs.statSync(targetPath).isDirectory();
  } catch {
    return false;
  }
}

export function resolveObsidianRoot(vaultDir = '', explicitRoot = '') {
  if (typeof explicitRoot === 'string' && explicitRoot.trim()) {
    return path.resolve(explicitRoot.trim());
  }
  if (!vaultDir) return '';
  const start = path.resolve(vaultDir);
  let cursor = start;
  while (true) {
    if (isDirectorySync(path.join(cursor, '.obsidian'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return start;
}

/**
 * Scan `<meetingsDir>/*.md` for a frontmatter `session_id: <sessionId>` match
 * without ever reading `meet-sink`'s `.state.json`.
 */
export async function findParentNotePath({ meetingsDir, sessionId } = {}) {
  if (!meetingsDir || !sessionId) return '';
  let entries;
  try {
    entries = await fsp.readdir(meetingsDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') return '';
    throw err;
  }

  const escapedId = sessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const sidRe = new RegExp(`^session_id:\\s*["']?${escapedId}["']?\\s*$`, 'm');

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    const candidatePath = path.join(meetingsDir, entry.name);
    try {
      const content = await fsp.readFile(candidatePath, 'utf8');
      if (!content.startsWith('---')) continue;
      const fmEnd = content.indexOf('\n---', 3);
      if (fmEnd === -1) continue;
      const frontmatter = content.slice(0, fmEnd + 4);
      if (sidRe.test(frontmatter)) {
        return candidatePath;
      }
    } catch {
      // Ignore unreadable candidate file
    }
  }

  return '';
}

export async function resolveSessionPaths({
  sessionId = '',
  vaultDir = '',
  obsidianRoot = '',
  artifactsDir = '',
  meetingsDir = '',
  notePath = '',
  transcriptMdPath = '',
  transcriptJsonPath = '',
  summaryPath = '',
  minutesMdPath = '',
  minutesJsonPath = '',
  linksJsonPath = '',
  calendarJsonPath = '',
  glossaryJsonPath = '',
  env = process.env,
  config = null,
} = {}) {
  const meetEnv = parseMeetEnvironment(env);

  const effectiveSessionId = sessionId || meetEnv.sessionId;
  const effectiveVaultDir =
    (vaultDir ? path.resolve(vaultDir) : '') ||
    (meetEnv.vaultDir ? path.resolve(meetEnv.vaultDir) : '') ||
    (config?.vaultDir ? path.resolve(config.vaultDir) : '');

  const useConfigSubdirs =
    Boolean(effectiveVaultDir) &&
    Boolean(config?.vaultDir) &&
    effectiveVaultDir === path.resolve(config.vaultDir);
  const defaultArtifactsSubdir =
    useConfigSubdirs && config?.artifactsSubdir
      ? config.artifactsSubdir
      : path.join('Meetings', '_artifacts');
  const defaultMeetingsSubdir =
    useConfigSubdirs && config?.meetingsSubdir ? config.meetingsSubdir : 'Meetings';

  const effectiveArtifactsDir =
    (artifactsDir ? path.resolve(artifactsDir) : '') ||
    (meetEnv.artifactsDir ? path.resolve(meetEnv.artifactsDir) : '') ||
    (transcriptJsonPath ? path.dirname(path.resolve(transcriptJsonPath)) : '') ||
    (meetEnv.transcriptJsonPath ? path.dirname(path.resolve(meetEnv.transcriptJsonPath)) : '') ||
    (effectiveVaultDir ? path.resolve(effectiveVaultDir, defaultArtifactsSubdir) : '');

  const effectiveMeetingsDir =
    (meetingsDir ? path.resolve(meetingsDir) : '') ||
    (effectiveVaultDir ? path.resolve(effectiveVaultDir, defaultMeetingsSubdir) : '') ||
    (effectiveArtifactsDir ? path.dirname(effectiveArtifactsDir) : '');

  const effectiveObsidianRoot = resolveObsidianRoot(
    effectiveVaultDir || effectiveMeetingsDir,
    obsidianRoot || meetEnv.obsidianRoot,
  );

  const tJson =
    (transcriptJsonPath ? path.resolve(transcriptJsonPath) : '') ||
    (meetEnv.transcriptJsonPath ? path.resolve(meetEnv.transcriptJsonPath) : '') ||
    (effectiveArtifactsDir && effectiveSessionId
      ? path.join(effectiveArtifactsDir, `${effectiveSessionId}-transcript.json`)
      : '');

  let resolvedSessionId = effectiveSessionId;
  if (!resolvedSessionId && tJson) {
    const base = path.basename(tJson);
    const m = /^(.+)-transcript\.json$/.exec(base);
    if (m) resolvedSessionId = m[1];
  }

  const baseDir = effectiveArtifactsDir || (tJson ? path.dirname(tJson) : '');
  const sid = resolvedSessionId || 'session';

  const tMd =
    (transcriptMdPath ? path.resolve(transcriptMdPath) : '') ||
    (meetEnv.transcriptPath ? path.resolve(meetEnv.transcriptPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-transcript.md`) : '');

  const sumMd =
    (summaryPath ? path.resolve(summaryPath) : '') ||
    (meetEnv.summaryPath ? path.resolve(meetEnv.summaryPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-summary.md`) : '');

  const minMd =
    (minutesMdPath ? path.resolve(minutesMdPath) : '') ||
    (meetEnv.minutesPath ? path.resolve(meetEnv.minutesPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-minutes.md`) : '');

  const minJson =
    (minutesJsonPath ? path.resolve(minutesJsonPath) : '') ||
    (meetEnv.minutesJsonPath ? path.resolve(meetEnv.minutesJsonPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-minutes.json`) : '');

  const lnkJson =
    (linksJsonPath ? path.resolve(linksJsonPath) : '') ||
    (meetEnv.linksJsonPath ? path.resolve(meetEnv.linksJsonPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-links.json`) : '');

  const calJson =
    (calendarJsonPath ? path.resolve(calendarJsonPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-calendar.json`) : '');

  const glsJson =
    (glossaryJsonPath ? path.resolve(glossaryJsonPath) : '') ||
    (baseDir ? path.join(baseDir, `${sid}-glossary.json`) : '');

  let resolvedNotePath =
    (notePath ? path.resolve(notePath) : '') ||
    (meetEnv.notePath ? path.resolve(meetEnv.notePath) : '');

  if (!resolvedNotePath && effectiveMeetingsDir && resolvedSessionId) {
    resolvedNotePath = await findParentNotePath({
      meetingsDir: effectiveMeetingsDir,
      sessionId: resolvedSessionId,
    });
  }

  const enrichDir = baseDir ? path.join(baseDir, '.enrich') : '';
  const enrichStatePath = enrichDir ? path.join(enrichDir, `${sid}.json`) : '';
  const candidateSummaryPath = enrichDir ? path.join(enrichDir, `${sid}-candidate-summary.md`) : '';

  return {
    sessionId: resolvedSessionId,
    vaultDir: effectiveVaultDir,
    obsidianRoot: effectiveObsidianRoot,
    meetingsDir: effectiveMeetingsDir,
    artifactsDir: baseDir,
    notePath: resolvedNotePath,
    transcriptJsonPath: tJson,
    transcriptMdPath: tMd,
    summaryPath: sumMd,
    minutesMdPath: minMd,
    minutesJsonPath: minJson,
    linksJsonPath: lnkJson,
    calendarJsonPath: calJson,
    glossaryJsonPath: glsJson,
    enrichDir,
    enrichStatePath,
    candidateSummaryPath,
    meetEnv,
  };
}
