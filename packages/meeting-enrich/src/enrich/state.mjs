import crypto from 'node:crypto';
import {
  readEnrichStateFile,
  writeEnrichStateAtomic,
} from '../summarize/revision.mjs';

export function canonicalJsonStringify(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(',')}]`;
  }
  const keys = Object.keys(value).toSorted();
  const entries = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    entries.push(`${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`);
  }
  return `{${entries.join(',')}}`;
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text ?? ''), 'utf8').digest('hex');
}

export function sha256Json(value) {
  return sha256Text(canonicalJsonStringify(value));
}

export function computeStageProgress(stageName, activeStages, subFraction = 0) {
  if (!Array.isArray(activeStages) || activeStages.length === 0) return 0;
  const idx = activeStages.indexOf(stageName);
  if (idx < 0) return 0;
  const clamped = Math.max(0, Math.min(1, subFraction));
  return Number(((idx + clamped) / activeStages.length).toFixed(4));
}

export function createRunStateBase({
  existingState = null,
  sessionId,
  activeStages,
  transcriptUtterancesSha256 = '',
  widenedFrom = null,
  widenedReason = null,
  nowMs = Date.now(),
} = {}) {
  const iso = new Date(nowMs).toISOString();
  const prevStages =
    existingState && existingState.stages && typeof existingState.stages === 'object'
      ? { ...existingState.stages }
      : {};

  return {
    schemaVersion: 'enrich-state.v1',
    sessionId,
    status: 'running',
    stage: activeStages[0] || 'calendar',
    activeModel: null,
    progress: 0,
    message: 'Starting enrichment pipeline...',
    startedAt: iso,
    updatedAt: iso,
    completedAt: null,
    error: null,
    errorCode: null,
    candidateSummaryPath: existingState?.candidateSummaryPath || null,
    candidateSummarySha256: existingState?.candidateSummarySha256 || null,
    currentSummarySha256: existingState?.currentSummarySha256 || null,
    candidateMeta: existingState?.candidateMeta || null,
    lastGeneratedSummarySha256: existingState?.lastGeneratedSummarySha256 || null,
    ...(existingState?.lastGeneratedSectionSha256s
      ? { lastGeneratedSectionSha256s: existingState.lastGeneratedSectionSha256s }
      : {}),
    transcriptUtterancesSha256,
    widenedFrom,
    widenedReason,
    activeStages: [...activeStages],
    warnings: [],
    stages: prevStages,
  };
}

export async function loadEnrichState(enrichStatePath) {
  return await readEnrichStateFile(enrichStatePath);
}

export async function persistEnrichState(enrichStatePath, state, now = () => Date.now()) {
  const next = {
    ...state,
    updatedAt: new Date(now()).toISOString(),
  };
  await writeEnrichStateAtomic(enrichStatePath, next);
  return next;
}
