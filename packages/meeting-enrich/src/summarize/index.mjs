import path from 'node:path';
import { generateText } from 'ai';

import { DEFAULT_LOCAL_MODEL, normalizeEnrichConfig } from '../config.mjs';
import { normalizeTranscriptInput } from '../input.mjs';
import { formatEnrichError, wrapEnrichError } from '../providers/errors.mjs';
import { createMeetingProviderRegistry, resolveRegistryModel } from '../providers/registry.mjs';
import {
  assessTranscriptSubstance,
  extractUserNotes,
  hasMinutesLinkInNote,
  parseNoteEmphasis,
} from './notes.mjs';
import {
  postprocessSummaryMarkdown,
  resolveMinutesLinkTarget,
} from './postprocess.mjs';
import {
  buildSummarizeSystemPrompt,
  buildSummarizeUserPrompt,
  computeLengthBudget,
  normalizeSummarizePreset,
} from './prompts.mjs';
import {
  SUMMARY_TOO_BRIEF,
  applySummaryWithRevisionGuard,
  classifySummaryFile,
  promoteCandidateSummary,
  readEnrichStateFile,
  readFileIfExists,
  resolveEnrichArtifactLayout,
  sha256Hex,
  writeEnrichStateAtomic,
  writeFileAtomic,
} from './revision.mjs';

export * from './notes.mjs';
export * from './prompts.mjs';
export * from './postprocess.mjs';
export * from './revision.mjs';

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
    config.summarize?.model ||
    DEFAULT_LOCAL_MODEL;

  const activeRegistry = registry || createMeetingProviderRegistry(config, providerOptions);
  const languageModel = resolveRegistryModel(activeRegistry, resolvedSpec);
  return { languageModel, modelLabel: resolvedSpec };
}

function resolveTranscriptTarget({
  citationStyle = 'auto',
  obsidianRoot = '',
  artifactsDir = '',
  transcriptPath = '',
  transcriptRelPath = '',
  relTranscriptTarget = '',
  sessionId = '',
}) {
  if (citationStyle === 'standalone') return '';
  if (typeof relTranscriptTarget === 'string' && relTranscriptTarget.trim()) {
    const posix = relTranscriptTarget.trim().split(path.sep).join('/');
    return posix.endsWith('.md') ? posix.slice(0, -3) : posix;
  }
  if (typeof transcriptRelPath === 'string' && transcriptRelPath.trim()) {
    const posix = transcriptRelPath.trim().split(path.sep).join('/');
    return posix.endsWith('.md') ? posix.slice(0, -3) : posix;
  }
  if (!obsidianRoot) return '';
  const rootAbs = path.resolve(obsidianRoot);
  const targetAbs = transcriptPath
    ? path.resolve(transcriptPath)
    : artifactsDir && sessionId
      ? path.resolve(artifactsDir, `${sessionId}-transcript.md`)
      : '';
  if (!targetAbs) return '';
  const rel = path.relative(rootAbs, targetAbs).split(path.sep).join('/');
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return '';
  return rel.endsWith('.md') ? rel.slice(0, -3) : rel;
}

/**
 * Grounded Stage 2 Markdown summary synthesis with:
 * - Empty-bullet-safe `## Notes` extraction & `<5`w / `<160`c substance guard
 * - Presets (`auto`, `standup`, `1on1`, `review`, `interview`) + `--instructions`
 * - Dynamic length scaling, `## Notes` emphasis weighting, glossary/confusion-pairs normalization
 * - `links.v1` weaving, `^u###` validation, preamble/fence stripping, plain wikilink minutes footer
 * - Detached-safe user-edit revision guard (`USER_EDITED_SUMMARY`)
 */
export async function generateMeetingSummary({
  transcript: rawTranscriptInput = null,
  minutes = null,
  calendar = null,
  glossary = null,
  links = null,
  confusionPairs = [],
  userNotes = '',
  parentNoteMarkdown = null,
  config: rawConfig = null,
  model,
  modelSpec = '',
  registry = null,
  providerOptions = {},
  preset,
  instructions = '',
  temperature,
  contextSize,
  force = false,
  citationStyle = 'auto',
  obsidianRoot = '',
  artifactsDir = '',
  transcriptPath = '',
  transcriptRelPath = '',
  relTranscriptTarget = '',
  minutesPath = '',
  minutesRelPath = '',
  summaryPath = '',
  enrichStatePath = '',
  allowOverwriteEdited = false,
  candidateMeta = null,
  updateStatusOnWrite = true,
  now = () => Date.now(),
  generateTextImpl = generateText,
  onProgress,
} = {}) {
  const config =
    rawConfig && rawConfig.providers && rawConfig.summarize
      ? rawConfig
      : normalizeEnrichConfig(rawConfig || {});

  let transcript = null;
  if (rawTranscriptInput) {
    transcript =
      typeof rawTranscriptInput === 'object' &&
      Array.isArray(rawTranscriptInput.utterances) &&
      typeof rawTranscriptInput.utterancesSha256 === 'string' &&
      rawTranscriptInput.utterances.every((u) => typeof u?.utteranceId === 'string')
        ? rawTranscriptInput
        : normalizeTranscriptInput(rawTranscriptInput);
  }

  if (!transcript && !minutes) {
    throw new Error('generateMeetingSummary requires either transcript or minutes input.');
  }

  const sessionId = transcript?.sessionId || minutes?.sessionId || 'session';
  const effectiveParentNote =
    typeof parentNoteMarkdown === 'string'
      ? parentNoteMarkdown
      : typeof userNotes === 'string'
        ? userNotes
        : '';

  // 1. Substance guard (with empty-bullet-safe ## Notes check)
  const substance = assessTranscriptSubstance({
    transcript,
    minutes,
    userNotes: effectiveParentNote || userNotes,
    force,
  });

  if (!substance.sufficient) {
    let written = false;
    let writtenSummaryPath = summaryPath ? path.resolve(summaryPath) : null;
    let stubSha = null;

    if (summaryPath) {
      const layout = resolveEnrichArtifactLayout({ sessionId, summaryPath, artifactsDir });
      const statePath = enrichStatePath ? path.resolve(enrichStatePath) : layout.enrichStatePath;
      const existingState = statePath ? await readEnrichStateFile(statePath) : null;
      const currentContent = await readFileIfExists(layout.summaryPath);
      const classification = classifySummaryFile(currentContent, existingState);
      writtenSummaryPath = layout.summaryPath;
      stubSha = existingState?.lastGeneratedSummarySha256 || null;

      if (
        classification === 'missing' ||
        classification === 'empty' ||
        classification === 'placeholder'
      ) {
        await writeFileAtomic(layout.summaryPath, SUMMARY_TOO_BRIEF);
        stubSha = sha256Hex(SUMMARY_TOO_BRIEF);
        written = true;

        if (statePath) {
          const isoNow = new Date(now()).toISOString();
          const baseState = existingState || {
            schemaVersion: 'enrich-state.v1',
            sessionId,
          };
          await writeEnrichStateAtomic(statePath, {
            ...baseState,
            schemaVersion: baseState.schemaVersion || 'enrich-state.v1',
            sessionId,
            ...(updateStatusOnWrite
              ? {
                  status: 'done',
                  stage: 'done',
                  progress: 1,
                  completedAt: isoNow,
                }
              : {}),
            currentSummarySha256: stubSha,
            lastGeneratedSummarySha256: stubSha,
            updatedAt: isoNow,
          });
        }
      }
    }

    return {
      ok: true,
      skipped: true,
      reason: 'insufficient_substance',
      sessionId,
      wordCount: substance.wordCount,
      formattedChars: substance.formattedChars,
      hasUserNotes: substance.hasUserNotes,
      markdown: written ? SUMMARY_TOO_BRIEF : '',
      written,
      summaryPath: writtenSummaryPath,
      lastGeneratedSummarySha256: stubSha,
      needsConfirmation: false,
      status: 'skipped',
      errorCode: null,
      guard: null,
      meta: null,
    };
  }

  // 2. Model + preset + prompt construction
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

  const normalizedPreset = normalizeSummarizePreset(preset || config.summarize?.preset || 'auto');
  const resolvedTemperature =
    typeof temperature === 'number' && Number.isFinite(temperature)
      ? temperature
      : config.summarize?.temperature ?? 0.2;

  const lengthBudget = computeLengthBudget({ transcript, minutes });
  const noteEmphasis = parseNoteEmphasis(substance.normalizedNotes);

  const effectiveRelTranscript = resolveTranscriptTarget({
    citationStyle,
    obsidianRoot,
    artifactsDir,
    transcriptPath,
    transcriptRelPath,
    relTranscriptTarget,
    sessionId,
  });

  const minutesLinkTarget =
    citationStyle === 'standalone'
      ? ''
      : resolveMinutesLinkTarget({
          obsidianRoot,
          artifactsDir,
          minutesPath,
          minutesRelPath,
          sessionId,
        });

  const hasLinks =
    Boolean(links) &&
    ((Array.isArray(links.verified) && links.verified.length > 0) ||
      (Array.isArray(links.possibleRelated) && links.possibleRelated.length > 0));

  onProgress?.({
    stage: 'summarize',
    status: 'generating',
    model: modelLabel,
    preset: normalizedPreset,
    lengthTier: lengthBudget.tier,
  });

  const systemPrompt = buildSummarizeSystemPrompt({
    preset: normalizedPreset,
    instructions,
    lengthBudget,
    noteEmphasis,
    citationStyle,
    relTranscriptTarget: effectiveRelTranscript,
    hasLinks,
    links,
    minutes,
    modelSpec: modelLabel,
  });

  const userPrompt = buildSummarizeUserPrompt({
    transcript,
    minutes,
    calendar,
    glossary,
    confusionPairs,
    links,
    noteEmphasis,
    modelSpec: modelLabel,
    systemPromptLength: systemPrompt.length,
    contextSize: resolvedContextSize,
  });

  // 3. AI SDK v7 generateText
  let result;
  try {
    result = await generateTextImpl({
      model: languageModel,
      system: systemPrompt,
      prompt: userPrompt,
      temperature: resolvedTemperature,
    });
  } catch (err) {
    throw wrapEnrichError(err, `Summary generation failed (model=${modelLabel})`);
  }

  const rawText = typeof result?.text === 'string' ? result.text : '';

  // 4. Deterministic postprocessing
  const postprocessed = postprocessSummaryMarkdown(rawText, {
    transcript,
    minutes,
    glossary,
    confusionPairs,
    links,
    citationStyle,
    obsidianRoot,
    artifactsDir,
    transcriptPath,
    relTranscriptTarget: effectiveRelTranscript,
    minutesLinkTarget,
    parentNoteMarkdown: effectiveParentNote,
    sessionId,
  });

  const meta = {
    sessionId,
    model: modelLabel,
    preset: normalizedPreset,
    lengthTier: lengthBudget.tier,
    wordCount: substance.wordCount,
    formattedChars: substance.formattedChars,
    hasUserNotes: substance.hasUserNotes,
    validCitations: postprocessed.validCitations,
    droppedCitations: postprocessed.droppedCitations,
    minutesFooterAdded:
      Boolean(minutesLinkTarget) && !hasMinutesLinkInNote(effectiveParentNote, sessionId),
  };

  // 5. Revision-guarded write if summaryPath is provided
  let guard = null;
  if (summaryPath) {
    guard = await applySummaryWithRevisionGuard({
      sessionId,
      summaryPath,
      markdown: postprocessed.markdown,
      artifactsDir,
      enrichStatePath,
      allowOverwriteEdited,
      now,
      candidateMeta,
      updateStatusOnWrite,
    });
  }

  return {
    ok: true,
    skipped: false,
    reason: null,
    sessionId,
    markdown: guard?.markdown ?? postprocessed.markdown,
    written: guard ? guard.written : false,
    needsConfirmation: guard ? guard.needsConfirmation : false,
    status: guard ? guard.status : 'generated',
    errorCode: guard ? guard.errorCode : null,
    guard,
    meta,
  };
}

export { extractUserNotes, formatEnrichError, promoteCandidateSummary };
