import {
  LinkCueSchema,
  LinkRelationSchema,
  LinksV1Schema,
  PossibleRelatedLinkSchema,
  VerifiedLinkSchema,
} from '../schemas/links.mjs';

export const HARD_MAX_VERIFIED = 10;
export const HARD_MAX_POSSIBLE_RELATED = 3;

const ALLOWED_RELATIONS = new Set(LinkRelationSchema.options);

function normalizeTargetKey(target) {
  if (!target || typeof target !== 'object') return '';
  const source = typeof target.source === 'string' ? target.source.trim().toLowerCase() : '';
  const id = typeof target.id === 'string' ? target.id.trim().toLowerCase() : '';
  if (!source || !id) return '';
  return `${source}::${id}`;
}

export function sanitizeSafeHttpUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null;
  }

  return parsed.href.replace(/\(/g, '%28').replace(/\)/g, '%29').replace(/ /g, '%20');
}

function dedupeStrings(arr, validSet = null) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const val of arr) {
    if (typeof val !== 'string') continue;
    const trimmed = val.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (validSet && !validSet.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function applyLinksAntiSpamGate(
  agentOutput,
  {
    sessionId,
    agent,
    trace = { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 0 },
    maxVerified = HARD_MAX_VERIFIED,
    maxPossibleRelated = HARD_MAX_POSSIBLE_RELATED,
    validUtteranceIds = null,
  },
) {
  const validIdSet = validUtteranceIds
    ? new Set(
        Array.from(validUtteranceIds)
          .filter((id) => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean),
      )
    : null;

  const effectiveMaxVerified = Math.max(
    0,
    Math.min(
      HARD_MAX_VERIFIED,
      Number.isInteger(maxVerified) ? maxVerified : HARD_MAX_VERIFIED,
    ),
  );
  const effectiveMaxPossible = Math.max(
    0,
    Math.min(
      HARD_MAX_POSSIBLE_RELATED,
      Number.isInteger(maxPossibleRelated) ? maxPossibleRelated : HARD_MAX_POSSIBLE_RELATED,
    ),
  );

  const rawCues = Array.isArray(agentOutput?.cues) ? agentOutput.cues : [];
  const cues = [];
  const seenCueIds = new Set();
  for (const rawCue of rawCues) {
    const parsed = LinkCueSchema.safeParse({
      ...rawCue,
      utteranceIds: dedupeStrings(rawCue?.utteranceIds, validIdSet),
    });
    if (!parsed.success) continue;
    const cueId = parsed.data.id.trim();
    if (!cueId || seenCueIds.has(cueId)) continue;
    seenCueIds.add(cueId);
    cues.push({ ...parsed.data, id: cueId });
  }

  const seenTargets = new Set();
  const verified = [];
  const rawVerified = Array.isArray(agentOutput?.verified) ? agentOutput.verified : [];

  for (const item of rawVerified) {
    if (verified.length >= effectiveMaxVerified) break;
    if (!item || typeof item !== 'object') continue;
    if (typeof item.evidenceQuote !== 'string' || !item.evidenceQuote.trim()) {
      continue;
    }
    if (typeof item.relation !== 'string' || !ALLOWED_RELATIONS.has(item.relation)) {
      continue;
    }

    const normalizedItem = {
      cueId: typeof item.cueId === 'string' && item.cueId.trim() ? item.cueId.trim() : null,
      relation: item.relation,
      target: {
        source: typeof item.target?.source === 'string' ? item.target.source.trim() : '',
        id: typeof item.target?.id === 'string' ? item.target.id.trim() : '',
        title: typeof item.target?.title === 'string' ? item.target.title.trim() : '',
        url: sanitizeSafeHttpUrl(item.target?.url),
        status:
          typeof item.target?.status === 'string' && item.target.status.trim()
            ? item.target.status.trim()
            : null,
        updatedAt:
          typeof item.target?.updatedAt === 'string' && item.target.updatedAt.trim()
            ? item.target.updatedAt.trim()
            : null,
      },
      evidenceQuote: item.evidenceQuote.trim(),
      rationale: typeof item.rationale === 'string' ? item.rationale.trim() : '',
      utteranceIds: dedupeStrings(item.utteranceIds, validIdSet),
    };

    const parsed = VerifiedLinkSchema.safeParse(normalizedItem);
    if (!parsed.success) continue;

    const targetKey = normalizeTargetKey(parsed.data.target);
    if (!targetKey || seenTargets.has(targetKey)) continue;
    seenTargets.add(targetKey);
    verified.push(parsed.data);
  }

  const possibleRelated = [];
  const rawPossible = Array.isArray(agentOutput?.possibleRelated) ? agentOutput.possibleRelated : [];
  for (const item of rawPossible) {
    if (possibleRelated.length >= effectiveMaxPossible) break;
    if (!item || typeof item !== 'object') continue;

    const normalizedItem = {
      target: {
        source: typeof item.target?.source === 'string' ? item.target.source.trim() : '',
        id: typeof item.target?.id === 'string' ? item.target.id.trim() : '',
        title: typeof item.target?.title === 'string' ? item.target.title.trim() : '',
        url: sanitizeSafeHttpUrl(item.target?.url),
      },
      rationale: typeof item.rationale === 'string' ? item.rationale.trim() : '',
    };

    const parsed = PossibleRelatedLinkSchema.safeParse(normalizedItem);
    if (!parsed.success) continue;

    const targetKey = normalizeTargetKey(parsed.data.target);
    if (!targetKey || seenTargets.has(targetKey)) continue;
    seenTargets.add(targetKey);
    possibleRelated.push(parsed.data);
  }

  return LinksV1Schema.parse({
    schemaVersion: 'links.v1',
    sessionId,
    agent,
    cues,
    verified,
    possibleRelated,
    trace: {
      steps: Number.isFinite(trace?.steps) ? trace.steps : 1,
      toolCalls: Number.isFinite(trace?.toolCalls) ? trace.toolCalls : 0,
      rejectedCount: Number.isFinite(trace?.rejectedCount) ? trace.rejectedCount : 0,
      durationMs: Number.isFinite(trace?.durationMs) ? trace.durationMs : 0,
    },
  });
}
