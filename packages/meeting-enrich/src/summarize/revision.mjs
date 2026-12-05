import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

export const SUMMARY_IN_PROGRESS =
  '> *Call in progress — summary will be generated when the meeting ends.*\n';

export const SUMMARY_NO_HOOK =
  '> *Call ended — no post-call summary hook configured yet.*\n';

export const SUMMARY_TOO_BRIEF =
  '> *Call ended — transcript too brief for automatic summary.*\n';

const SUMMARY_IN_PROGRESS_SHA = crypto
  .createHash('sha256')
  .update(SUMMARY_IN_PROGRESS, 'utf8')
  .digest('hex');

const SUMMARY_NO_HOOK_SHA = crypto
  .createHash('sha256')
  .update(SUMMARY_NO_HOOK, 'utf8')
  .digest('hex');

const SUMMARY_TOO_BRIEF_SHA = crypto
  .createHash('sha256')
  .update(SUMMARY_TOO_BRIEF, 'utf8')
  .digest('hex');

export function sha256Hex(content) {
  return crypto.createHash('sha256').update(String(content ?? ''), 'utf8').digest('hex');
}

export function formatRevisionTimestamp(ms = Date.now()) {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

export async function writeFileAtomic(targetPath, content) {
  const absPath = path.resolve(targetPath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
    await fsp.rename(tmpPath, absPath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
  return absPath;
}

export async function readFileIfExists(filePath) {
  if (!filePath) return null;
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function readEnrichStateFile(enrichStatePath) {
  const raw = await readFileIfExists(enrichStatePath);
  if (!raw || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export async function writeEnrichStateAtomic(enrichStatePath, state) {
  return await writeFileAtomic(enrichStatePath, `${JSON.stringify(state, null, 2)}\n`);
}

export function resolveEnrichArtifactLayout({ sessionId, summaryPath, artifactsDir = '' } = {}) {
  const resolvedSummaryPath = summaryPath ? path.resolve(summaryPath) : '';
  const resolvedArtifactsDir = artifactsDir
    ? path.resolve(artifactsDir)
    : resolvedSummaryPath
      ? path.dirname(resolvedSummaryPath)
      : '';
  const enrichDir = resolvedArtifactsDir ? path.join(resolvedArtifactsDir, '.enrich') : '';
  const enrichStatePath =
    enrichDir && sessionId ? path.join(enrichDir, `${sessionId}.json`) : '';
  const candidateSummaryPath =
    enrichDir && sessionId ? path.join(enrichDir, `${sessionId}-candidate-summary.md`) : '';
  const revisionsDir = resolvedArtifactsDir ? path.join(resolvedArtifactsDir, 'revisions') : '';

  return {
    summaryPath: resolvedSummaryPath,
    artifactsDir: resolvedArtifactsDir,
    enrichDir,
    enrichStatePath,
    candidateSummaryPath,
    revisionsDir,
  };
}

/**
 * Classify `-summary.md` relative to placeholders, whitespace, and
 * `.enrich/<sessionId>.json`'s `lastGeneratedSummarySha256`.
 */
export function classifySummaryFile(currentContent, enrichState = null) {
  if (currentContent === null || currentContent === undefined) {
    return 'missing';
  }
  const trimmed = currentContent.trim();
  if (!trimmed) {
    return 'empty';
  }

  const currentSha = sha256Hex(currentContent);
  if (
    currentSha === SUMMARY_IN_PROGRESS_SHA ||
    currentSha === SUMMARY_NO_HOOK_SHA ||
    trimmed === SUMMARY_IN_PROGRESS.trim() ||
    trimmed === SUMMARY_NO_HOOK.trim()
  ) {
    return 'placeholder';
  }

  if (
    currentSha === SUMMARY_TOO_BRIEF_SHA ||
    trimmed === SUMMARY_TOO_BRIEF.trim()
  ) {
    return 'generated';
  }

  if (
    enrichState &&
    typeof enrichState.lastGeneratedSummarySha256 === 'string' &&
    enrichState.lastGeneratedSummarySha256 &&
    currentSha === enrichState.lastGeneratedSummarySha256
  ) {
    return 'generated';
  }

  return 'human_edited';
}

async function unlinkIfExists(filePath) {
  if (!filePath) return;
  try {
    await fsp.unlink(filePath);
  } catch (err) {
    if (!err || err.code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Detached-safe user-edit revision guard:
 * - On genuine human edit without `allowOverwriteEdited`, stages generated output to
 *   `_artifacts/.enrich/<sessionId>-candidate-summary.md` and records
 *   `status: "needs_confirmation"`, `errorCode: "USER_EDITED_SUMMARY"` in `.enrich/<sessionId>.json`.
 * - With `allowOverwriteEdited` (or when safe), archives any human-edited `-summary.md`
 *   to `_artifacts/revisions/<sessionId>-summary-<ISO>.md` and writes `-summary.md` atomically,
 *   updating `lastGeneratedSummarySha256`.
 */
export async function applySummaryWithRevisionGuard({
  sessionId,
  summaryPath,
  markdown,
  artifactsDir = '',
  enrichStatePath = '',
  allowOverwriteEdited = false,
  now = () => Date.now(),
  candidateMeta = null,
  updateStatusOnWrite = true,
} = {}) {
  if (!sessionId) {
    throw new Error('applySummaryWithRevisionGuard requires sessionId');
  }
  if (!summaryPath) {
    throw new Error('applySummaryWithRevisionGuard requires summaryPath');
  }

  const layout = resolveEnrichArtifactLayout({ sessionId, summaryPath, artifactsDir });
  const statePath = enrichStatePath ? path.resolve(enrichStatePath) : layout.enrichStatePath;
  const existingState = (await readEnrichStateFile(statePath)) || {
    schemaVersion: 'enrich-state.v1',
    sessionId,
  };

  const currentContent = await readFileIfExists(layout.summaryPath);
  const classification = classifySummaryFile(currentContent, existingState);
  const nowMs = now();
  const isoNow = new Date(nowMs).toISOString();

  if (classification === 'human_edited' && !allowOverwriteEdited) {
    const candidatePath = await writeFileAtomic(layout.candidateSummaryPath, markdown);
    const currentSha = sha256Hex(currentContent);
    const candidateSha = sha256Hex(markdown);

    const nextState = {
      ...existingState,
      schemaVersion: existingState.schemaVersion || 'enrich-state.v1',
      sessionId,
      status: 'needs_confirmation',
      stage: 'summarize',
      errorCode: 'USER_EDITED_SUMMARY',
      error:
        'Existing summary markdown contains manual edits. Review staged candidate or rerun with --allow-overwrite-edited.',
      candidateSummaryPath: candidatePath,
      candidateSummarySha256: candidateSha,
      currentSummarySha256: currentSha,
      ...(candidateMeta ? { candidateMeta } : {}),
      updatedAt: isoNow,
      completedAt: null,
    };
    await writeEnrichStateAtomic(statePath, nextState);

    return {
      written: false,
      needsConfirmation: true,
      status: 'needs_confirmation',
      errorCode: 'USER_EDITED_SUMMARY',
      classification,
      summaryPath: layout.summaryPath,
      candidateSummaryPath: candidatePath,
      archivedRevisionPath: null,
      enrichStatePath: statePath,
      lastGeneratedSummarySha256: existingState.lastGeneratedSummarySha256 || null,
    };
  }

  let archivedRevisionPath = null;
  if (classification === 'human_edited' && allowOverwriteEdited) {
    const revName = `${sessionId}-summary-${formatRevisionTimestamp(nowMs)}.md`;
    archivedRevisionPath = await writeFileAtomic(
      path.join(layout.revisionsDir, revName),
      currentContent,
    );
  }

  await writeFileAtomic(layout.summaryPath, markdown);
  await unlinkIfExists(layout.candidateSummaryPath);

  const nextSha = sha256Hex(markdown);
  const nextState = {
    ...existingState,
    schemaVersion: existingState.schemaVersion || 'enrich-state.v1',
    sessionId,
    ...(updateStatusOnWrite
      ? {
          status: 'done',
          stage: 'done',
          progress: 1,
          completedAt: isoNow,
        }
      : {}),
    errorCode: null,
    error: null,
    candidateSummaryPath: null,
    candidateSummarySha256: null,
    currentSummarySha256: nextSha,
    candidateMeta: null,
    lastGeneratedSummarySha256: nextSha,
    updatedAt: isoNow,
  };
  await writeEnrichStateAtomic(statePath, nextState);

  return {
    written: true,
    needsConfirmation: false,
    status: 'done',
    errorCode: null,
    classification,
    summaryPath: layout.summaryPath,
    candidateSummaryPath: null,
    archivedRevisionPath,
    enrichStatePath: statePath,
    lastGeneratedSummarySha256: nextSha,
  };
}

/**
 * Promote a previously staged `_artifacts/.enrich/<sessionId>-candidate-summary.md`
 * to `-summary.md`, archiving any human-edited `-summary.md` first.
 */
export async function promoteCandidateSummary({
  sessionId,
  summaryPath,
  artifactsDir = '',
  enrichStatePath = '',
  now = () => Date.now(),
  updateStatusOnWrite = true,
} = {}) {
  const layout = resolveEnrichArtifactLayout({ sessionId, summaryPath, artifactsDir });
  const statePath = enrichStatePath ? path.resolve(enrichStatePath) : layout.enrichStatePath;
  const existingState = await readEnrichStateFile(statePath);

  const candidatePath =
    (typeof existingState?.candidateSummaryPath === 'string' &&
      existingState.candidateSummaryPath.trim()) ||
    layout.candidateSummaryPath;

  const candidateMarkdown = await readFileIfExists(candidatePath);
  if (candidateMarkdown === null) {
    throw new Error(
      `No staged candidate summary found for session "${sessionId}" at ${candidatePath}`,
    );
  }

  const res = await applySummaryWithRevisionGuard({
    sessionId,
    summaryPath: layout.summaryPath,
    markdown: candidateMarkdown,
    artifactsDir: layout.artifactsDir,
    enrichStatePath: statePath,
    allowOverwriteEdited: true,
    now,
    updateStatusOnWrite,
  });

  if (candidatePath !== layout.candidateSummaryPath) {
    await unlinkIfExists(candidatePath);
  }

  return {
    ...res,
    promoted: true,
    markdown: candidateMarkdown,
  };
}
