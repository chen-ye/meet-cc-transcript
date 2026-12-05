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

const SECTION_BEGIN_RE = /^%%\s*mt:begin\s+([a-z0-9-]+)\s*%%\s*$/i;
const SECTION_END_RE = /^%%\s*mt:end\s+([a-z0-9-]+)\s*%%\s*$/i;
const DETAILED_MINUTES_FOOTER_RE =
  /\n*(---\n+See \[\[[^\]\n]+\|Detailed Minutes\]\]\.?)\s*$/;

export function normalizeSummarySectionId(heading) {
  const raw = String(heading || '').trim().toLowerCase();
  if (!raw) return 'section';
  if (raw === 'summary' || raw.includes('executive summary')) return 'summary';
  if (raw === 'decisions' || raw === 'decision') return 'decisions';
  if (raw === 'action items' || raw === 'actions') return 'action-items';
  if (raw === 'key topics' || raw === 'topics') return 'key-topics';
  if (raw === 'related context' || raw === 'related') return 'related-context';
  return raw.replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'section';
}

function splitCoreAndFooter(markdown) {
  const normalized = String(markdown ?? '').replace(/\r\n/g, '\n');
  const m = DETAILED_MINUTES_FOOTER_RE.exec(normalized);
  if (!m) {
    return { core: normalized.trim(), footer: '' };
  }
  const core = normalized.slice(0, m.index).trim();
  const footer = m[1].trim();
  return { core, footer };
}

function formatMarkedSection(heading, id, body) {
  const cleanBody = String(body ?? '')
    .split('\n')
    .filter((line) => !SECTION_BEGIN_RE.test(line.trim()) && !SECTION_END_RE.test(line.trim()))
    .join('\n')
    .trim();
  if (cleanBody) {
    return `### ${heading}\n%% mt:begin ${id} %%\n${cleanBody}\n%% mt:end ${id} %%`;
  }
  return `### ${heading}\n%% mt:begin ${id} %%\n%% mt:end ${id} %%`;
}

/**
 * Wrap each top-level `### <Heading>` section body with hidden Obsidian comment
 * markers (`%% mt:begin <id> %% ... %% mt:end <id> %%`) while keeping `### Summary`
 * on line 1 and any trailing `Detailed Minutes` footer outside the last section.
 */
export function wrapSummarySectionsWithMarkers(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return markdown ?? '';
  const { core, footer } = splitCoreAndFooter(markdown);
  if (!core) return markdown;

  const lines = core.split('\n');
  const preambleLines = [];
  const sections = [];
  let current = null;
  let inFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
    }
    if (!inFence) {
      const h3 = /^###\s+(.+?)\s*$/.exec(line);
      if (h3) {
        if (current) sections.push(current);
        current = { heading: h3[1].trim(), bodyLines: [] };
        continue;
      }
    }
    if (current) {
      current.bodyLines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) sections.push(current);

  if (sections.length === 0) {
    return markdown;
  }

  const usedIds = new Map();
  const blocks = [];
  const preamble = preambleLines.join('\n').trim();
  if (preamble) {
    blocks.push(preamble);
  }

  for (const sec of sections) {
    const baseId = normalizeSummarySectionId(sec.heading);
    const seenCount = usedIds.get(baseId) || 0;
    usedIds.set(baseId, seenCount + 1);
    const id = seenCount === 0 ? baseId : `${baseId}-${seenCount + 1}`;
    blocks.push(formatMarkedSection(sec.heading, id, sec.bodyLines.join('\n')));
  }

  if (footer) {
    blocks.push(footer);
  }

  return `${blocks.join('\n\n')}\n`;
}

/**
 * Parse a summary document containing `%% mt:begin <id> %% ... %% mt:end <id> %%`
 * blocks into ordered segments and an id->section lookup map.
 */
export function parseMarkedSummarySections(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { ok: false, segments: [], sectionsById: new Map(), sectionOrder: [], footer: '' };
  }
  const { core, footer } = splitCoreAndFooter(markdown);
  const lines = core.split('\n');
  const segments = [];
  const sectionsById = new Map();
  const sectionOrder = [];

  let i = 0;
  let otherLines = [];
  const flushOther = () => {
    const text = otherLines.join('\n').trim();
    if (text) {
      segments.push({ type: 'other', raw: text });
    }
    otherLines = [];
  };

  while (i < lines.length) {
    const h3 = /^###\s+(.+?)\s*$/.exec(lines[i]);
    const beginM = i + 1 < lines.length ? SECTION_BEGIN_RE.exec(lines[i + 1].trim()) : null;
    if (h3 && beginM) {
      const id = beginM[1].toLowerCase();
      let endIdx = -1;
      for (let j = i + 2; j < lines.length; j += 1) {
        const endM = SECTION_END_RE.exec(lines[j].trim());
        if (endM && endM[1].toLowerCase() === id) {
          endIdx = j;
          break;
        }
        // Nested or unclosed begin marker -> corrupt markers
        if (SECTION_BEGIN_RE.test(lines[j].trim())) {
          return { ok: false, segments: [], sectionsById: new Map(), sectionOrder: [], footer };
        }
      }
      if (endIdx === -1 || sectionsById.has(id)) {
        return { ok: false, segments: [], sectionsById: new Map(), sectionOrder: [], footer };
      }

      flushOther();
      const raw = lines.slice(i, endIdx + 1).join('\n').trim();
      const sec = {
        type: 'section',
        id,
        heading: h3[1].trim(),
        raw,
        sha: sha256Hex(raw),
      };
      segments.push(sec);
      sectionsById.set(id, sec);
      sectionOrder.push(sec);
      i = endIdx + 1;
      continue;
    }

    if (SECTION_BEGIN_RE.test(lines[i].trim()) || SECTION_END_RE.test(lines[i].trim())) {
      // Orphaned marker -> treat as corrupt/unparseable so revision guard falls back safely
      return { ok: false, segments: [], sectionsById: new Map(), sectionOrder: [], footer };
    }

    otherLines.push(lines[i]);
    i += 1;
  }
  flushOther();

  return {
    ok: sectionsById.size > 0,
    segments,
    sectionsById,
    sectionOrder,
    footer,
  };
}

export function computeSummarySectionSha256s(markedMarkdown) {
  const parsed = parseMarkedSummarySections(markedMarkdown);
  if (!parsed.ok) return {};
  const shas = {};
  for (const sec of parsed.sectionOrder) {
    shas[sec.id] = sec.sha;
  }
  return shas;
}

/**
 * Attempt per-section splicing when the user edited only a subset of sections
 * (e.g. checking off an Action Item) and the rerun does not modify any user-edited
 * section. Returns `{ canSplice: true, ... }` or `{ canSplice: false, reason, ... }`.
 */
export function spliceSummarySections({
  currentContent,
  newMarkedMarkdown,
  lastGeneratedSectionSha256s,
}) {
  if (
    !lastGeneratedSectionSha256s ||
    typeof lastGeneratedSectionSha256s !== 'object' ||
    Array.isArray(lastGeneratedSectionSha256s) ||
    Object.keys(lastGeneratedSectionSha256s).length === 0
  ) {
    return { canSplice: false, reason: 'no_section_hashes' };
  }

  const cur = parseMarkedSummarySections(currentContent);
  if (!cur.ok) {
    return { canSplice: false, reason: 'no_markers' };
  }

  const next = parseMarkedSummarySections(newMarkedMarkdown);
  if (!next.ok) {
    return { canSplice: false, reason: 'new_unmarked' };
  }

  const editedIds = new Set();
  const targetedEditedSections = [];

  for (const sec of cur.sectionOrder) {
    const prevSha = lastGeneratedSectionSha256s[sec.id];
    const isEdited = !prevSha || sec.sha !== prevSha;
    if (isEdited) {
      editedIds.add(sec.id);
      const nextSec = next.sectionsById.get(sec.id);
      if (!nextSec || !prevSha || nextSec.sha !== prevSha) {
        targetedEditedSections.push(sec.id);
      }
    }
  }

  for (const [prevId, prevSha] of Object.entries(lastGeneratedSectionSha256s)) {
    if (!cur.sectionsById.has(prevId)) {
      const nextSec = next.sectionsById.get(prevId);
      if (nextSec && nextSec.sha !== prevSha) {
        targetedEditedSections.push(prevId);
      }
    }
  }

  if (targetedEditedSections.length > 0) {
    return {
      canSplice: false,
      reason: 'edited_section_targeted',
      targetedEditedSections,
    };
  }

  const outputSegments = [];
  const nextSectionShas = {};
  const preservedEditedSections = [];
  const updatedSections = [];
  const emittedIds = new Set();

  for (const seg of cur.segments) {
    if (seg.type === 'other') {
      outputSegments.push(seg);
      continue;
    }
    if (editedIds.has(seg.id)) {
      outputSegments.push(seg);
      emittedIds.add(seg.id);
      preservedEditedSections.push(seg.id);
      nextSectionShas[seg.id] = lastGeneratedSectionSha256s[seg.id];
      continue;
    }

    const nextSec = next.sectionsById.get(seg.id);
    if (nextSec) {
      outputSegments.push(nextSec);
      emittedIds.add(seg.id);
      nextSectionShas[seg.id] = nextSec.sha;
      if (nextSec.sha !== seg.sha) {
        updatedSections.push(seg.id);
      }
    }
  }

  // Insert brand-new sections (never previously generated) at their canonical relative position
  for (let idx = 0; idx < next.sectionOrder.length; idx += 1) {
    const newSec = next.sectionOrder[idx];
    if (emittedIds.has(newSec.id)) continue;
    if (Object.prototype.hasOwnProperty.call(lastGeneratedSectionSha256s, newSec.id)) {
      // User intentionally deleted this previously generated section and it didn't change
      nextSectionShas[newSec.id] = lastGeneratedSectionSha256s[newSec.id];
      continue;
    }

    let insertAt = outputSegments.length;
    // Prefer inserting right before the next subsequent section in newSectionOrder that exists in outputSegments
    for (let afterIdx = idx + 1; afterIdx < next.sectionOrder.length; afterIdx += 1) {
      const afterId = next.sectionOrder[afterIdx].id;
      const foundPos = outputSegments.findIndex((s) => s.type === 'section' && s.id === afterId);
      if (foundPos !== -1) {
        insertAt = foundPos;
        break;
      }
    }
    outputSegments.splice(insertAt, 0, newSec);
    emittedIds.add(newSec.id);
    nextSectionShas[newSec.id] = newSec.sha;
    updatedSections.push(newSec.id);
  }

  const blocks = outputSegments.map((s) => s.raw).filter(Boolean);
  const effectiveFooter = next.footer || cur.footer;
  if (effectiveFooter) {
    blocks.push(effectiveFooter);
  }

  return {
    canSplice: true,
    splicedMarkdown: `${blocks.join('\n\n')}\n`,
    nextSectionShas,
    preservedEditedSections,
    updatedSections,
  };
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

  const markedMarkdown = wrapSummarySectionsWithMarkers(markdown);
  const markedSectionShas = computeSummarySectionSha256s(markedMarkdown);

  const currentContent = await readFileIfExists(layout.summaryPath);
  const classification = classifySummaryFile(currentContent, existingState);
  const nowMs = now();
  const isoNow = new Date(nowMs).toISOString();

  if (classification === 'human_edited' && !allowOverwriteEdited) {
    const spliceResult = spliceSummarySections({
      currentContent,
      newMarkedMarkdown: markedMarkdown,
      lastGeneratedSectionSha256s: existingState.lastGeneratedSectionSha256s,
    });

    if (spliceResult.canSplice) {
      await writeFileAtomic(layout.summaryPath, spliceResult.splicedMarkdown);
      await unlinkIfExists(layout.candidateSummaryPath);

      const splicedSha = sha256Hex(spliceResult.splicedMarkdown);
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
        currentSummarySha256: splicedSha,
        candidateMeta: null,
        // Keep lastGeneratedSummarySha256 pointing to the last unedited whole-file hash
        // so downstream checks still know the file contains preserved human section edits.
        lastGeneratedSummarySha256: existingState.lastGeneratedSummarySha256 || null,
        lastGeneratedSectionSha256s: spliceResult.nextSectionShas,
        updatedAt: isoNow,
      };
      await writeEnrichStateAtomic(statePath, nextState);

      return {
        written: true,
        spliced: true,
        preservedEditedSections: spliceResult.preservedEditedSections,
        updatedSections: spliceResult.updatedSections,
        needsConfirmation: false,
        status: 'done',
        errorCode: null,
        classification,
        markdown: spliceResult.splicedMarkdown,
        summaryPath: layout.summaryPath,
        candidateSummaryPath: null,
        archivedRevisionPath: null,
        enrichStatePath: statePath,
        lastGeneratedSummarySha256: nextState.lastGeneratedSummarySha256,
        lastGeneratedSectionSha256s: spliceResult.nextSectionShas,
      };
    }

    const candidatePath = await writeFileAtomic(layout.candidateSummaryPath, markedMarkdown);
    const currentSha = sha256Hex(currentContent);
    const candidateSha = sha256Hex(markedMarkdown);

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
      spliced: false,
      preservedEditedSections: [],
      updatedSections: [],
      needsConfirmation: true,
      status: 'needs_confirmation',
      errorCode: 'USER_EDITED_SUMMARY',
      classification,
      markdown: markedMarkdown,
      summaryPath: layout.summaryPath,
      candidateSummaryPath: candidatePath,
      archivedRevisionPath: null,
      enrichStatePath: statePath,
      lastGeneratedSummarySha256: existingState.lastGeneratedSummarySha256 || null,
      lastGeneratedSectionSha256s: existingState.lastGeneratedSectionSha256s || null,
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

  await writeFileAtomic(layout.summaryPath, markedMarkdown);
  await unlinkIfExists(layout.candidateSummaryPath);

  const nextSha = sha256Hex(markedMarkdown);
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
    lastGeneratedSectionSha256s: markedSectionShas,
    updatedAt: isoNow,
  };
  await writeEnrichStateAtomic(statePath, nextState);

  return {
    written: true,
    spliced: false,
    preservedEditedSections: [],
    updatedSections: [],
    needsConfirmation: false,
    status: 'done',
    errorCode: null,
    classification,
    markdown: markedMarkdown,
    summaryPath: layout.summaryPath,
    candidateSummaryPath: null,
    archivedRevisionPath,
    enrichStatePath: statePath,
    lastGeneratedSummarySha256: nextSha,
    lastGeneratedSectionSha256s: markedSectionShas,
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
