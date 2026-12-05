import fsp from 'node:fs/promises';
import os from 'node:os';
import process from 'node:process';

import {
  exportGoogleDocText,
  extractRelatedCalendarTerms,
  fetchRelatedCalendarTerms,
  matchMeetingCalendar,
  toCalendarV1Payload,
  writeJsonAtomic,
} from '../calendar/index.mjs';
import { loadEnrichConfig } from '../config.mjs';
import {
  buildOrLoadGlossaryIndex,
  fingerprintGlossaryInputs,
  loadConfusionPairs,
  matchTranscriptGlossary,
} from '../glossary/index.mjs';
import { readTranscriptInput } from '../input.mjs';
import { DEFAULT_ALLOWED_COMMANDS, discoverMeetingLinks } from '../link/index.mjs';
import { generateMeetingMinutes, writeFileAtomic } from '../minutes/index.mjs';
import { formatEnrichError, wrapEnrichError } from '../providers/errors.mjs';
import { CalendarV1Schema } from '../schemas/calendar.mjs';
import { GlossaryV1Schema } from '../schemas/glossary.mjs';
import { LinksV1Schema } from '../schemas/links.mjs';
import { MinutesV1Schema } from '../schemas/minutes.mjs';
import {
  assessTranscriptSubstance,
  extractUserNotes,
  generateMeetingSummary,
  hasMinutesLinkInNote,
  normalizeSummarizePreset,
  promoteCandidateSummary,
} from '../summarize/index.mjs';
import { readFileIfExists, sha256Hex } from '../summarize/revision.mjs';
import {
  CANONICAL_STAGES,
  parseMeetEnvironment,
  parseStagesList,
  resolveSessionPaths,
} from './env.mjs';
import {
  computeStageProgress,
  createRunStateBase,
  loadEnrichState,
  persistEnrichState,
  sha256Json,
  sha256Text,
} from './state.mjs';

async function readOptionalValidatedJson(filePath, schema) {
  if (!filePath) return null;
  const raw = await readFileIfExists(filePath);
  if (raw === null || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return schema.parse(parsed);
  } catch {
    return null;
  }
}

async function fileExists(filePath) {
  if (!filePath) return false;
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

function mergeUniqueRoots(listA = [], listB = []) {
  const out = [];
  const seen = new Set();
  for (const r of [...listA, ...listB]) {
    if (typeof r !== 'string' || !r.trim()) continue;
    if (!seen.has(r)) {
      seen.add(r);
      out.push(r);
    }
  }
  return out;
}

function buildBoundedImplicitContext({
  matchedNotes = [],
  attachedDocs = [],
  siblingEvents = [],
  maxChars = 1800,
} = {}) {
  const hasNotes = Array.isArray(matchedNotes) && matchedNotes.length > 0;
  const hasDocs = Array.isArray(attachedDocs) && attachedDocs.length > 0;
  const hasSiblings = Array.isArray(siblingEvents) && siblingEvents.length > 0;
  if (!hasNotes && !hasDocs && !hasSiblings) {
    return null;
  }

  const lines = [];
  if (hasNotes) {
    lines.push('Prior Vault Notes:');
    for (const note of matchedNotes.slice(0, 3)) {
      const snippet = typeof note.excerpt === 'string' ? note.excerpt.slice(0, 220).trim() : '';
      lines.push(`- ${note.title || note.relPath}: ${snippet}`);
    }
  }
  if (hasDocs) {
    lines.push('Attached Calendar Docs:');
    for (const doc of attachedDocs.slice(0, 2)) {
      const snippet = typeof doc.text === 'string' ? doc.text.slice(0, 320).trim() : '';
      lines.push(`- ${doc.title || doc.fileId}: ${snippet}`);
    }
  }
  if (hasSiblings) {
    const titles = siblingEvents
      .map((s) => s?.title)
      .filter(Boolean)
      .slice(0, 4);
    if (titles.length > 0) {
      lines.push(`Related Calendar Meetings: ${titles.join('; ')}`);
    }
  }

  let summaryText = lines.join('\n').trim();
  if (summaryText.length > maxChars) {
    summaryText = `${summaryText.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
  }

  return {
    summaryText,
    matchedNotes: matchedNotes.slice(0, 5),
    attachedDocs: attachedDocs.map((d) => ({
      fileId: d.fileId,
      title: d.title || '',
      excerpt: typeof d.text === 'string' ? d.text.slice(0, 500) : '',
    })),
    siblingEvents: siblingEvents.slice(0, 6),
  };
}

async function collectOptionalAttachedDocs({
  calendar,
  gwsCommand = 'gws',
  gwsRunner,
  events = null,
  eventsFile = '',
} = {}) {
  if (!calendar?.matched || !Array.isArray(calendar.attachments) || calendar.attachments.length === 0) {
    return [];
  }
  const liveGwsEnabled =
    typeof gwsRunner === 'function' ||
    (!events && !eventsFile && typeof gwsCommand === 'string' && Boolean(gwsCommand.trim()));
  if (!liveGwsEnabled) {
    return [];
  }

  const docs = [];
  for (const att of calendar.attachments) {
    if (docs.length >= 3) break;
    if (!att || !att.fileId) continue;
    if (att.mimeType && att.mimeType !== 'application/vnd.google-apps.document') {
      continue;
    }
    const exported = await exportGoogleDocText(att.fileId, {
      command: gwsCommand,
      runner: gwsRunner,
      maxChars: 2500,
      timeoutMs: 8000,
    });
    if (exported && exported.text) {
      docs.push({
        fileId: att.fileId,
        title: att.title || '',
        text: exported.text,
      });
    }
  }
  return docs;
}

async function readOptionalAllowedCommands(configPath, exists) {
  if (!exists || !configPath) return DEFAULT_ALLOWED_COMMANDS;
  try {
    const raw = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    if (Array.isArray(raw?.link?.allowedCommands) && raw.link.allowedCommands.length > 0) {
      return raw.link.allowedCommands;
    }
  } catch {
    // Fall back to defaults
  }
  return DEFAULT_ALLOWED_COMMANDS;
}

/**
 * Determine active stages in canonical DAG order and automatically widen
 * `stages=summarize` (Re-summarize Fast) to `glossary,minutes,summarize`
 * when `minutes.v1.json` is missing or its `transcriptUtterancesSha256` differs
 * from the current `transcript.json` (e.g. after a call rejoin).
 */
export function planSessionStages({
  requestedStages = CANONICAL_STAGES,
  noLink = false,
  cachedMinutes = null,
  currentTranscriptSha = '',
} = {}) {
  const initial = parseStagesList(requestedStages);
  let active = noLink ? initial.filter((s) => s !== 'link') : [...initial];
  let widenedFrom = null;
  let widenedReason = null;

  const asksSummarize = active.includes('summarize');
  const asksMinutes = active.includes('minutes');

  if (asksSummarize && !asksMinutes) {
    const minutesMissing = !cachedMinutes;
    const minutesStale =
      Boolean(cachedMinutes) &&
      Boolean(currentTranscriptSha) &&
      cachedMinutes.transcriptUtterancesSha256 !== currentTranscriptSha;

    if (minutesMissing || minutesStale) {
      widenedFrom = [...active];
      widenedReason = minutesMissing ? 'minutes_missing' : 'transcript_changed';
      const nextSet = new Set(active);
      nextSet.add('glossary');
      nextSet.add('minutes');
      active = CANONICAL_STAGES.filter((s) => nextSet.has(s));
    }
  }

  return {
    activeStages: active,
    widenedFrom,
    widenedReason,
  };
}

export async function runSessionEnrich({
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
  stages = null,
  noLink = undefined,
  preset = '',
  instructions = '',
  minutesModel = '',
  summarizeModel = '',
  chatter = '',
  force = false,
  dryRun = false,
  allowOverwriteEdited = undefined,
  events = null,
  eventsFile = '',
  gwsRunner,
  acpAgentCmd = '',
  model,
  registry = null,
  generateTextImpl,
  fetchImpl = globalThis.fetch,
  configPath = '',
  env = process.env,
  homeDir = os.homedir(),
  now = () => Date.now(),
  onProgress,
} = {}) {
  const loadedCfg = await loadEnrichConfig({
    configPath: configPath || undefined,
    env,
    homeDir,
  });
  const config = loadedCfg.config;
  const meetEnv = parseMeetEnvironment(env);

  const paths = await resolveSessionPaths({
    sessionId,
    vaultDir,
    obsidianRoot,
    artifactsDir,
    meetingsDir,
    notePath,
    transcriptMdPath,
    transcriptJsonPath,
    summaryPath,
    minutesMdPath,
    minutesJsonPath,
    linksJsonPath,
    calendarJsonPath,
    glossaryJsonPath,
    env,
    config,
  });

  if (!paths.transcriptJsonPath) {
    throw new Error(
      'Unable to resolve transcript JSON path. Provide --session + --vault-dir, --transcript-json, or MEET_TRANSCRIPT_JSON_PATH.',
    );
  }

  const transcript = await readTranscriptInput(paths.transcriptJsonPath);
  const resolvedSessionId = paths.sessionId || transcript.sessionId;
  if (!paths.sessionId) {
    paths.sessionId = resolvedSessionId;
  }

  const effectiveNoLink =
    typeof noLink === 'boolean' ? noLink : meetEnv.noLink;
  const effectiveAllowOverwrite =
    typeof allowOverwriteEdited === 'boolean'
      ? allowOverwriteEdited
      : meetEnv.allowOverwriteEdited;

  const effectivePreset = normalizeSummarizePreset(
    (typeof preset === 'string' && preset.trim()) ||
      meetEnv.preset ||
      config.summarize?.preset ||
      'auto',
  );
  const effectiveInstructions =
    (typeof instructions === 'string' && instructions.trim()) ||
    meetEnv.instructions ||
    '';
  const effectiveMinutesModel =
    (typeof minutesModel === 'string' && minutesModel.trim()) ||
    meetEnv.minutesModel ||
    config.minutes?.model ||
    'local:default';
  const effectiveSummarizeModel =
    (typeof summarizeModel === 'string' && summarizeModel.trim()) ||
    meetEnv.summarizeModel ||
    config.summarize?.model ||
    'local:default';
  const effectiveChatter =
    (typeof chatter === 'string' && chatter.trim()) ||
    meetEnv.chatter ||
    config.minutes?.chatter ||
    'aside';
  const effectiveAcpCmd =
    (typeof acpAgentCmd === 'string' && acpAgentCmd.trim()) ||
    config.link?.acpCommand ||
    '';

  const allowedReadRoots = Array.isArray(config.link?.allowedReadRoots)
    ? config.link.allowedReadRoots
    : [];
  const implicitCfg = config.glossary?.implicit || {
    enabled: false,
    vault: true,
    workspaceRoots: [],
    calendarWindowDays: 14,
    maxMatchedNotes: 5,
    confluence: {
      enabled: false,
      urlEnv: 'CONFLUENCE_URL',
      usernameEnv: 'CONFLUENCE_USERNAME',
      tokenEnv: 'CONFLUENCE_API_TOKEN',
      timeoutMs: 4000,
    },
  };
  const implicitEnabled = Boolean(implicitCfg.enabled);
  const implicitVaultDir = implicitEnabled && implicitCfg.vault ? paths.vaultDir : '';
  const implicitWorkspaceRoots = implicitEnabled
    ? mergeUniqueRoots(implicitCfg.workspaceRoots || [], allowedReadRoots)
    : [];
  const excludeNotePaths = [paths.notePath, paths.artifactsDir].filter(Boolean);

  const requestedStages =
    stages !== null && stages !== undefined && stages !== ''
      ? stages
      : meetEnv.enrichStages || CANONICAL_STAGES;

  const existingState = await loadEnrichState(paths.enrichStatePath);
  let cachedCalendar = await readOptionalValidatedJson(paths.calendarJsonPath, CalendarV1Schema);
  let cachedGlossary = await readOptionalValidatedJson(paths.glossaryJsonPath, GlossaryV1Schema);
  let cachedMinutes = await readOptionalValidatedJson(paths.minutesJsonPath, MinutesV1Schema);
  let cachedLinks = await readOptionalValidatedJson(paths.linksJsonPath, LinksV1Schema);

  const { activeStages, widenedFrom, widenedReason } = planSessionStages({
    requestedStages,
    noLink: effectiveNoLink,
    cachedMinutes,
    currentTranscriptSha: transcript.utterancesSha256,
  });

  const parentNoteMarkdown = paths.notePath
    ? (await readFileIfExists(paths.notePath)) || ''
    : '';
  const normalizedUserNotes = extractUserNotes(parentNoteMarkdown);
  const userNotesSha256 = sha256Text(normalizedUserNotes);

  const pairsInfo = await loadConfusionPairs({
    config,
    configPath: loadedCfg.configPath,
    env,
    homeDir,
  });

  const eventsFileRaw = eventsFile ? await readFileIfExists(eventsFile) : null;
  const eventsFingerprint = events
    ? sha256Json(events)
    : eventsFileRaw !== null
      ? sha256Text(eventsFileRaw)
      : '';

  const calendarFingerprint = sha256Json({
    version: 1,
    meetingCode: transcript.meetingCode || meetEnv.meetingCode || '',
    startTime: transcript.startTime ?? null,
    gwsCommand: config.calendar?.gwsCommand || 'gws',
    calendarId: config.calendar?.calendarId || '',
    eventsFingerprint,
  });

  // Compute dry-run plan without mutating disk or invoking models
  if (dryRun) {
    const planStages = {};
    let upstreamChanged = false;

    if (activeStages.includes('calendar')) {
      const calHit =
        !force &&
        Boolean(cachedCalendar) &&
        existingState?.stages?.calendar?.status === 'done' &&
        existingState?.stages?.calendar?.fingerprint === calendarFingerprint;
      planStages.calendar = {
        action: calHit ? 'cached' : 'would_run',
        fingerprint: calendarFingerprint,
      };
      if (!calHit) upstreamChanged = true;
    }

    let glossaryFp = null;
    if (activeStages.includes('glossary')) {
      if (upstreamChanged) {
        planStages.glossary = { action: 'would_run', reason: 'upstream_invalidated' };
      } else {
        const { sourceHash } = await fingerprintGlossaryInputs({
          sources: config.glossary?.sources || [],
          calendar: cachedCalendar,
          confusionPairsInfo: pairsInfo,
          vaultDir: implicitVaultDir,
          excludeNotePaths,
          workspaceRoots: implicitWorkspaceRoots,
          homeDir,
          env,
        });
        glossaryFp = sha256Json({
          version: 1,
          indexSourceHash: sourceHash,
          calendarHash: sha256Json(cachedCalendar || null),
          transcriptUtterancesSha256: transcript.utterancesSha256,
        });
        const glsHit =
          !force &&
          Boolean(cachedGlossary) &&
          existingState?.stages?.glossary?.status === 'done' &&
          existingState?.stages?.glossary?.fingerprint === glossaryFp;
        planStages.glossary = { action: glsHit ? 'cached' : 'would_run', fingerprint: glossaryFp };
        if (!glsHit) upstreamChanged = true;
      }
    }

    if (activeStages.includes('minutes')) {
      if (upstreamChanged) {
        planStages.minutes = { action: 'would_run', reason: 'upstream_invalidated' };
      } else {
        const minFp = sha256Json({
          version: 1,
          transcriptUtterancesSha256: transcript.utterancesSha256,
          glossaryHash: sha256Json(cachedGlossary || null),
          calendarHash: sha256Json(cachedCalendar || null),
          model: effectiveMinutesModel,
          chatter: effectiveChatter,
        });
        const minMdExists = await fileExists(paths.minutesMdPath);
        const minHit =
          !force &&
          Boolean(cachedMinutes) &&
          minMdExists &&
          cachedMinutes.transcriptUtterancesSha256 === transcript.utterancesSha256 &&
          existingState?.stages?.minutes?.status === 'done' &&
          existingState?.stages?.minutes?.fingerprint === minFp;
        planStages.minutes = { action: minHit ? 'cached' : 'would_run', fingerprint: minFp };
        if (!minHit) upstreamChanged = true;
      }
    }

    if (activeStages.includes('link')) {
      if (effectiveNoLink || !effectiveAcpCmd) {
        planStages.link = {
          action: 'would_skip',
          reason: effectiveNoLink ? 'no_link_flag' : 'acp_not_configured',
        };
      } else if (upstreamChanged) {
        planStages.link = { action: 'would_run', reason: 'upstream_invalidated' };
      } else {
        const lnkFp = sha256Json({
          version: 1,
          minutesHash: sha256Json(cachedMinutes || null),
          calendarHash: sha256Json(cachedCalendar || null),
          userNotesSha256,
          acpCommand: effectiveAcpCmd,
          allowedReadRoots,
        });
        const lnkHit =
          !force &&
          Boolean(cachedLinks) &&
          existingState?.stages?.link?.status === 'done' &&
          existingState?.stages?.link?.fingerprint === lnkFp;
        planStages.link = { action: lnkHit ? 'cached' : 'would_run', fingerprint: lnkFp };
        if (!lnkHit) upstreamChanged = true;
      }
    }

    if (activeStages.includes('summarize')) {
      const substance = assessTranscriptSubstance({
        transcript,
        minutes: cachedMinutes,
        userNotes: parentNoteMarkdown,
        force,
      });
      if (!substance.sufficient) {
        planStages.summarize = { action: 'would_skip', reason: substance.reason };
      } else if (upstreamChanged) {
        planStages.summarize = { action: 'would_run', reason: 'upstream_invalidated' };
      } else {
        const sumFp = sha256Json({
          version: 1,
          transcriptUtterancesSha256: transcript.utterancesSha256,
          minutesHash: sha256Json(cachedMinutes || null),
          glossaryHash: sha256Json(cachedGlossary || null),
          confusionPairsSha256: pairsInfo.sha256,
          linksHash: sha256Json(cachedLinks || null),
          userNotesSha256,
          model: effectiveSummarizeModel,
          preset: effectivePreset,
          instructions: effectiveInstructions,
          hasMinutesLink: hasMinutesLinkInNote(parentNoteMarkdown, resolvedSessionId),
        });
        const sumContent = await readFileIfExists(paths.summaryPath);
        const sumHit =
          !force &&
          !effectiveAllowOverwrite &&
          sumContent !== null &&
          existingState?.stages?.summarize?.status === 'done' &&
          existingState?.stages?.summarize?.fingerprint === sumFp &&
          sha256Hex(sumContent) === existingState?.lastGeneratedSummarySha256;
        planStages.summarize = { action: sumHit ? 'cached' : 'would_run', fingerprint: sumFp };
      }
    }

    return {
      ok: true,
      dryRun: true,
      sessionId: resolvedSessionId,
      status: 'dry_run',
      activeStages,
      widenedFrom,
      widenedReason,
      stages: planStages,
      paths,
    };
  }

  // Live execution: initialize .enrich/<sessionId>.json atomically
  let runState = createRunStateBase({
    existingState,
    sessionId: resolvedSessionId,
    activeStages,
    transcriptUtterancesSha256: transcript.utterancesSha256,
    widenedFrom,
    widenedReason,
    nowMs: now(),
  });

  let stateWriteChain = Promise.resolve();
  const enqueueStatePersist = (mutator) => {
    stateWriteChain = stateWriteChain.then(async () => {
      runState = mutator(runState);
      runState = await persistEnrichState(paths.enrichStatePath, runState, now);
      if (typeof onProgress === 'function') {
        try {
          onProgress({
            sessionId: resolvedSessionId,
            status: runState.status,
            stage: runState.stage,
            activeModel: runState.activeModel ?? null,
            progress: runState.progress,
            message: runState.message,
          });
        } catch {
          // Ignore progress listener errors
        }
      }
      return runState;
    });
    return stateWriteChain;
  };

  if (effectiveNoLink && !activeStages.includes('link')) {
    runState.stages.link = {
      ...runState.stages.link,
      status: 'skipped',
      reason: 'no_link_flag',
      updatedAt: new Date(now()).toISOString(),
    };
  }

  await enqueueStatePersist((s) => s);

  const stageOutcomes = {};
  let currentStage = activeStages[0] || 'calendar';

  try {
    // 1. Calendar stage
    let activeCalendar = cachedCalendar;
    let fetchedCalendarEvents = null;
    if (activeStages.includes('calendar')) {
      currentStage = 'calendar';
      const calCacheHit =
        !force &&
        Boolean(cachedCalendar) &&
        existingState?.stages?.calendar?.status === 'done' &&
        existingState?.stages?.calendar?.fingerprint === calendarFingerprint;

      if (calCacheHit) {
        stageOutcomes.calendar = {
          status: 'cached',
          fingerprint: calendarFingerprint,
          matched: cachedCalendar.matched,
        };
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'calendar',
          progress: computeStageProgress('calendar', activeStages, 1),
          message: 'Calendar metadata cached.',
          stages: {
            ...s.stages,
            calendar: {
              ...s.stages.calendar,
              lastAction: 'cached',
            },
          },
        }));
      } else {
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'calendar',
          progress: computeStageProgress('calendar', activeStages, 0.1),
          message: 'Matching meeting against Google Calendar...',
        }));

        let calendarResult;
        try {
          calendarResult = await matchMeetingCalendar({
            transcript,
            meetingCode: transcript.meetingCode || meetEnv.meetingCode,
            startTime: transcript.startTime,
            events,
            eventsFile,
            padDays:
              implicitEnabled && implicitCfg.calendarWindowDays > 0
                ? implicitCfg.calendarWindowDays
                : 2,
            gwsCommand: config.calendar?.gwsCommand || 'gws',
            configCalendarId: config.calendar?.calendarId || '',
            runner: gwsRunner,
            onEventsFetched: (evs) => {
              fetchedCalendarEvents = evs;
            },
            onWarning: (msg) => {
              runState.warnings = [...(runState.warnings || []), msg];
            },
          });
        } catch (err) {
          // If explicit eventsFile was unreadable, surface error; otherwise degrade cleanly when gws is unavailable
          if (eventsFile) {
            throw err;
          }
          const warnMsg = `Calendar lookup skipped (${formatEnrichError(err)}); continuing without calendar metadata.`;
          runState.warnings = [...(runState.warnings || []), warnMsg];
          calendarResult = CalendarV1Schema.parse(toCalendarV1Payload({ matched: false }));
        }

        await writeJsonAtomic(paths.calendarJsonPath, calendarResult);
        activeCalendar = calendarResult;
        cachedCalendar = calendarResult;
        stageOutcomes.calendar = {
          status: 'done',
          fingerprint: calendarFingerprint,
          matched: calendarResult.matched,
        };

        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'calendar',
          progress: computeStageProgress('calendar', activeStages, 1),
          message: calendarResult.matched
            ? `Matched calendar event "${calendarResult.title || calendarResult.eventId}".`
            : 'No matching calendar event found.',
          stages: {
            ...s.stages,
            calendar: {
              status: 'done',
              lastAction: 'ran',
              fingerprint: calendarFingerprint,
              matched: calendarResult.matched,
              updatedAt: new Date(now()).toISOString(),
            },
          },
        }));
      }
    }

    // Optional pre-Stage-1 implicit context (related +/-14d calendar events & bounded attached Google Docs)
    let relatedCalendarContext = { siblingEvents: [], relatedCalendarTerms: [] };
    let attachedDocs = [];
    if (implicitEnabled) {
      if (activeCalendar?.matched && implicitCfg.calendarWindowDays > 0) {
        relatedCalendarContext = Array.isArray(fetchedCalendarEvents)
          ? extractRelatedCalendarTerms(activeCalendar, fetchedCalendarEvents, {
              windowDays: implicitCfg.calendarWindowDays,
            })
          : await fetchRelatedCalendarTerms({
              calendar: activeCalendar,
              events,
              eventsFile,
              windowDays: implicitCfg.calendarWindowDays,
              gwsCommand: config.calendar?.gwsCommand || 'gws',
              configCalendarId: config.calendar?.calendarId || '',
              runner: gwsRunner,
            });
      }
      attachedDocs = await collectOptionalAttachedDocs({
        calendar: activeCalendar,
        gwsCommand: config.calendar?.gwsCommand || 'gws',
        gwsRunner,
        events,
        eventsFile,
      });
    }

    // 2. Glossary stage
    let activeGlossary = cachedGlossary;
    let matchedVaultNotes = [];
    if (activeStages.includes('glossary')) {
      currentStage = 'glossary';
      const glossaryIndex = await buildOrLoadGlossaryIndex({
        config,
        configPath: loadedCfg.configPath,
        calendar: activeCalendar,
        transcript,
        implicit: implicitCfg,
        vaultDir: implicitVaultDir,
        excludeNotePaths,
        workspaceRoots: implicitWorkspaceRoots,
        relatedCalendarTerms: relatedCalendarContext.relatedCalendarTerms,
        attachedDocs,
        fetchImpl,
        env,
        homeDir,
      });
      matchedVaultNotes = Array.isArray(glossaryIndex.matchedNotes)
        ? glossaryIndex.matchedNotes
        : [];

      const glossaryFingerprint = sha256Json({
        version: 1,
        indexSourceHash: glossaryIndex.sourceHash,
        calendarHash: sha256Json(activeCalendar || null),
        transcriptUtterancesSha256: transcript.utterancesSha256,
      });

      const glsCacheHit =
        !force &&
        Boolean(cachedGlossary) &&
        existingState?.stages?.glossary?.status === 'done' &&
        existingState?.stages?.glossary?.fingerprint === glossaryFingerprint;

      if (glsCacheHit) {
        stageOutcomes.glossary = {
          status: 'cached',
          fingerprint: glossaryFingerprint,
          matchCount: cachedGlossary.matches.length,
        };
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'glossary',
          progress: computeStageProgress('glossary', activeStages, 1),
          message: 'Glossary matches cached.',
          stages: {
            ...s.stages,
            glossary: {
              ...s.stages.glossary,
              lastAction: 'cached',
            },
          },
        }));
      } else {
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'glossary',
          progress: computeStageProgress('glossary', activeStages, 0.2),
          message: 'Matching glossary and phonetic confusion pairs...',
        }));

        const glossaryResult = matchTranscriptGlossary(transcript, glossaryIndex);
        await writeJsonAtomic(paths.glossaryJsonPath, glossaryResult);
        activeGlossary = glossaryResult;
        cachedGlossary = glossaryResult;
        stageOutcomes.glossary = {
          status: 'done',
          fingerprint: glossaryFingerprint,
          matchCount: glossaryResult.matches.length,
        };

        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'glossary',
          progress: computeStageProgress('glossary', activeStages, 1),
          message: `Matched ${glossaryResult.matches.length} glossary term(s).`,
          stages: {
            ...s.stages,
            glossary: {
              status: 'done',
              lastAction: 'ran',
              fingerprint: glossaryFingerprint,
              totalIndexed: glossaryResult.totalIndexed,
              matchCount: glossaryResult.matches.length,
              updatedAt: new Date(now()).toISOString(),
            },
          },
        }));
      }
    }

    const isAppleMinutes =
      typeof effectiveMinutesModel === 'string' &&
      effectiveMinutesModel.toLowerCase().startsWith('apple:');
    const isAppleSummarize =
      typeof effectiveSummarizeModel === 'string' &&
      effectiveSummarizeModel.toLowerCase().startsWith('apple:');
    const implicitMinutesContext = implicitEnabled
      ? buildBoundedImplicitContext({
          matchedNotes: matchedVaultNotes,
          attachedDocs,
          siblingEvents: relatedCalendarContext.siblingEvents,
          maxChars: isAppleMinutes ? 600 : 1800,
        })
      : null;
    const implicitLinkContext = implicitEnabled
      ? buildBoundedImplicitContext({
          matchedNotes: matchedVaultNotes,
          attachedDocs,
          siblingEvents: relatedCalendarContext.siblingEvents,
          maxChars: 1800,
        })
      : null;
    const implicitSummaryContext = implicitEnabled
      ? buildBoundedImplicitContext({
          matchedNotes: matchedVaultNotes,
          attachedDocs,
          siblingEvents: relatedCalendarContext.siblingEvents,
          maxChars: isAppleSummarize ? 600 : 1800,
        })
      : null;

    // 3. Minutes stage (Stage 1)
    let activeMinutes = cachedMinutes;
    if (activeStages.includes('minutes')) {
      currentStage = 'minutes';
      const minutesFingerprint = sha256Json({
        version: 1,
        transcriptUtterancesSha256: transcript.utterancesSha256,
        glossaryHash: sha256Json(activeGlossary || null),
        calendarHash: sha256Json(activeCalendar || null),
        model: effectiveMinutesModel,
        chatter: effectiveChatter,
      });

      const minutesMdExists = await fileExists(paths.minutesMdPath);
      const minCacheHit =
        !force &&
        Boolean(cachedMinutes) &&
        minutesMdExists &&
        cachedMinutes.transcriptUtterancesSha256 === transcript.utterancesSha256 &&
        existingState?.stages?.minutes?.status === 'done' &&
        existingState?.stages?.minutes?.fingerprint === minutesFingerprint;

      if (minCacheHit) {
        stageOutcomes.minutes = {
          status: 'cached',
          fingerprint: minutesFingerprint,
          singleSpeakerWarning: cachedMinutes.singleSpeakerWarning,
        };
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'minutes',
          progress: computeStageProgress('minutes', activeStages, 1),
          message: 'Minutes cached (Stage 1 skipped).',
          stages: {
            ...s.stages,
            minutes: {
              ...s.stages.minutes,
              lastAction: 'cached',
            },
          },
        }));
      } else {
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'minutes',
          activeModel: effectiveMinutesModel,
          progress: computeStageProgress('minutes', activeStages, 0.05),
          message: `Extracting grounded minutes (${effectiveMinutesModel})...`,
        }));

        const minutesOutput = await generateMeetingMinutes({
          transcript,
          calendar: activeCalendar,
          glossary: activeGlossary,
          userNotes: normalizedUserNotes,
          ...(implicitMinutesContext ? { implicitContext: implicitMinutesContext } : {}),
          config,
          model,
          modelSpec: effectiveMinutesModel,
          registry,
          chatter: effectiveChatter,
          preset: effectivePreset,
          citationStyle: paths.obsidianRoot ? 'obsidian' : 'standalone',
          obsidianRoot: paths.obsidianRoot,
          artifactsDir: paths.artifactsDir,
          transcriptPath: paths.transcriptMdPath,
          generateTextImpl,
          onProgress: (ev) => {
            if (ev?.stage === 'warning') {
              const warnText = ev.message || ev.warning?.message || 'Minutes chunk warning.';
              enqueueStatePersist((s) => {
                const prev = Array.isArray(s.warnings) ? s.warnings : [];
                return {
                  ...s,
                  stage: 'minutes',
                  warnings: prev.includes(warnText) ? prev : [...prev, warnText],
                  message: warnText,
                };
              }).catch(() => {});
              return;
            }
            const { chunkIndex, totalChunks } = ev;
            const sub = totalChunks > 0 ? (chunkIndex + 0.5) / totalChunks : 0.5;
            enqueueStatePersist((s) => ({
              ...s,
              stage: 'minutes',
              progress: computeStageProgress('minutes', activeStages, sub),
              message: `Extracting minutes chunk ${chunkIndex + 1}/${totalChunks}...`,
            })).catch(() => {});
          },
        });

        await writeJsonAtomic(paths.minutesJsonPath, minutesOutput.minutes);
        await writeFileAtomic(paths.minutesMdPath, minutesOutput.markdown);
        activeMinutes = minutesOutput.minutes;
        cachedMinutes = minutesOutput.minutes;

        const minutesWarnings = (minutesOutput.warnings || []).map((w) =>
          typeof w === 'string' ? w : w.message,
        );

        stageOutcomes.minutes = {
          status: 'done',
          fingerprint: minutesFingerprint,
          model: minutesOutput.meta.model,
          chatterMode: minutesOutput.meta.chatterMode,
          singleSpeakerWarning: minutesOutput.minutes.singleSpeakerWarning,
          warningCount: minutesWarnings.length,
        };

        await enqueueStatePersist((s) => {
          const prev = Array.isArray(s.warnings) ? s.warnings : [];
          const prevSet = new Set(prev);
          const mergedWarnings = [...prev];
          for (const w of minutesWarnings) {
            if (w && !prevSet.has(w)) {
              prevSet.add(w);
              mergedWarnings.push(w);
            }
          }
          return {
            ...s,
            stage: 'minutes',
            activeModel: null,
            progress: computeStageProgress('minutes', activeStages, 1),
            warnings: mergedWarnings,
            message:
              minutesWarnings.length > 0
                ? `Extracted ${minutesOutput.minutes.sections.length} minutes section(s) with ${minutesWarnings.length} warning(s).`
                : `Extracted ${minutesOutput.minutes.sections.length} minutes section(s).`,
            stages: {
              ...s.stages,
              minutes: {
                status: 'done',
                lastAction: 'ran',
                fingerprint: minutesFingerprint,
                model: minutesOutput.meta.model,
                chatterMode: minutesOutput.meta.chatterMode,
                singleSpeakerWarning: minutesOutput.minutes.singleSpeakerWarning,
                warningCount: minutesWarnings.length,
                updatedAt: new Date(now()).toISOString(),
              },
            },
          };
        });
      }
    }

    // 4. Link stage (Stage 1.5 BYO ACP)
    let activeLinks = cachedLinks;
    if (activeStages.includes('link')) {
      currentStage = 'link';
      if (effectiveNoLink || !effectiveAcpCmd) {
        const skipReason = effectiveNoLink ? 'no_link_flag' : 'acp_not_configured';
        stageOutcomes.link = { status: 'skipped', reason: skipReason };
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'link',
          progress: computeStageProgress('link', activeStages, 1),
          message: `Link discovery skipped (${skipReason}).`,
          stages: {
            ...s.stages,
            link: {
              status: 'skipped',
              lastAction: 'skipped',
              reason: skipReason,
              updatedAt: new Date(now()).toISOString(),
            },
          },
        }));
      } else if (!activeMinutes) {
        stageOutcomes.link = { status: 'skipped', reason: 'missing_minutes' };
        await enqueueStatePersist((s) => ({
          ...s,
          stage: 'link',
          progress: computeStageProgress('link', activeStages, 1),
          message: 'Link discovery skipped (minutes.v1.json not available).',
          stages: {
            ...s.stages,
            link: {
              status: 'skipped',
              lastAction: 'skipped',
              reason: 'missing_minutes',
              updatedAt: new Date(now()).toISOString(),
            },
          },
        }));
      } else {
        const linkFingerprint = sha256Json({
          version: 1,
          minutesHash: sha256Json(activeMinutes),
          calendarHash: sha256Json(activeCalendar || null),
          userNotesSha256,
          acpCommand: effectiveAcpCmd,
          allowedReadRoots,
        });

        const lnkCacheHit =
          !force &&
          Boolean(cachedLinks) &&
          existingState?.stages?.link?.status === 'done' &&
          existingState?.stages?.link?.fingerprint === linkFingerprint;

        if (lnkCacheHit) {
          stageOutcomes.link = {
            status: 'cached',
            fingerprint: linkFingerprint,
            verifiedCount: cachedLinks.verified.length,
          };
          await enqueueStatePersist((s) => ({
            ...s,
            stage: 'link',
            progress: computeStageProgress('link', activeStages, 1),
            message: 'Cross-corpus links cached.',
            stages: {
              ...s.stages,
              link: {
                ...s.stages.link,
                lastAction: 'cached',
              },
            },
          }));
        } else {
          await enqueueStatePersist((s) => ({
            ...s,
            stage: 'link',
            progress: computeStageProgress('link', activeStages, 0.1),
            message: 'Running read-only ACP link discovery...',
          }));

          const allowedCommands = await readOptionalAllowedCommands(
            loadedCfg.configPath,
            loadedCfg.exists,
          );

          let toolCallsSeen = 0;
          let lastProgressWriteMs = 0;

          const linksResult = await discoverMeetingLinks({
            minutes: activeMinutes,
            calendar: activeCalendar,
            userNotes: normalizedUserNotes,
            vaultDir: paths.vaultDir || paths.obsidianRoot || process.cwd(),
            allowedReadRoots,
            ...(implicitLinkContext ? { implicitContext: implicitLinkContext } : {}),
            agentCmd: effectiveAcpCmd,
            allowedCommands,
            timeoutMs: config.link?.timeoutMs ?? 120000,
            maxVerified: config.link?.maxVerified,
            maxPossibleRelated: config.link?.maxPossibleRelated,
            validUtteranceIds: transcript.utterances.map((u) => u.utteranceId),
            env,
            onProgress: (ev) => {
              if (ev?.type === 'tool_call') toolCallsSeen += 1;
              const t = Date.now();
              if (t - lastProgressWriteMs >= 150 || ev?.type === 'schema_repair') {
                lastProgressWriteMs = t;
                const detail = ev?.title || ev?.name || ev?.type || 'working';
                enqueueStatePersist((s) => ({
                  ...s,
                  stage: 'link',
                  progress: computeStageProgress(
                    'link',
                    activeStages,
                    Math.min(0.9, 0.15 + toolCallsSeen * 0.1),
                  ),
                  message: `Link discovery (${toolCallsSeen} tool call${toolCallsSeen === 1 ? '' : 's'}): ${detail}`,
                })).catch(() => {});
              }
            },
          });

          await writeJsonAtomic(paths.linksJsonPath, linksResult);
          activeLinks = linksResult;
          cachedLinks = linksResult;
          stageOutcomes.link = {
            status: 'done',
            fingerprint: linkFingerprint,
            verifiedCount: linksResult.verified.length,
            possibleRelatedCount: linksResult.possibleRelated.length,
            toolCalls: linksResult.trace.toolCalls,
          };

          await enqueueStatePersist((s) => ({
            ...s,
            stage: 'link',
            progress: computeStageProgress('link', activeStages, 1),
            message: `Discovered ${linksResult.verified.length} verified link(s).`,
            stages: {
              ...s.stages,
              link: {
                status: 'done',
                lastAction: 'ran',
                fingerprint: linkFingerprint,
                verifiedCount: linksResult.verified.length,
                possibleRelatedCount: linksResult.possibleRelated.length,
                toolCalls: linksResult.trace.toolCalls,
                updatedAt: new Date(now()).toISOString(),
              },
            },
          }));
        }
      }
    }

    // 5. Summarize stage (Stage 2)
    let summaryOutcome = null;
    if (activeStages.includes('summarize')) {
      currentStage = 'summarize';
      const summarizeFingerprint = sha256Json({
        version: 1,
        transcriptUtterancesSha256: transcript.utterancesSha256,
        minutesHash: sha256Json(activeMinutes || null),
        glossaryHash: sha256Json(activeGlossary || null),
        confusionPairsSha256: pairsInfo.sha256,
        linksHash: sha256Json(activeLinks || null),
        userNotesSha256,
        model: effectiveSummarizeModel,
        preset: effectivePreset,
        instructions: effectiveInstructions,
        hasMinutesLink: hasMinutesLinkInNote(parentNoteMarkdown, resolvedSessionId),
      });

      const currentSummaryContent = await readFileIfExists(paths.summaryPath);
      const canPromoteStagedCandidate =
        effectiveAllowOverwrite &&
        existingState?.status === 'needs_confirmation' &&
        existingState?.candidateMeta?.summarizeFingerprint === summarizeFingerprint &&
        (await fileExists(
          existingState?.candidateSummaryPath || paths.candidateSummaryPath,
        ));

      if (canPromoteStagedCandidate) {
        const promoted = await promoteCandidateSummary({
          sessionId: resolvedSessionId,
          summaryPath: paths.summaryPath,
          artifactsDir: paths.artifactsDir,
          enrichStatePath: paths.enrichStatePath,
          now,
          updateStatusOnWrite: false,
        });
        summaryOutcome = {
          status: 'done',
          lastAction: 'promoted',
          fingerprint: summarizeFingerprint,
          ...promoted,
        };
        stageOutcomes.summarize = {
          status: 'done',
          lastAction: 'promoted',
          fingerprint: summarizeFingerprint,
          archivedRevisionPath: promoted.archivedRevisionPath,
        };

        // Reload state written by promoteCandidateSummary so we preserve lastGeneratedSummarySha256
        const reloaded = await loadEnrichState(paths.enrichStatePath);
        await enqueueStatePersist((s) => ({
          ...s,
          ...reloaded,
          stages: {
            ...s.stages,
            summarize: {
              status: 'done',
              lastAction: 'promoted',
              fingerprint: summarizeFingerprint,
              model: effectiveSummarizeModel,
              preset: effectivePreset,
              updatedAt: new Date(now()).toISOString(),
            },
          },
        }));
      } else {
        const sumCacheHit =
          !force &&
          !effectiveAllowOverwrite &&
          currentSummaryContent !== null &&
          existingState?.stages?.summarize?.status === 'done' &&
          existingState?.stages?.summarize?.fingerprint === summarizeFingerprint &&
          sha256Hex(currentSummaryContent) === existingState?.lastGeneratedSummarySha256;

        if (sumCacheHit) {
          summaryOutcome = {
            status: 'cached',
            skipped: false,
            written: false,
            needsConfirmation: false,
            summaryPath: paths.summaryPath,
            fingerprint: summarizeFingerprint,
          };
          stageOutcomes.summarize = {
            status: 'cached',
            fingerprint: summarizeFingerprint,
          };
          await enqueueStatePersist((s) => ({
            ...s,
            stage: 'summarize',
            progress: 1,
            message: 'Summary cached.',
            stages: {
              ...s.stages,
              summarize: {
                ...s.stages.summarize,
                lastAction: 'cached',
              },
            },
          }));
        } else {
          await enqueueStatePersist((s) => ({
            ...s,
            stage: 'summarize',
            activeModel: effectiveSummarizeModel,
            progress: computeStageProgress('summarize', activeStages, 0.2),
            message: `Synthesizing summary (${effectiveSummarizeModel}, preset=${effectivePreset})...`,
          }));

          // Ensure previous writes finish before revision guard reads/writes .enrich/<sessionId>.json
          await stateWriteChain;

          const sumRes = await generateMeetingSummary({
            transcript,
            minutes: activeMinutes,
            calendar: activeCalendar,
            glossary: activeGlossary,
            links: activeLinks,
            confusionPairs: pairsInfo.pairs,
            userNotes: parentNoteMarkdown,
            parentNoteMarkdown,
            ...(implicitSummaryContext ? { implicitContext: implicitSummaryContext } : {}),
            config,
            model,
            modelSpec: effectiveSummarizeModel,
            registry,
            preset: effectivePreset,
            instructions: effectiveInstructions,
            force,
            citationStyle: paths.obsidianRoot ? 'obsidian' : 'standalone',
            obsidianRoot: paths.obsidianRoot,
            artifactsDir: paths.artifactsDir,
            transcriptPath: paths.transcriptMdPath,
            minutesPath: paths.minutesMdPath,
            summaryPath: paths.summaryPath,
            enrichStatePath: paths.enrichStatePath,
            allowOverwriteEdited: effectiveAllowOverwrite,
            candidateMeta: { summarizeFingerprint },
            updateStatusOnWrite: false,
            now,
            generateTextImpl,
          });

          if (sumRes.skipped) {
            summaryOutcome = {
              status: 'skipped',
              skipped: true,
              written: Boolean(sumRes.written),
              reason: sumRes.reason,
              lastGeneratedSummarySha256: sumRes.lastGeneratedSummarySha256 || null,
              fingerprint: summarizeFingerprint,
            };
            stageOutcomes.summarize = {
              status: 'skipped',
              reason: sumRes.reason,
              fingerprint: summarizeFingerprint,
            };
            const reloaded = await loadEnrichState(paths.enrichStatePath);
            await enqueueStatePersist((s) => ({
              ...s,
              ...reloaded,
              activeModel: null,
              stage: 'summarize',
              progress: 1,
              message: `Summary skipped (${sumRes.reason}).`,
              stages: {
                ...s.stages,
                summarize: {
                  status: 'skipped',
                  lastAction: 'skipped',
                  reason: sumRes.reason,
                  fingerprint: summarizeFingerprint,
                  updatedAt: new Date(now()).toISOString(),
                },
              },
            }));
          } else if (sumRes.needsConfirmation) {
            summaryOutcome = {
              status: 'needs_confirmation',
              skipped: false,
              written: false,
              needsConfirmation: true,
              errorCode: sumRes.errorCode,
              candidateSummaryPath: sumRes.guard?.candidateSummaryPath || null,
              fingerprint: summarizeFingerprint,
            };
            stageOutcomes.summarize = {
              status: 'needs_confirmation',
              errorCode: sumRes.errorCode,
              candidateSummaryPath: sumRes.guard?.candidateSummaryPath || null,
              fingerprint: summarizeFingerprint,
            };
            const reloaded = await loadEnrichState(paths.enrichStatePath);
            await enqueueStatePersist((s) => ({
              ...s,
              ...reloaded,
              activeModel: null,
              status: 'needs_confirmation',
              stage: 'summarize',
              progress: 1,
              message: 'Summary candidate staged for confirmation (USER_EDITED_SUMMARY).',
              stages: {
                ...s.stages,
                summarize: {
                  status: 'needs_confirmation',
                  lastAction: 'staged_candidate',
                  errorCode: sumRes.errorCode,
                  fingerprint: summarizeFingerprint,
                  model: sumRes.meta.model,
                  preset: sumRes.meta.preset,
                  updatedAt: new Date(now()).toISOString(),
                },
              },
            }));

            return {
              ok: true,
              dryRun: false,
              sessionId: resolvedSessionId,
              status: 'needs_confirmation',
              errorCode: sumRes.errorCode,
              candidateSummaryPath: sumRes.guard?.candidateSummaryPath || null,
              summaryPath: paths.summaryPath,
              activeStages,
              widenedFrom,
              widenedReason,
              stages: stageOutcomes,
              summary: summaryOutcome,
              warnings: runState.warnings,
              enrichStatePath: paths.enrichStatePath,
            };
          } else {
            summaryOutcome = {
              status: 'done',
              skipped: false,
              written: true,
              needsConfirmation: false,
              summaryPath: paths.summaryPath,
              archivedRevisionPath: sumRes.guard?.archivedRevisionPath || null,
              lastGeneratedSummarySha256: sumRes.guard?.lastGeneratedSummarySha256 || null,
              fingerprint: summarizeFingerprint,
              meta: sumRes.meta,
            };
            stageOutcomes.summarize = {
              status: 'done',
              fingerprint: summarizeFingerprint,
              archivedRevisionPath: sumRes.guard?.archivedRevisionPath || null,
            };
            const reloaded = await loadEnrichState(paths.enrichStatePath);
            await enqueueStatePersist((s) => ({
              ...s,
              ...reloaded,
              activeModel: null,
              stages: {
                ...s.stages,
                summarize: {
                  status: 'done',
                  lastAction: 'ran',
                  fingerprint: summarizeFingerprint,
                  model: sumRes.meta.model,
                  preset: sumRes.meta.preset,
                  lengthTier: sumRes.meta.lengthTier,
                  updatedAt: new Date(now()).toISOString(),
                },
              },
            }));
          }
        }
      }
    }

    // Finalize done state
    const completedIso = new Date(now()).toISOString();
    await enqueueStatePersist((s) => ({
      ...s,
      status: 'done',
      stage: 'done',
      activeModel: null,
      progress: 1,
      error: null,
      errorCode: null,
      message: 'Enrichment complete.',
      completedAt: completedIso,
    }));

    return {
      ok: true,
      dryRun: false,
      sessionId: resolvedSessionId,
      status: 'done',
      errorCode: null,
      summaryPath: paths.summaryPath,
      activeStages,
      widenedFrom,
      widenedReason,
      stages: stageOutcomes,
      summary: summaryOutcome,
      warnings: runState.warnings,
      enrichStatePath: paths.enrichStatePath,
    };
  } catch (err) {
    const wrapped = wrapEnrichError(err);
    const formattedError = wrapped.message;
    await enqueueStatePersist((s) => ({
      ...s,
      status: 'error',
      stage: currentStage,
      activeModel: null,
      error: formattedError,
      errorCode: wrapped.code || 'ENRICH_FAILED',
      message: `Stage "${currentStage}" failed: ${formattedError}`,
      completedAt: null,
    })).catch(() => {});
    throw wrapped;
  }
}
