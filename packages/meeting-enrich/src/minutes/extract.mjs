import { Output, generateText } from 'ai';
import { z } from 'zod';
import { DEFAULT_LOCAL_MODEL, normalizeEnrichConfig } from '../config.mjs';
import { formatSafeGlossaryHintLines } from '../glossary/hints.mjs';
import { normalizeTranscriptInput } from '../input.mjs';
import { createMeetingProviderRegistry, resolveRegistryModel } from '../providers/registry.mjs';
import { formatEnrichError, wrapEnrichError } from '../providers/errors.mjs';
import {
  MinutesChatterModeSchema,
  MinutesItemSchema,
  MinutesUnclearSpanSchema,
} from '../schemas/minutes.mjs';
import { normalizeSummarizePreset, resolveAppleMaxPromptChars } from '../summarize/prompts.mjs';
import {
  chunkNormalizedTurns,
  filterGlossaryForChunk,
  formatTurnForPrompt,
  inert,
} from './chunker.mjs';
import { countWords, normalizeTurns } from './normalize.mjs';
import { renderMinutesMarkdown } from './render.mjs';
import { buildParticipantCatalog, verifyMinutes } from './verify.mjs';

export const MinutesExtractionItemSchema = MinutesItemSchema.extend({
  evidenceQuote: z.string().nullable(),
});

export const MinutesExtractionSectionSchema = z.object({
  heading: z.string(),
  items: z.array(MinutesExtractionItemSchema),
});

export const MinutesExtractionChunkOutputSchema = z.object({
  sections: z.array(MinutesExtractionSectionSchema),
  unclearSpans: z.array(MinutesUnclearSpanSchema),
});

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

function countTurnWords(turn) {
  return typeof turn?.wordCount === 'number' ? turn.wordCount : countWords(turn?.text || '');
}

function countChunkNonBackchannelWords(subChunk) {
  let words = 0;
  for (const t of subChunk.turns || []) {
    if (t?.isBackchannel) continue;
    words += countTurnWords(t);
  }
  return words;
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

const BANTER_HEADING_RE =
  /^(?:asides?|banter|small\s*talk|chit[- ]?chat|casual(?:\s+(?:chat|banter|conversation))?|opening(?:\s+(?:banter|chat|remarks|check[- ]?in))?|greetings?|audio(?:\s*\/\s*mic)?\s*checks?|mic\s*checks?|off[- ]?topic|icebreakers?)(?:\s*[&/,+-]\s*(?:asides?|banter|small\s*talk|greetings?|logistics|audio\s*checks?|casual\s*chat))*$/i;

function isBanterHeading(heading) {
  if (typeof heading !== 'string') return true;
  const trimmed = heading.trim();
  if (!trimmed) return true;
  return BANTER_HEADING_RE.test(trimmed);
}

const MAX_REFERENCE_HEADINGS = 5;
const MIN_SUBSTANTIVE_CHUNK_WORDS = 40;
const EMPTY_CHUNK_RETRY_INSTRUCTION =
  'Extract the key technical statements, questions, or decisions from these turns and cite exact [u###] IDs present in this chunk.';

const HEADING_DIVERSITY_INSTRUCTION =
  'Create a concise, accurate section heading for the actual topic in THIS chunk; reuse a prior heading ONLY when continuing that exact topic—never file unrelated technical topics under an earlier banter heading.';

const MINUTES_PRESET_GUIDANCE = Object.freeze({
  auto:
    'Preset (auto): Extract substantive statements including mentoring/process coaching blocks, strategic/architectural rationale monologues, scheduled follow-up milestones, and team/ownership rosters — do NOT silently skip multi-minute contiguous blocks in chunks.',
  standup:
    'Preset (standup): Emphasize per-person status updates, active blockers, dependencies, and immediate next-day priorities.',
  '1on1':
    'Preset (1on1): Extract mentoring/process coaching blocks, feedback, strategic/architectural rationale monologues, career/support threads, scheduled follow-up milestones, and team/ownership rosters — do NOT silently skip multi-minute contiguous blocks in chunks. Keep multi-turn architectural divergence critiques as their own "statement" items rather than folding them into preceding hardware bullets.',
  review:
    'Preset (review): Explicitly capture decision/failover criteria, architecture and naming trade-offs, risks/objections, and design questions together with their answers.',
  interview:
    'Preset (interview): Explicitly extract candidate negative signals, uncertainty/hedging (e.g. "I\'m not too sure", "just slightly"), incorrect technical assumptions, how candidates justify design choices (noting arbitrary or hard-coded heuristics and gaps exposed when probed), and interviewer hints alongside demonstrated candidate strengths; compress extended interviewer side-anecdotes into brief context statements.',
});

export function buildMinutesSystemPrompt({
  chatterMode = 'aside',
  preset = 'auto',
  userNotes = '',
  modelSpec = '',
} = {}) {
  const isApple = typeof modelSpec === 'string' && modelSpec.toLowerCase().startsWith('apple:');
  const normalizedPreset = normalizeSummarizePreset(preset);
  const parts = [
    'You extract structured, strictly grounded meeting minutes from a transcript chunk.',
    '',
    'Rules:',
    '1. Extract items ONLY from the PRIMARY TRANSCRIPT TURNS section. Use PRIOR CONTEXT only to understand pronouns or interrupted sentences; do not re-extract items from Prior Context.',
    '2. Preserve epistemic modality accurately for every item:',
    '   - "decision": an explicit agreement or choice made by participants. EXCLUDE from "decision" (route to "open_question", "proposal", or "statement"): (a) deferrals or non-decisions (e.g. "before deciding anything", "let\'s see before deciding", "hold off"), (b) bare rejected proposals with no adopted replacement (e.g. "okay Monday\'s out", "then not Monday"), and (c) ephemeral UI, spreadsheet, or rating tool entries (e.g. "Input 0.5 into the costing tool", "rate each criterion").',
    '   - "action": a concrete future task or follow-up that still needs to be done. EXCLUDE tasks already completed live on the call (e.g. "I booked it", "I already merged it") and rhetorical complaints/questions (e.g. "How do I disable...?"). Do NOT silently drop role-delegated wrap-up assignments addressed to functional roles (e.g. "Industrial Designer", "User Interface Designer", "Marketing") — resolve the speaker role if mapped earlier in the call, or emit modality "action" (with owner: null, keeping the role label in item.text, and explicitCommitment: false) or "statement". Do NOT emit committed actions (explicitCommitment: true) for third-party/non-attendee mentions without participant agreement, directives or one-sided suggestions where the named person pivots without confirming, declines, or gives no verbal acceptance (use "proposal" or explicitCommitment: false, NEVER true), vague closing sign-off reiterations (e.g. "I\'ll send you those things" — use "statement" or explicitCommitment: false), or items whose commitment verb sits inside an unclearSpans garble or carries deferral qualifiers ("non-MVP", "post-MVP", "follow-up might" — preserve the deferral qualifier verbatim in item.text and set explicitCommitment: false). Set explicitCommitment to true only when the owner explicitly agreed/committed, false when merely suggested/deferred, or null if unclear. Set owner strictly to the person who will execute the task (NOT a speaker telling someone else what "you\'d have to do"), using a known participant name or null, and dueText only if explicitly mentioned (or null).',
    '   - "proposal": a suggested option or idea not yet decided.',
    '   - "open_question": an unresolved question or open blocker.',
    '   - "statement": a factual update, status report, technical/strategic rationale, mentoring/coaching point, scheduled follow-up milestone, team/ownership roster, or live completion reported during the call (e.g. "I booked a meeting", "I just merged it", "I found the script") so downstream synthesis knows earlier tasks are already done.',
    '   - "aside": brief non-substantive banter, greetings, or logistics.',
    `3. ${chatterInstruction(chatterMode)}`,
    '4. Prose & fields: Write every item.text as crisp, complete third-person prose (NO raw "um"/"uh" fillers, stammers, false starts, or broken sentence fragments). Set context to null unless adding genuinely distinct precedent or constraint (NEVER duplicate or paraphrase item.text). Set owner ONLY on "action", "proposal", or "decision" items; owner MUST be null on "statement", "open_question", and "aside" items.',
    '5. Grounding & provenance: Every item MUST cite 1–3 exact utterance IDs (e.g. ["u012"]) from Primary Transcript Turns in utteranceIds (never dump bloated 10+ turn spans). For every "decision" and "action" item, set evidenceQuote to a short 3–12 word verbatim quote copied from the cited turn(s) (or null when unavailable/other modalities). When extracting from a stitched multi-ID turn (e.g. [u224,u226]), include ALL constituent IDs (["u224", "u226"]) that support the item. Never invent or guess utterance IDs, speaker names, or action owners. Use null for speaker/owner/context/dueText/explicitCommitment/evidenceQuote when unknown.',
    '6. Unclear terms & ASR anomalies: NEVER write unverified repository slugs, company/vendor names, or invented acronym expansions into item.text (e.g., never convert garbled speech into an invented `*-software` repo slug, guessed database/company brand, or fabricated full name for an undefined acronym) unless explicitly clarified in Chunk Glossary Hints. Preserve the spoken/uncertain phrase verbatim in item.text (or describe generically) rather than silently adopting speculative guesses from unclearSpans.candidates, and put speculative candidates ONLY in unclearSpans ({ raw, utteranceId, candidates }). Never copy raw nonsensical ASR garbles already flagged in unclearSpans into prose as literal established fact—either hedge them explicitly as unclear phrasing or generalize from surrounding context. Also do not literalize paradoxical ASR splits when adjacent turns confirm the intended word (e.g. "non-board" when context confirms "onboard").',
    '7. Every object property in the schema is required (use null rather than omitting nullable fields).',
    `8. ${MINUTES_PRESET_GUIDANCE[normalizedPreset]}`,
  ];

  // Keep userNotes strictly in Stage 2 for apple:system so Stage 1 cannot copy notes into minutes.json with fake citations.
  if (!isApple && userNotes && userNotes.trim()) {
    parts.push(
      '',
      'User Notes (Focus Weighting):',
      'Give higher attention and detail to topics, questions, and terms emphasized in these user notes, while keeping all extracted items strictly grounded in the transcript:',
      userNotes.trim(),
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
    includeHeadingInstruction = true,
    maxGlossaryMatches = Infinity,
    retryInstruction = '',
  } = {},
) {
  const safeTitle = inert(title).trim() || 'Untitled Meeting';
  const safeParticipants = participants.map((p) => inert(p).trim()).filter(Boolean);
  const lines = [
    `Meeting Title: ${safeTitle}`,
    `Known Speakers & Attendees: ${safeParticipants.length > 0 ? safeParticipants.join(', ') : '(none)'}`,
  ];

  const safeGlossaryHintLines = includeGlossary
    ? formatSafeGlossaryHintLines({ matches: chunk.glossaryMatches }, [], {
        maxGlossaryLines: maxGlossaryMatches,
      })
    : [];
  if (safeGlossaryHintLines.length > 0) {
    lines.push('', 'Chunk Glossary Hints:', ...safeGlossaryHintLines);
  }

  const referenceHeadings = (Array.isArray(existingHeadings) ? existingHeadings : [])
    .map((h) => (typeof h === 'string' ? h.trim() : ''))
    .filter((h) => h && !isBanterHeading(h))
    .slice(-MAX_REFERENCE_HEADINGS);

  if (referenceHeadings.length > 0) {
    lines.push(
      '',
      `Existing Section Headings (optional reference hints only): ${referenceHeadings.join(', ')}`,
    );
    if (includeHeadingInstruction) {
      lines.push(HEADING_DIVERSITY_INSTRUCTION);
    }
  } else if (includeHeadingInstruction) {
    lines.push('', HEADING_DIVERSITY_INSTRUCTION);
  }

  if (typeof retryInstruction === 'string' && retryInstruction.trim()) {
    lines.push('', `Focus Instruction: ${retryInstruction.trim()}`);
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
  {
    title = 'Untitled Meeting',
    participants = [],
    existingHeadings = [],
    maxPromptChars = Infinity,
    includeHeadingInstruction = true,
    retryInstruction = '',
  } = {},
) {
  let rendered = formatMinutesChunkPromptLines(chunk, {
    title,
    participants,
    existingHeadings,
    includeOverlap: true,
    includeGlossary: true,
    includeHeadingInstruction,
    retryInstruction,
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
    includeHeadingInstruction,
    maxGlossaryMatches: 8,
    retryInstruction,
  });
  if (rendered.length <= maxPromptChars) {
    return rendered;
  }

  rendered = formatMinutesChunkPromptLines(chunk, {
    title,
    participants,
    existingHeadings: [],
    includeOverlap: false,
    includeGlossary: false,
    includeHeadingInstruction: false,
    retryInstruction,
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
  preset,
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
  const resolvedPreset = normalizeSummarizePreset(preset || config.summarize?.preset || 'auto');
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

  const normalizedNotes = isApple ? '' : extractUserNotesText(userNotes);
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
    preset: resolvedPreset,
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

  async function invokeSubChunk(
    subChunk,
    { maxHeadings = Infinity, includeGlossary = true, retryInstruction = '' } = {},
  ) {
    const promptChunk = includeGlossary ? subChunk : { ...subChunk, glossaryMatches: [] };
    const headingsArg = Number.isFinite(maxHeadings)
      ? existingHeadings.slice(-maxHeadings)
      : existingHeadings;
    const prompt = buildMinutesChunkPrompt(promptChunk, {
      title: transcript.title,
      participants: catalog.allKnownNames,
      existingHeadings: headingsArg,
      maxPromptChars,
      includeHeadingInstruction: maxHeadings !== 0,
      retryInstruction,
    });

    const result = await generateTextImpl({
      model: languageModel,
      output: Output.object({ schema: MinutesExtractionChunkOutputSchema }),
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

    return MinutesExtractionChunkOutputSchema.parse(result.output);
  }

  function prepareChunkOutput(output, subChunk) {
    const primarySet = new Set(subChunk.primaryUtteranceIds);
    const overlapSet = new Set(subChunk.overlapUtteranceIds);
    const sections = [];
    const headingCandidates = [];
    const unclearSpans = [];

    for (const sec of output.sections) {
      const filteredItems = (sec.items || []).filter((item) => {
        const ids = Array.isArray(item.utteranceIds) ? item.utteranceIds : [];
        if (ids.length === 0) return true; // Let verifier inspect/drop
        const isOverlapOnly = ids.every((id) => overlapSet.has(id) && !primarySet.has(id));
        return !isOverlapOnly;
      });

      const heading = sec.heading.trim();
      const hasSubstantiveItem = filteredItems.some((item) => item?.modality !== 'aside');
      if (heading && hasSubstantiveItem && !isBanterHeading(heading)) {
        headingCandidates.push(heading);
      }

      if (filteredItems.length > 0) {
        sections.push({
          heading: sec.heading,
          items: filteredItems,
        });
      }
    }

    for (const span of output.unclearSpans || []) {
      const isOverlapOnly =
        span.utteranceId && overlapSet.has(span.utteranceId) && !primarySet.has(span.utteranceId);
      if (!isOverlapOnly) {
        unclearSpans.push(span);
      }
    }

    return { sections, headingCandidates, unclearSpans };
  }

  function countVerifiedChunkItems(sections) {
    if (!Array.isArray(sections) || sections.length === 0) return 0;
    const verified = verifyMinutes({
      rawSections: sections,
      rawUnclearSpans: [],
      transcript,
      normalizedTurns: stage0.turns,
      calendar,
      model: modelLabel,
      chatterMode,
    });
    let total = 0;
    for (const sec of verified.sections) {
      total += sec.items.length;
    }
    return total;
  }

  function commitChunkOutput(prepared) {
    for (const heading of prepared.headingCandidates) {
      const key = heading.toLowerCase();
      if (!seenHeadingKeys.has(key)) {
        seenHeadingKeys.add(key);
        existingHeadings.push(heading);
      }
    }
    for (const sec of prepared.sections) {
      rawSections.push(sec);
    }
    for (const span of prepared.unclearSpans) {
      rawUnclearSpans.push(span);
    }
  }

  async function runChunkWithEmptyRecovery(targetChunk, invokeOpts = {}) {
    const output = await invokeSubChunk(targetChunk, invokeOpts);
    const prepared = prepareChunkOutput(output, targetChunk);
    const verifiedCount = countVerifiedChunkItems(prepared.sections);
    const nonBackchannelWords = countChunkNonBackchannelWords(targetChunk);

    if (verifiedCount > 0 || nonBackchannelWords < MIN_SUBSTANTIVE_CHUNK_WORDS) {
      commitChunkOutput(prepared);
      return;
    }

    const glossarySource =
      glossary ||
      (targetChunk.glossaryMatches?.length > 0
        ? { matches: targetChunk.glossaryMatches }
        : null);
    const retryChunk =
      targetChunk.overlapTurns.length > 0
        ? buildSubChunk(targetChunk, targetChunk.turns, [], glossarySource)
        : targetChunk;

    let retryPrepared = null;
    let retryVerifiedCount = 0;
    try {
      const retryOutput = await invokeSubChunk(retryChunk, {
        maxHeadings: 0,
        includeGlossary: invokeOpts.includeGlossary !== false,
        retryInstruction: EMPTY_CHUNK_RETRY_INSTRUCTION,
      });
      retryPrepared = prepareChunkOutput(retryOutput, retryChunk);
      retryVerifiedCount = countVerifiedChunkItems(retryPrepared.sections);
    } catch (retryErr) {
      const retryClassified = classifyRecoverableChunkError(retryErr);
      if (!retryClassified) {
        throw retryErr;
      }
    }

    if (retryVerifiedCount > 0) {
      commitChunkOutput(retryPrepared);
      return;
    }

    commitChunkOutput(retryPrepared || prepared);
    const utteranceIds = [...targetChunk.primaryUtteranceIds];
    const warning = {
      chunkIndex: targetChunk.chunkIndex,
      utteranceIds,
      reason: 'empty_substantive_chunk',
      message: `Substantive chunk ${targetChunk.chunkIndex + 1}/${chunks.length} (${utteranceIds.join(', ') || '(unknown)'}) yielded 0 valid items after retry (${nonBackchannelWords} non-backchannel words)`,
    };
    warnings.push(warning);
    onProgress?.({
      stage: 'warning',
      chunkIndex: targetChunk.chunkIndex,
      totalChunks: chunks.length,
      turnCount: targetChunk.turns.length,
      glossaryHintCount: targetChunk.glossaryMatches.length,
      warning,
      message: warning.message,
    });
  }

  async function extractSubChunkResilient(subChunk) {
    let activeSubChunk = subChunk;
    let activeErr = null;
    let classified = null;

    try {
      await runChunkWithEmptyRecovery(activeSubChunk);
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
        await runChunkWithEmptyRecovery(activeSubChunk);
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
          await runChunkWithEmptyRecovery(truncatedSubChunk, {
            maxHeadings: 0,
            includeGlossary: false,
          });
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
    normalizedTurns: stage0.turns,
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
      preset: resolvedPreset,
    },
  };
}
