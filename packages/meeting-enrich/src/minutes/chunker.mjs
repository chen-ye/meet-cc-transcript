export const APPLE_BASELINE_CONTEXT_SIZE = 4096;
export const APPLE_CHUNK_CHARS = 1800;
export const APPLE_MAX_CHUNK_CHARS = 4500;
export const DEFAULT_LARGE_CHUNK_CHARS = 20000;
export const DEFAULT_OVERLAP_TURNS = 2;

export function resolveAppleContextSize(contextSize) {
  return typeof contextSize === 'number' && Number.isFinite(contextSize) && contextSize > 0
    ? contextSize
    : APPLE_BASELINE_CONTEXT_SIZE;
}

export function resolveAppleChunkChars(contextSize) {
  const effective = resolveAppleContextSize(contextSize);
  return Math.min(
    APPLE_MAX_CHUNK_CHARS,
    Math.round(APPLE_CHUNK_CHARS * (effective / APPLE_BASELINE_CONTEXT_SIZE)),
  );
}

export function resolveChunkBudget(
  modelSpec = '',
  { chunkChars, overlapTurns = DEFAULT_OVERLAP_TURNS, contextSize } = {},
) {
  let targetChars;
  if (typeof chunkChars === 'number' && Number.isFinite(chunkChars) && chunkChars > 0) {
    targetChars = Math.floor(chunkChars);
  } else if (typeof modelSpec === 'string' && modelSpec.trim().toLowerCase().startsWith('apple:')) {
    targetChars = resolveAppleChunkChars(contextSize);
  } else {
    targetChars = DEFAULT_LARGE_CHUNK_CHARS;
  }

  const normalizedOverlap =
    Number.isInteger(overlapTurns) && overlapTurns >= 0 ? overlapTurns : DEFAULT_OVERLAP_TURNS;

  return {
    targetChars,
    overlapTurns: normalizedOverlap,
  };
}

export function inert(value) {
  return String(value ?? '')
    .replace(/</g, '‹')
    .replace(/>/g, '›')
    .replace(/[\r\n]+/g, ' ');
}

export function formatTurnForPrompt(turn) {
  const ids = Array.isArray(turn.utteranceIds) ? turn.utteranceIds.join(',') : '';
  const ts = inert(turn.timestamp || '00:00:00').trim() || '00:00:00';
  const speaker = inert(turn.speaker || 'Speaker').trim() || 'Speaker';
  const text = inert(turn.text ?? '').trim();
  return `[${ids}] [${ts}] ${speaker}: ${text}`;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsTermInText(lowerText, candidate) {
  if (typeof candidate !== 'string') return false;
  const trimmed = candidate.trim().toLowerCase();
  if (trimmed.length < 2) return false;
  const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(trimmed)}(?:$|[^a-z0-9])`, 'i');
  return re.test(lowerText);
}

/**
 * Filter glossary.v1 matches so each chunk only receives terms whose utteranceIds
 * overlap the chunk or whose canonical/abbreviation/matchedSpan appears in the chunk text.
 */
export function filterGlossaryForChunk(glossary, chunk) {
  const matches = Array.isArray(glossary?.matches) ? glossary.matches : [];
  if (matches.length === 0) return [];

  const allTurns = [...(chunk.overlapTurns || []), ...(chunk.turns || [])];
  const chunkUtteranceIds = new Set();
  const textParts = [];
  for (const t of allTurns) {
    for (const id of t.utteranceIds || []) {
      chunkUtteranceIds.add(id);
    }
    if (t.text) {
      textParts.push(t.text);
    }
  }
  const lowerText = textParts.join('\n').toLowerCase();

  const filtered = [];
  for (const m of matches) {
    if (!m || typeof m !== 'object') continue;
    const idOverlap =
      Array.isArray(m.utteranceIds) && m.utteranceIds.some((id) => chunkUtteranceIds.has(id));
    if (idOverlap) {
      filtered.push(m);
      continue;
    }

    const textOverlap =
      containsTermInText(lowerText, m.canonical) ||
      containsTermInText(lowerText, m.abbreviation) ||
      containsTermInText(lowerText, m.matchedSpan);
    if (textOverlap) {
      filtered.push(m);
    }
  }

  return filtered;
}

function selectOverlapTurns(turns, startIdx, overlapCount, targetChars) {
  if (startIdx <= 0 || overlapCount <= 0) return [];
  const candidates = turns.slice(Math.max(0, startIdx - overlapCount), startIdx);
  const maxOverlapChars = Math.max(500, Math.floor(targetChars * 0.6));

  const selected = [];
  let usedChars = 0;
  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const lineLen = formatTurnForPrompt(candidates[i]).length + 1;
    if (selected.length > 0 && usedChars + lineLen > maxOverlapChars) {
      break;
    }
    if (selected.length === 0 && lineLen > Math.floor(targetChars * 0.75)) {
      // Single overlap turn is too large relative to the model's context budget; omit to avoid overflow.
      break;
    }
    selected.unshift(candidates[i]);
    usedChars += lineLen;
  }
  return selected;
}

/**
 * Partition normalized turns into turn-aligned chunks sized for the active model/provider,
 * keeping 2-turn overlap context and chunk-filtered glossary matches.
 */
export function chunkNormalizedTurns(
  turns,
  {
    modelSpec = '',
    chunkChars,
    overlapTurns = DEFAULT_OVERLAP_TURNS,
    glossary = null,
    contextSize,
  } = {},
) {
  if (!Array.isArray(turns) || turns.length === 0) {
    return [];
  }

  const budget = resolveChunkBudget(modelSpec, { chunkChars, overlapTurns, contextSize });
  const chunks = [];
  let start = 0;

  while (start < turns.length) {
    const overlap = selectOverlapTurns(turns, start, budget.overlapTurns, budget.targetChars);
    const overlapChars = overlap.reduce(
      (sum, t) => sum + formatTurnForPrompt(t).length + 1,
      0,
    );

    const primary = [];
    let primaryChars = 0;
    let end = start;

    while (end < turns.length) {
      const turn = turns[end];
      const lineLen = formatTurnForPrompt(turn).length + (primary.length > 0 ? 1 : 0);
      if (primary.length > 0 && overlapChars + primaryChars + lineLen > budget.targetChars) {
        break;
      }
      primary.push(turn);
      primaryChars += lineLen;
      end += 1;
    }

    const primaryUtteranceIds = [];
    const seenPrimary = new Set();
    for (const t of primary) {
      for (const id of t.utteranceIds || []) {
        if (!seenPrimary.has(id)) {
          seenPrimary.add(id);
          primaryUtteranceIds.push(id);
        }
      }
    }

    const overlapUtteranceIds = [];
    const seenOverlap = new Set();
    for (const t of overlap) {
      for (const id of t.utteranceIds || []) {
        if (!seenOverlap.has(id)) {
          seenOverlap.add(id);
          overlapUtteranceIds.push(id);
        }
      }
    }

    const chunk = {
      chunkIndex: chunks.length,
      targetChars: budget.targetChars,
      overlapTurns: overlap,
      turns: primary,
      primaryUtteranceIds,
      overlapUtteranceIds,
      charCount: overlapChars + primaryChars,
      glossaryMatches: [],
    };
    chunk.glossaryMatches = filterGlossaryForChunk(glossary, chunk);
    chunks.push(chunk);

    start = end;
  }

  return chunks;
}
