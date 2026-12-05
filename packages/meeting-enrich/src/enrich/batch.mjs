import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { expandHomePath, loadEnrichConfig } from '../config.mjs';
import { formatEnrichError } from '../providers/errors.mjs';
import {
  SUMMARY_IN_PROGRESS,
  SUMMARY_NO_HOOK,
  SUMMARY_TOO_BRIEF,
  readFileIfExists,
} from '../summarize/revision.mjs';
import {
  CANONICAL_STAGES,
  parseMeetEnvironment,
  parseStagesList,
  resolveObsidianRoot,
} from './env.mjs';
import { runSessionEnrich } from './runner.mjs';

export async function discoverVaultSessions({
  vaultDir = '',
  artifactsDir = '',
  meetingsDir = '',
} = {}) {
  const effectiveVault = vaultDir ? path.resolve(vaultDir) : '';
  const effectiveArtifacts =
    (artifactsDir ? path.resolve(artifactsDir) : '') ||
    (effectiveVault ? path.join(effectiveVault, 'Meetings', '_artifacts') : '');
  const effectiveMeetings =
    (meetingsDir ? path.resolve(meetingsDir) : '') ||
    (effectiveVault ? path.join(effectiveVault, 'Meetings') : path.dirname(effectiveArtifacts));

  if (!effectiveArtifacts) {
    throw new Error('batch requires --vault-dir or configured vaultDir in meeting-enrich config.json');
  }

  let entries;
  try {
    entries = await fsp.readdir(effectiveArtifacts, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        vaultDir: effectiveVault,
        artifactsDir: effectiveArtifacts,
        meetingsDir: effectiveMeetings,
        sessions: [],
      };
    }
    throw err;
  }

  const sessions = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const m = /^(.+)-transcript\.json$/.exec(entry.name);
    if (!m) continue;
    const sessionId = m[1];
    const transcriptJsonPath = path.join(effectiveArtifacts, entry.name);

    let startTime = 0;
    let title = '';
    let meetingCode = '';
    let utteranceCount = 0;
    try {
      const raw = await fsp.readFile(transcriptJsonPath, 'utf8');
      const parsed = JSON.parse(raw);
      startTime = typeof parsed.startTime === 'number' && Number.isFinite(parsed.startTime)
        ? parsed.startTime
        : 0;
      title = typeof parsed.title === 'string' ? parsed.title : '';
      meetingCode = typeof parsed.meetingCode === 'string' ? parsed.meetingCode : '';
      utteranceCount = Array.isArray(parsed.utterances) ? parsed.utterances.length : 0;
    } catch {
      // Keep session discoverable; runSessionEnrich will surface JSON errors if selected
    }

    sessions.push({
      sessionId,
      transcriptJsonPath,
      startTime,
      title,
      meetingCode,
      utteranceCount,
    });
  }

  sessions.sort((a, b) => {
    if (b.startTime !== a.startTime) return b.startTime - a.startTime;
    return a.sessionId.localeCompare(b.sessionId);
  });

  return {
    vaultDir: effectiveVault,
    artifactsDir: effectiveArtifacts,
    meetingsDir: effectiveMeetings,
    sessions,
  };
}

async function fileExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function isSessionMissingOutput({ artifactsDir, sessionId, activeStages }) {
  if (activeStages.includes('summarize')) {
    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    const content = await readFileIfExists(summaryPath);
    if (content === null) return true;
    const trimmed = content.trim();
    if (!trimmed) return true;
    if (trimmed === SUMMARY_IN_PROGRESS.trim() || trimmed === SUMMARY_NO_HOOK.trim()) {
      return true;
    }
    if (trimmed === SUMMARY_TOO_BRIEF.trim()) {
      return false;
    }
    return false;
  }

  const targetStage = activeStages[activeStages.length - 1] || 'minutes';
  if (targetStage === 'link') {
    return !(await fileExists(path.join(artifactsDir, `${sessionId}-links.json`)));
  }
  if (targetStage === 'minutes') {
    const hasJson = await fileExists(path.join(artifactsDir, `${sessionId}-minutes.json`));
    const hasMd = await fileExists(path.join(artifactsDir, `${sessionId}-minutes.md`));
    return !hasJson || !hasMd;
  }
  if (targetStage === 'glossary') {
    return !(await fileExists(path.join(artifactsDir, `${sessionId}-glossary.json`)));
  }
  return !(await fileExists(path.join(artifactsDir, `${sessionId}-calendar.json`)));
}

export async function runBatchEnrich({
  vaultDir = '',
  obsidianRoot = '',
  artifactsDir = '',
  meetingsDir = '',
  missingOnly = false,
  stages = null,
  noLink = undefined,
  limit = null,
  concurrency = 1,
  dryRun = false,
  force = false,
  preset = '',
  instructions = '',
  minutesModel = '',
  summarizeModel = '',
  chatter = '',
  allowOverwriteEdited = false,
  eventsFile = '',
  gwsRunner,
  acpAgentCmd = '',
  model,
  registry = null,
  generateTextImpl,
  configPath = '',
  env = process.env,
  homeDir = os.homedir(),
  now = () => Date.now(),
  onSessionComplete,
} = {}) {
  const loadedCfg = await loadEnrichConfig({
    configPath: configPath || undefined,
    env,
    homeDir,
  });
  const config = loadedCfg.config;
  const meetEnv = parseMeetEnvironment(env);

  const effectiveVault =
    (vaultDir ? expandHomePath(vaultDir, homeDir) : '') ||
    (meetEnv.vaultDir ? expandHomePath(meetEnv.vaultDir, homeDir) : '') ||
    (config.vaultDir ? path.resolve(config.vaultDir) : '');

  const useConfigSubdirs =
    Boolean(effectiveVault) &&
    Boolean(config.vaultDir) &&
    effectiveVault === path.resolve(config.vaultDir);
  const artifactsSubdir =
    useConfigSubdirs && config.artifactsSubdir
      ? config.artifactsSubdir
      : path.join('Meetings', '_artifacts');
  const meetingsSubdir =
    useConfigSubdirs && config.meetingsSubdir ? config.meetingsSubdir : 'Meetings';

  const effectiveArtifacts =
    (artifactsDir ? expandHomePath(artifactsDir, homeDir) : '') ||
    (meetEnv.artifactsDir ? expandHomePath(meetEnv.artifactsDir, homeDir) : '') ||
    (effectiveVault ? path.resolve(effectiveVault, artifactsSubdir) : '');

  const effectiveMeetings =
    (meetingsDir ? expandHomePath(meetingsDir, homeDir) : '') ||
    (effectiveVault ? path.resolve(effectiveVault, meetingsSubdir) : path.dirname(effectiveArtifacts));

  const effectiveObsidianRoot = resolveObsidianRoot(
    effectiveVault || effectiveMeetings,
    obsidianRoot || meetEnv.obsidianRoot,
  );

  const parsedStages =
    stages !== null && stages !== undefined && stages !== ''
      ? parseStagesList(stages)
      : [...CANONICAL_STAGES];
  const effectiveNoLink = typeof noLink === 'boolean' ? noLink : meetEnv.noLink;
  const activeStages = effectiveNoLink
    ? parsedStages.filter((s) => s !== 'link')
    : parsedStages;

  const discovered = await discoverVaultSessions({
    vaultDir: effectiveVault,
    artifactsDir: effectiveArtifacts,
    meetingsDir: effectiveMeetings,
  });

  let candidates = discovered.sessions;
  if (missingOnly) {
    const filtered = [];
    for (const s of candidates) {
      const missing = await isSessionMissingOutput({
        artifactsDir: discovered.artifactsDir,
        sessionId: s.sessionId,
        activeStages,
      });
      if (missing) {
        filtered.push(s);
      }
    }
    candidates = filtered;
  }

  if (typeof limit === 'number' && Number.isInteger(limit) && limit >= 0) {
    candidates = candidates.slice(0, limit);
  }

  const workerCount = Math.max(
    1,
    typeof concurrency === 'number' && Number.isInteger(concurrency) ? concurrency : 1,
  );

  const results = Array.from({ length: candidates.length });
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= candidates.length) break;

      const session = candidates[idx];
      let outcome;
      try {
        outcome = await runSessionEnrich({
          sessionId: session.sessionId,
          vaultDir: effectiveVault,
          obsidianRoot: effectiveObsidianRoot,
          artifactsDir: discovered.artifactsDir,
          meetingsDir: discovered.meetingsDir,
          transcriptJsonPath: session.transcriptJsonPath,
          stages: activeStages,
          noLink: effectiveNoLink,
          preset,
          instructions,
          minutesModel,
          summarizeModel,
          chatter,
          force,
          dryRun,
          allowOverwriteEdited,
          eventsFile,
          gwsRunner,
          acpAgentCmd,
          model,
          registry,
          generateTextImpl,
          configPath: loadedCfg.configPath,
          env,
          homeDir,
          now,
        });
      } catch (err) {
        outcome = {
          ok: false,
          dryRun,
          sessionId: session.sessionId,
          status: 'error',
          error: formatEnrichError(err),
        };
      }

      results[idx] = outcome;
      if (typeof onSessionComplete === 'function') {
        try {
          onSessionComplete(outcome, idx, candidates.length);
        } catch {
          // Ignore callback error
        }
      }
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(workerCount, candidates.length); w += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  let doneCount = 0;
  let skippedCount = 0;
  let needsConfirmationCount = 0;
  let errorCount = 0;
  let dryRunCount = 0;

  for (const r of results) {
    if (!r) continue;
    if (r.status === 'error' || !r.ok) {
      errorCount += 1;
    } else if (r.status === 'dry_run') {
      dryRunCount += 1;
    } else if (r.status === 'needs_confirmation') {
      needsConfirmationCount += 1;
    } else if (r.summary?.skipped) {
      skippedCount += 1;
    } else {
      doneCount += 1;
    }
  }

  return {
    ok: errorCount === 0,
    dryRun,
    missingOnly,
    vaultDir: effectiveVault,
    artifactsDir: discovered.artifactsDir,
    totalDiscovered: discovered.sessions.length,
    selected: candidates.length,
    processed: results.length,
    concurrency: workerCount,
    counts: {
      done: doneCount,
      skipped: skippedCount,
      needsConfirmation: needsConfirmationCount,
      error: errorCount,
      dryRun: dryRunCount,
    },
    results,
  };
}
