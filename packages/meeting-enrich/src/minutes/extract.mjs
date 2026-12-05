import { Output, generateText } from 'ai';
import { DEFAULT_LOCAL_MODEL, normalizeEnrichConfig } from '../config.mjs';
import { normalizeTranscriptInput } from '../input.mjs';
import { createMeetingProviderRegistry, resolveRegistryModel } from '../providers/registry.mjs';
import { formatEnrichError, wrapEnrichError } from '../providers/errors.mjs';
import { MinutesChatterModeSchema, MinutesChunkOutputSchema } from '../schemas/minutes.mjs';
import { resolveAppleMaxPromptChars } from '../summarize/prompts.mjs';
import { chunkNormalizedTurns, filterGlossaryForChunk, formatTurnForPrompt } from './chunker.mjs';
import { normalizeTurns } from './normalize.mjs';
import { renderMinutesMarkdown } from './render.mjs';
import { buildParticipantCatalog, verifyMinutes } from './verify.mjs';

export { formatEnrichError };

export function extractUserNotesText(rawMarkdown) {
  if (typeof rawMarkdown !== 'string' || !rawMarkdown.trim()) return '';

  let body = rawMarkdown.replace(/\r\n/g, '\n');
  if (body.startsWith('---\n')) {
    const endIdx = body.indexOf('\n---\n', 4);
    if (endIdx !== -1) {
      body = body.slice(endIdx + 5);
    }
  }

  const notesMatch = /^##\s+Notes\s*\n([\s\S]*?)(?=^##\s+|(?![\s\S]))/m.exec(body);
  const sectionText = notesMatch ? notesMatch[1] : body;

  const cleanedLines = sectionText
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .filter((line) => {
      const trimmed = line.trim();
      if (!trimmed) return false;
      if (/^[-*+]\s*$/.test(trimmed)) return false;
      if (/^[-*+]\s*\[\s?\]\s*$/.test(trimmed)) return false;
      return true;
    });

  return cleanedLines.join('\n').trim();
}

function chatterInstruction(chatterMode) {
  if (chatterMode === 'omit') {
    return 'Chatter policy (omit): Completely omit off-topic banter, greetings, audio/mic checks, and small talk from sections.';
  }
  if (chatterMode === 'keep') {
    return 'Chatter policy (keep): Keep conversational remarks and light context inline alongside substantive items using appropriate modalities.';
  }
  return 'Chatter policy (aside): Include off-topic banter, greetings, or audio checks only as items with modality "aside" (e.g. under an "Asides" heading), keeping main sections substantive.';
}

const APPLE_MAX_MINUTES_NOTES_CHARS = 1500;

const RECOVERABLE_CHUNK_ERROR_CODES = new Set([
  'GUARDRAIL_VIOLATION',
  'REFUSAL',
  'CONTEXT_WINDOW_EXCEEDED',
  'content-filter',
]);

export function classifyRecoverableChunkError(err) {
  const visited = new Set();
  const queue = [err];

  while (queue.length > 0) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || visited.has(cur)) continue;
    visited.add(cur);

    if (typeof cur.code === 'string' && RECOVERABLE_CHUNK_ERROR_CODES.has(cur.code)) {
      return { reason: cur.code };
    }
    if (
      cur.finishReason === 'content-filter' ||
      cur.finishReason?.unified === 'content-filter'
    ) {
      return { reason: 'content-filter' };
    }

    if (cur.lastError) queue.push(cur.lastError);
    if (cur.cause) queue.push(cur.cause);
    if (Array.isArray(cur.errors)) {
      for (const inner of cur.errors) queue.push(inner);
    }
  }

  const msg = typeof err?.message === 'string' ? err.message : '';
  const codeMatch = /\b(GUARDRAIL_VIOLATION|REFUSAL|CONTEXT_WINDOW_EXCEEDED)\b/.exec(msg);
  if (codeMatch) {
    return { reason: codeMatch[1] };
  }
  if (/\bcontent-filter\b/i.test(msg)) {
    return { reason: 'content-filter' };
  }

  return null;
}

function collectTurnUtteranceIds(turns) {
  const ids = [];
  const seen = new Set();
  for (const t of turns) {
    for (const id of t.utteranceIds || []) {
      if (!seen.has(id)) {
        seen.add(id);
        ids.push(id);
      }
    }
  }
  return ids;
}

function buildSubChunk(baseChunk, turns, overlapTurns, glossarySource) {
  const sub = {
    chunkIndex: baseChunk.chunkIndex,
    targetChars: baseChunk.targetChars,
    overlapTurns,
    turns,
    primaryUtteranceIds: collectTurnUtteranceIds(turns),
    overlapUtteranceIds: collectTurnUtteranceIds(overlapTurns),
    charCount: [...overlapTurns, ...turns].reduce(
      (sum, t) => sum + formatTurnForPrompt(t).length + 1,
      0,
    ),
    glossaryMatches: [],
  };
  sub.glossaryMatches = glossarySource ? filterGlossaryForChunk(glossarySource, sub) : [];
  return sub;
}

function truncateMinutesText(text, maxChars) {
  if (typeof text !== 'string') return '';
  if (text.length <= maxChars) return text;
  const suffix = '\n... (truncated for context budget)';
  if (maxChars <= suffix.length + 20) {
    return text.slice(0, Math.max(0, maxChars));
  }
  return `${text.slice(0, maxChars - suffix.length).trimEnd()}${suffix}`;
}

export function buildMinutesSystemPrompt({
  chatterMode = 'aside',
  userNotes = '',
  modelSpec = '',
} = {}) {
  const isApple = typeof modelSpec === 'string' && modelSpec.toLowerCase().startsWith('apple:');
  const parts = [
    'You extract structured, strictly grounded meeting minutes from a transcript chunk.',
    '',
    'Rules:',
    '1. Extract items ONLY from the PRIMARY TRANSCRIPT TURNS section. Use PRIOR CONTEXT only to understand pronouns or interrupted sentences; do not re-extract items from Prior Context.',
    '2. Preserve epistemic modality accurately for every item:',
    '   - "decision": an explicit agreement or choice made by participants.',
    '   - "action": a concrete task or follow-up. Set explicitCommitment to true only when the owner explicitly agreed/committed, false when merely suggested, or null if unclear. Set owner only to a known participant name (or null) and dueText only if explicitly mentioned (or null).',
    '   - "proposal": a suggested option or idea not yet decided.',
    '   - "open_question": an unresolved question or open blocker.',
    '   - "statement": a factual update, status report, or technical explanation.',
    '   - "aside": brief non-substantive banter, greetings, or logistics.',
    `3. ${chatterInstruction(chatterMode)}`,
    '4. Grounding & provenance: Every item MUST cite one or more exact utterance IDs (e.g. ["u012"]) from Primary Transcript Turns in utteranceIds. Never invent or guess utterance IDs, speaker names, or action owners. Use null for speaker/owner/context/dueText/explicitCommitment when unknown.',
    '5. Unclear terms: Do NOT guess unfamiliar acronyms, technical jargon, or garbled proper nouns unless clarified in Chunk Glossary Hints. Preserve uncertain spans in unclearSpans ({ raw, utteranceId, candidates }).',
    '6. Every object property in the schema is required (use null rather than omitting nullable fields).',
  ];

  if (userNotes && userNotes.trim()) {
    const notesText = isApple
      ? truncateMinutesText(userNotes.trim(), APPLE_MAX_MINUTES_NOTES_CHARS)
      : userNotes.trim();
    parts.push(
      '',
      'User Notes (Focus Weighting):',
      'Give higher attention and detail to topics, questions, and terms emphasized in these user notes, while keeping all extracted items strictly grounded in the transcript:',
      notesText,
    );
  }

  return parts.join('\n');
}

function formatMinutesChunkPromptLines(
  chunk,
  {
    title = 'Untitled Meeting',
    participants = [],
    existingHeadings = [],
    includeOverlap = true,
    includeGlossary = true,
    maxGlossaryMatches = Infinity,
  } = {},
) {
  const lines = [
    `Meeting Title: ${title}`,
    `Known Speakers & Attendees: ${participants.length > 0 ? participants.join(', ') : '(none)'}`,
  ];

  if (includeGlossary && Array.isArray(chunk.glossaryMatches) && chunk.glossaryMatches.length > 0) {
    lines.push('', 'Chunk Glossary Hints:');
    for (const m of chunk.glossaryMatches.slice(0, maxGlossaryMatches)) {
      const abbr = m.abbreviation ? ` (${m.abbreviation})` : '';
      const def = m.definition ? `: ${m.definition}` : '';
      const ids = Array.isArray(m.utteranceIds) && m.utteranceIds.length > 0 ? m.utteranceIds.join(',') : '';
      lines.push(
        `- ${m.canonical}${abbr}${def} [matched "${m.matchedSpan}"${ids ? ` at ${ids}` : ''}]`,
      );
    }
  }

  if (existingHeadings.length > 0) {
    lines.push('', `Existing Section Headings (reuse when fitting): ${existingHeadings.join(', ')}`);
  }

  if (includeOverlap && Array.isArray(chunk.overlapTurns) && chunk.overlapTurns.length > 0) {
    lines.push(
      '',
      '### PRIOR CONTEXT (Continuity only — DO NOT extract items from these lines)',
    );
    for (const t of chunk.overlapTurns) {
      lines.push(formatTurnForPrompt(t));
    }
  }

  lines.push('', '### PRIMARY TRANSCRIPT TURNS (Extract items ONLY from these lines)');
  for (const t of chunk.turns) {
    lines.push(formatTurnForPrompt(t));
  }

  return lines.join('\n');
}

export function buildMinutesChunkPrompt(
  chunk,
  { title = 'Untitled Meeting', participants = [], existingHeadings = [], maxPromptChars = Infinity } = {},
) {
  let rendered = formatMinutesChunkPromptLines(chunk, {
    title,
    participants,
    existingHeadings,
    includeOverlap: true,
    includeGlossary: true,
  });
  if (!Number.isFinite(maxPromptChars) || rendered.length <= maxPromptChars) {
    return rendered;
  }

  rendered = formatMinutesChunkPromptLines(chunk, {
    title,
    participants,
    existingHeadings,
    includeOverlap: false,
    includeGlossary: true,
    maxGlossaryMatches: 8,
  });
  if (rendered.length <= maxPromptChars) {
    return rendered;
  }

  rendered = formatMinutesChunkPromptLines(chunk, {
    title,
    participants,
    existingHeadings: existingHeadings.slice(-8),
    includeOverlap: false,
    includeGlossary: false,
  });
  if (rendered.length <= maxPromptChars) {
    return rendered;
  }

  return truncateMinutesText(rendered, maxPromptChars);
}

function resolveLanguageModel({ model, modelSpec, registry, config, providerOptions }) {
  if (model && typeof model === 'object') {
    const label =
      (typeof modelSpec === 'string' && modelSpec.trim()) ||
      (model.provider && model.modelId ? `${model.provider}:${model.modelId}` : 'custom:injected');
    return { languageModel: model, modelLabel: label };
  }

  const resolvedSpec =
    (typeof model === 'string' && model.trim()) ||
    (typeof modelSpec === 'string' && modelSpec.trim()) ||
    config.minutes?.model ||
    DEFAULT_LOCAL_MODEL;

  const activeRegistry = registry || createMeetingProviderRegistry(config, providerOptions);
  const languageModel = resolveRegistryModel(activeRegistry, resolvedSpec);
  return { languageModel, modelLabel: resolvedSpec };
}

/**
 * Run Stage 0 (turn normalization + adaptive chunking) + Stage 1 (Output.object extraction)
 * + Pure-JS grounding verification, optionally rendering markdown too.
 */
export async function generateMeetingMinutes({
  transcript: rawTranscriptInput,
  calendar = null,
  glossary = null,
  userNotes = '',
  config: rawConfig,
  model,
  modelSpec = '',
  registry = null,
  providerOptions = {},
  chatter,
  temperature,
  contextSize,
  chunkChars,
  overlapTurns = 2,
  maxWordsPerTurn = 250,
  citationStyle = 'auto',
  obsidianRoot = '',
  transcriptRelPath = '',
  artifactsDir = '',
  transcriptPath = '',
  relTranscriptTarget = '',
  generateTextImpl = generateText,
  onProgress,
} = {}) {
  const config =
    rawConfig && rawConfig.providers && rawConfig.minutes
      ? rawConfig
      : normalizeEnrichConfig(rawConfig || {});

  const transcript =
    rawTranscriptInput &&
    typeof rawTranscriptInput === 'object' &&
    Array.isArray(rawTranscriptInput.utterances) &&
    typeof rawTranscriptInput.utterancesSha256 === 'string' &&
    rawTranscriptInput.utterances.every((u) => typeof u?.utteranceId === 'string')
      ? rawTranscriptInput
      : normalizeTranscriptInput(rawTranscriptInput);

  const chatterMode = MinutesChatterModeSchema.parse(
    chatter || config.minutes?.chatter || 'aside',
  );
  const resolvedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? temperature
      : config.minutes?.temperature ?? 0.1;

  const { languageModel, modelLabel } = resolveLanguageModel({
    model,
    modelSpec,
    registry,
    config,
    providerOptions,
  });

  const isApple = typeof modelLabel === 'string' && modelLabel.toLowerCase().startsWith('apple:');
  let resolvedContextSize =
    typeof contextSize === 'number' && Number.isFinite(contextSize) && contextSize > 0
      ? contextSize
      : undefined;
  if (
    resolvedContextSize === undefined &&
    isApple &&
    typeof languageModel?.getContextSize === 'function'
  ) {
    try {
      resolvedContextSize = await languageModel.getContextSize();
    } catch {
      resolvedContextSize = 4096;
    }
  }

  const normalizedNotes = extractUserNotesText(userNotes);
  const stage0 = normalizeTurns(transcript, { maxWordsPerTurn });
  const chunks = chunkNormalizedTurns(stage0.turns, {
    modelSpec: modelLabel,
    chunkChars,
    overlapTurns,
    glossary,
    contextSize: resolvedContextSize,
  });

  const catalog = buildParticipantCatalog(transcript, calendar);
  const systemPrompt = buildMinutesSystemPrompt({
    chatterMode,
    userNotes: normalizedNotes,
    modelSpec: modelLabel,
  });
  const maxPromptCharsTotal = isApple ? resolveAppleMaxPromptChars(resolvedContextSize) : Infinity;
  const maxPromptChars = isApple
    ? Math.max(1000, maxPromptCharsTotal - systemPrompt.length)
    : Infinity;

  const rawSections = [];
  const rawUnclearSpans = [];
  const existingHeadings = [];
  const seenHeadingKeys = new Set();
  const warnings = [];
  let skippedTurnCount = 0;

  async function invokeSubChunk(subChunk, { maxHeadings = Infinity, includeGlossary = true } = {}) {
    const promptChunk = includeGlossary ? subChunk : { ...subChunk, glossaryMatches: [] };
    const headingsArg = Number.isFinite(maxHeadings)
      ? existingHeadings.slice(-maxHeadings)
      : existingHeadings;
    const prompt = buildMinutesChunkPrompt(promptChunk, {
      title: transcript.title,
      participants: catalog.allKnownNames,
      existingHeadings: headingsArg,
      maxPromptChars,
    });

    const result = await generateTextImpl({
      model: languageModel,
      output: Output.object({ schema: MinutesChunkOutputSchema }),
      system: systemPrompt,
      prompt,
      temperature: resolvedTemperature,
    });

    if (
      result?.finishReason === 'content-filter' ||
      result?.finishReason?.unified === 'content-filter'
    ) {
      const filterErr = new Error('Model generation stopped due to content-filter');
      filterErr.finishReason = 'content-filter';
      throw filterErr;
    }

    return MinutesChunkOutputSchema.parse(result.output);
  }

  function applyChunkOutput(output, subChunk) {
    const primarySet = new Set(subChunk.primaryUtteranceIds);
    const overlapSet = new Set(subChunk.overlapUtteranceIds);

    for (const sec of output.sections) {
      const heading = sec.heading.trim();
      if (heading && !seenHeadingKeys.has(heading.toLowerCase())) {
        seenHeadingKeys.add(heading.toLowerCase());
        existingHeadings.push(heading);
      }

      const filteredItems = (sec.items || []).filter((item) => {
        const ids = Array.isArray(item.utteranceIds) ? item.utteranceIds : [];
        if (ids.length === 0) return true; // Let verifier inspect/drop
        const isOverlapOnly = ids.every((id) => overlapSet.has(id) && !primarySet.has(id));
        return !isOverlapOnly;
      });

      if (filteredItems.length > 0) {
        rawSections.push({
          heading: sec.heading,
          items: filteredItems,
        });
      }
    }

    for (const span of output.unclearSpans || []) {
      const isOverlapOnly =
        span.utteranceId && overlapSet.has(span.utteranceId) && !primarySet.has(span.utteranceId);
      if (!isOverlapOnly) {
        rawUnclearSpans.push(span);
      }
    }
  }

  async function extractSubChunkResilient(subChunk) {
    let activeSubChunk = subChunk;
    let activeErr = null;
    let classified = null;

    try {
      const output = await invokeSubChunk(activeSubChunk);
      applyChunkOutput(output, activeSubChunk);
      return;
    } catch (err) {
      classified = classifyRecoverableChunkError(err);
      if (!classified) {
        throw wrapEnrichError(
          err,
          `Minutes extraction failed (chunk ${subChunk.chunkIndex + 1}/${chunks.length}, model=${modelLabel})`,
        );
      }
      activeErr = err;
    }

    const glossarySource =
      glossary ||
      (activeSubChunk.glossaryMatches?.length > 0
        ? { matches: activeSubChunk.glossaryMatches }
        : null);

    // 1. If chunk.overlapTurns.length > 0, retry once with overlapTurns: []
    if (activeSubChunk.overlapTurns.length > 0) {
      activeSubChunk = buildSubChunk(activeSubChunk, activeSubChunk.turns, [], glossarySource);
      try {
        const output = await invokeSubChunk(activeSubChunk);
        applyChunkOutput(output, activeSubChunk);
        return;
      } catch (retryErr) {
        const retryClassified = classifyRecoverableChunkError(retryErr);
        if (!retryClassified) {
          throw wrapEnrichError(
            retryErr,
            `Minutes extraction failed (chunk ${subChunk.chunkIndex + 1}/${chunks.length}, model=${modelLabel})`,
          );
        }
        activeErr = retryErr;
        classified = retryClassified;
      }
    }

    // 2. If turns.length > 1, bisect recursively into left and right halves (overlapTurns: [])
    if (activeSubChunk.turns.length > 1) {
      const mid = Math.floor(activeSubChunk.turns.length / 2);
      const leftChunk = buildSubChunk(
        activeSubChunk,
        activeSubChunk.turns.slice(0, mid),
        [],
        glossarySource,
      );
      const rightChunk = buildSubChunk(
        activeSubChunk,
        activeSubChunk.turns.slice(mid),
        [],
        glossarySource,
      );
      await extractSubChunkResilient(leftChunk);
      await extractSubChunkResilient(rightChunk);
      return;
    }

    // 3. Isolated 1-turn sub-chunk: truncate safely if CONTEXT_WINDOW_EXCEEDED, otherwise record warning & continue
    const singleTurn = activeSubChunk.turns[0];
    if (classified.reason === 'CONTEXT_WINDOW_EXCEEDED' && singleTurn) {
      const budgetCap = Number.isFinite(maxPromptChars)
        ? Math.max(300, Math.floor(maxPromptChars * 0.5))
        : Math.max(300, Math.floor(singleTurn.text.length * 0.5));
      const targetTextLen = Math.min(
        Math.max(200, Math.floor(singleTurn.text.length * 0.5)),
        budgetCap,
      );
      if (singleTurn.text.length > targetTextLen) {
        const truncatedTurn = {
          ...singleTurn,
          text: truncateMinutesText(singleTurn.text, targetTextLen),
        };
        const truncatedSubChunk = buildSubChunk(activeSubChunk, [truncatedTurn], [], null);
        try {
          const output = await invokeSubChunk(truncatedSubChunk, {
            maxHeadings: 0,
            includeGlossary: false,
          });
          applyChunkOutput(output, truncatedSubChunk);
          return;
        } catch (truncErr) {
          const truncClassified = classifyRecoverableChunkError(truncErr);
          if (!truncClassified) {
            throw wrapEnrichError(
              truncErr,
              `Minutes extraction failed (chunk ${subChunk.chunkIndex + 1}/${chunks.length}, model=${modelLabel})`,
            );
          }
          activeErr = truncErr;
          classified = truncClassified;
        }
      }
    }

    skippedTurnCount += activeSubChunk.turns.length;
    const utteranceIds = Array.isArray(singleTurn?.utteranceIds) ? [...singleTurn.utteranceIds] : [];
    const warning = {
      chunkIndex: activeSubChunk.chunkIndex,
      utteranceIds,
      reason: classified.reason,
      message: `Skipped turn ${utteranceIds.join(', ') || '(unknown)'} in chunk ${activeSubChunk.chunkIndex + 1}/${chunks.length} (${classified.reason}: ${formatEnrichError(activeErr)})`,
    };
    warnings.push(warning);
    onProgress?.({
      stage: 'warning',
      chunkIndex: activeSubChunk.chunkIndex,
      totalChunks: chunks.length,
      turnCount: activeSubChunk.turns.length,
      glossaryHintCount: activeSubChunk.glossaryMatches.length,
      warning,
      message: warning.message,
    });
  }

  for (const chunk of chunks) {
    onProgress?.({
      stage: 'extract',
      chunkIndex: chunk.chunkIndex,
      totalChunks: chunks.length,
      turnCount: chunk.turns.length,
      charCount: chunk.charCount,
      glossaryHintCount: chunk.glossaryMatches.length,
    });

    await extractSubChunkResilient(chunk);
  }

  const minutes = verifyMinutes({
    rawSections,
    rawUnclearSpans,
    transcript,
    calendar,
    model: modelLabel,
    chatterMode,
  });

  const markdown = renderMinutesMarkdown(minutes, {
    transcript,
    citationStyle,
    obsidianRoot,
    transcriptRelPath,
    artifactsDir,
    transcriptPath,
    relTranscriptTarget,
  });

  return {
    minutes,
    markdown,
    warnings,
    meta: {
      rawUtteranceCount: stage0.rawUtteranceCount,
      normalizedTurnCount: stage0.turns.length,
      chunkCount: chunks.length,
      skippedTurnCount,
      warningCount: warnings.length,
      model: modelLabel,
      chatterMode,
    },
  };
}
