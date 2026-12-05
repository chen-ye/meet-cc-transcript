import { formatUtteranceId, normalizeTranscriptInput } from '../input.mjs';

export const DEFAULT_MAX_WORDS_PER_TURN = 250;
export const DEFAULT_MAX_BACKCHANNEL_WORDS = 5;

export function countWords(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return 0;
  return trimmed.split(/\s+/).length;
}

export function lacksTerminalPunctuation(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  return !/[.!?]["')\]]*$/.test(trimmed);
}

export function startsLowercase(text) {
  const stripped = String(text || '').replace(/^[\s"'([]+/, '');
  if (!stripped) return false;
  return /^[a-z]/.test(stripped);
}

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const v of values) {
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

function toBaseUtterances(input) {
  if (Array.isArray(input)) {
    return input.map((raw, i) => ({
      index: i,
      utteranceId: formatUtteranceId(i),
      speaker:
        typeof raw?.speaker === 'string' && raw.speaker.trim() ? raw.speaker.trim() : 'Speaker',
      timestamp: typeof raw?.timestamp === 'string' && raw.timestamp.trim() ? raw.timestamp.trim() : '00:00:00',
      text: typeof raw?.text === 'string' ? raw.text.trim() : '',
      startMs: typeof raw?.startMs === 'number' && Number.isFinite(raw.startMs) ? raw.startMs : null,
      endMs: typeof raw?.endMs === 'number' && Number.isFinite(raw.endMs) ? raw.endMs : null,
    }));
  }

  if (input && typeof input === 'object' && Array.isArray(input.utterances)) {
    const alreadyNormalized = input.utterances.every(
      (u, i) =>
        u &&
        typeof u === 'object' &&
        u.utteranceId === formatUtteranceId(i) &&
        typeof u.text === 'string',
    );
    if (alreadyNormalized) {
      return input.utterances;
    }
    return normalizeTranscriptInput(input).utterances;
  }

  return normalizeTranscriptInput(input).utterances;
}

function splitSentenceOffsets(text) {
  const pieces = [];
  const re = /([.!?]["')\]]*)(\s+)/g;
  let lastStart = 0;
  let match;
  while ((match = re.exec(text)) !== null) {
    const end = match.index + match[1].length;
    if (end > lastStart) {
      pieces.push({ start: lastStart, end });
    }
    lastStart = match.index + match[0].length;
  }
  if (lastStart < text.length) {
    pieces.push({ start: lastStart, end: text.length });
  }
  return pieces.filter((p) => text.slice(p.start, p.end).trim().length > 0);
}

function splitLongPieceByWords(text, piece, maxWordsPerTurn) {
  const slice = text.slice(piece.start, piece.end);
  const wordTokens = [];
  const wordRe = /\S+/g;
  let match;
  while ((match = wordRe.exec(slice)) !== null) {
    wordTokens.push({
      start: piece.start + match.index,
      end: piece.start + match.index + match[0].length,
    });
  }
  if (wordTokens.length <= maxWordsPerTurn) {
    return [piece];
  }

  const out = [];
  for (let i = 0; i < wordTokens.length; i += maxWordsPerTurn) {
    const chunkTokens = wordTokens.slice(i, i + maxWordsPerTurn);
    out.push({
      start: chunkTokens[0].start,
      end: chunkTokens[chunkTokens.length - 1].end,
    });
  }
  return out;
}

function splitOversizedTurn(turn, maxWordsPerTurn) {
  let fullText = '';
  const spans = [];
  for (const seg of turn.segments) {
    const clean = seg.text.trim();
    if (!clean) continue;
    if (fullText.length > 0) fullText += ' ';
    const start = fullText.length;
    fullText += clean;
    const end = fullText.length;
    spans.push({ utteranceId: seg.utteranceId, start, end });
  }

  const fallbackIds = uniqueStrings(turn.segments.map((s) => s.utteranceId));
  const totalWords = countWords(fullText);
  if (totalWords <= maxWordsPerTurn || maxWordsPerTurn <= 0) {
    return [
      {
        speaker: turn.speaker,
        timestamp: turn.timestamp,
        startMs: turn.startMs,
        endMs: turn.endMs,
        text: fullText,
        wordCount: totalWords,
        utteranceIds: fallbackIds,
        isBackchannel: Boolean(turn.isBackchannel),
      },
    ];
  }

  const rawSentences = splitSentenceOffsets(fullText);
  const atomicPieces = [];
  for (const s of rawSentences) {
    const words = countWords(fullText.slice(s.start, s.end));
    if (words > maxWordsPerTurn) {
      atomicPieces.push(...splitLongPieceByWords(fullText, s, maxWordsPerTurn));
    } else {
      atomicPieces.push(s);
    }
  }

  const groups = [];
  let currentGroup = null;
  for (const piece of atomicPieces) {
    const pieceWords = countWords(fullText.slice(piece.start, piece.end));
    if (!currentGroup) {
      currentGroup = { start: piece.start, end: piece.end, words: pieceWords };
      continue;
    }
    if (currentGroup.words + pieceWords <= maxWordsPerTurn) {
      currentGroup.end = piece.end;
      currentGroup.words += pieceWords;
    } else {
      groups.push(currentGroup);
      currentGroup = { start: piece.start, end: piece.end, words: pieceWords };
    }
  }
  if (currentGroup) {
    groups.push(currentGroup);
  }

  return groups.map((g) => {
    const subText = fullText.slice(g.start, g.end).trim();
    const overlappingIds = uniqueStrings(
      spans.filter((sp) => sp.end > g.start && sp.start < g.end).map((sp) => sp.utteranceId),
    );
    return {
      speaker: turn.speaker,
      timestamp: turn.timestamp,
      startMs: turn.startMs,
      endMs: turn.endMs,
      text: subText,
      wordCount: countWords(subText),
      utteranceIds: overlappingIds.length > 0 ? overlappingIds : fallbackIds,
      isBackchannel: Boolean(turn.isBackchannel),
    };
  });
}

/**
 * Stage 0 deterministic turn normalizer:
 * 1. Ensures canonical u001..uNNN IDs matching 1-based input index.
 * 2. Coalesces `A -> [<=5w backchannel] -> A` (and consecutive same-speaker)
 *    mid-sentence splits while preserving `[u###]` provenance arrays.
 * 3. Splits oversized same-speaker turns (>250 words) on sentence boundaries
 *    without dropping `u###` attribution.
 */
export function normalizeTurns(
  transcriptOrUtterances,
  {
    maxWordsPerTurn = DEFAULT_MAX_WORDS_PER_TURN,
    maxBackchannelWords = DEFAULT_MAX_BACKCHANNEL_WORDS,
  } = {},
) {
  const baseUtterances = toBaseUtterances(transcriptOrUtterances);
  const validUtteranceIds = baseUtterances.map((u) => u.utteranceId);
  const nonEmpty = baseUtterances.filter((u) => u.text.trim().length > 0);

  const coalesced = [];
  let i = 0;
  while (i < nonEmpty.length) {
    const first = nonEmpty[i];
    const current = {
      speaker: first.speaker,
      timestamp: first.timestamp,
      startMs: first.startMs,
      endMs: first.endMs,
      text: first.text.trim(),
      segments: [{ utteranceId: first.utteranceId, text: first.text.trim() }],
      isBackchannel: false,
    };
    const deferredBackchannels = [];
    let j = i + 1;

    while (j < nonEmpty.length) {
      const next = nonEmpty[j];
      const sameSpeaker = next.speaker === current.speaker;
      if (
        sameSpeaker &&
        (lacksTerminalPunctuation(current.text) || startsLowercase(next.text))
      ) {
        const cleanNext = next.text.trim();
        current.text = `${current.text} ${cleanNext}`;
        current.endMs = next.endMs ?? current.endMs;
        current.segments.push({ utteranceId: next.utteranceId, text: cleanNext });
        j += 1;
        continue;
      }

      if (
        !sameSpeaker &&
        countWords(next.text) <= maxBackchannelWords &&
        j + 1 < nonEmpty.length
      ) {
        const after = nonEmpty[j + 1];
        if (
          after.speaker === current.speaker &&
          (lacksTerminalPunctuation(current.text) || startsLowercase(after.text))
        ) {
          const cleanBc = next.text.trim();
          const cleanAfter = after.text.trim();
          deferredBackchannels.push({
            speaker: next.speaker,
            timestamp: next.timestamp,
            startMs: next.startMs,
            endMs: next.endMs,
            text: cleanBc,
            segments: [{ utteranceId: next.utteranceId, text: cleanBc }],
            isBackchannel: true,
          });
          current.text = `${current.text} ${cleanAfter}`;
          current.endMs = after.endMs ?? current.endMs;
          current.segments.push({ utteranceId: after.utteranceId, text: cleanAfter });
          j += 2;
          continue;
        }
      }

      break;
    }

    coalesced.push(current, ...deferredBackchannels);
    i = j;
  }

  const turns = [];
  for (const turn of coalesced) {
    const split = splitOversizedTurn(turn, maxWordsPerTurn);
    for (const part of split) {
      turns.push({
        turnIndex: turns.length,
        ...part,
      });
    }
  }

  return {
    turns,
    validUtteranceIds,
    rawUtteranceCount: baseUtterances.length,
  };
}
