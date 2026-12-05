#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { loadEnrichConfig } from '../src/config.mjs';
import { loadConfusionPairs } from '../src/glossary/loaders.mjs';
import { readTranscriptInput } from '../src/input.mjs';
import { CalendarV1Schema } from '../src/schemas/calendar.mjs';
import { GlossaryV1Schema } from '../src/schemas/glossary.mjs';
import { LinksV1Schema } from '../src/schemas/links.mjs';
import { MinutesV1Schema } from '../src/schemas/minutes.mjs';
import {
  VALID_SUMMARIZE_PRESETS,
  formatEnrichError,
  generateMeetingSummary,
  normalizeSummarizePreset,
  promoteCandidateSummary,
} from '../src/summarize/index.mjs';

const VALID_CITATION_STYLES = new Set(['auto', 'obsidian', 'standalone']);

function printHelp(out = (line) => process.stdout.write(`${line}\n`)) {
  out(`meeting-summarize - Grounded Stage 2 meeting summary synthesizer

Usage:
  meeting-summarize [options]

Options:
  --in <file|->                  Transcript JSON path or "-" for stdin
  --minutes <minutes.v1.json>    Optional Stage 1 minutes.v1.json
  --calendar <calendar.v1.json>  Optional calendar.v1.json
  --glossary <glossary.v1.json>  Optional glossary.v1.json
  --links <links.v1.json>        Optional Stage 1.5 links.v1.json
  --notes-file <md>              Optional parent Obsidian note or user notes markdown file
  --confusion-pairs <json>       Optional confusion-pairs.json path
  --session <id>                 Session ID override (used with --promote-candidate if --in omitted)
  --model <provider:model>       Model spec (default: config.summarize.model = local:default)
  --preset <name>                Preset: ${VALID_SUMMARIZE_PRESETS.join(' | ')} (default: auto)
  --instructions <text>          Custom instructions for synthesis
  --citation-style <style>       Citation format: auto | obsidian | standalone (default: auto)
  --obsidian-root <dir>          Vault root directory for vault-relative wikilinks
  --artifacts-dir <dir>          Artifacts directory (for .enrich/ and revisions/)
  --transcript-rel-path <path>   Vault-relative transcript markdown path
  --minutes-rel-path <path>      Vault-relative minutes markdown path
  --out-md <summary.md>          Write summary atomically with USER_EDITED_SUMMARY revision guard
  --force                        Bypass substance guard (<5 words / <160 formatted chars)
  --allow-overwrite-edited       Archive human-edited -summary.md to revisions/ and overwrite
  --promote-candidate            Promote staged -candidate-summary.md (archives edited summary)
  --config <file>                Path to meeting-enrich config.json
  --json                         Emit machine-readable JSON result to stdout
  -h, --help                     Show this help text

Examples:
  meeting-summarize --in session-transcript.json --minutes minutes.v1.json --out-md session-summary.md
  meeting-summarize --in session-transcript.json --preset standup --instructions "Highlight blockers" --json
  meeting-summarize --session abc_123 --out-md Meetings/_artifacts/abc_123-summary.md --promote-candidate --json`);
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Option ${flag} requires a value`);
  }
  return argv[index + 1];
}

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    inPath: '',
    minutesPath: '',
    calendarPath: '',
    glossaryPath: '',
    linksPath: '',
    notesFilePath: '',
    confusionPairsPath: '',
    sessionId: '',
    modelSpec: '',
    preset: '',
    instructions: '',
    citationStyle: 'auto',
    obsidianRoot: '',
    artifactsDir: '',
    transcriptRelPath: '',
    minutesRelPath: '',
    outMdPath: '',
    force: false,
    allowOverwriteEdited: false,
    promoteCandidate: false,
    configPath: '',
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--in') {
      opts.inPath = requireNextArg(argv, i, arg);
      i += 1;
    } else if (arg === '--minutes') {
      opts.minutesPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--calendar') {
      opts.calendarPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--glossary') {
      opts.glossaryPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--links') {
      opts.linksPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--notes-file') {
      opts.notesFilePath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--confusion-pairs') {
      opts.confusionPairsPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--session' || arg === '--session-id') {
      opts.sessionId = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--model') {
      opts.modelSpec = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--preset') {
      opts.preset = normalizeSummarizePreset(requireNextArg(argv, i, arg));
      i += 1;
    } else if (arg === '--instructions') {
      opts.instructions = requireNextArg(argv, i, arg);
      i += 1;
    } else if (arg === '--citation-style') {
      const val = requireNextArg(argv, i, arg).trim();
      i += 1;
      if (!VALID_CITATION_STYLES.has(val)) {
        throw new Error(
          `Invalid --citation-style "${val}": expected "auto", "obsidian", or "standalone"`,
        );
      }
      opts.citationStyle = val;
    } else if (arg === '--obsidian-root') {
      opts.obsidianRoot = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--artifacts-dir') {
      opts.artifactsDir = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--transcript-rel-path') {
      opts.transcriptRelPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--minutes-rel-path') {
      opts.minutesRelPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--out-md') {
      opts.outMdPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--allow-overwrite-edited') {
      opts.allowOverwriteEdited = true;
    } else if (arg === '--promote-candidate') {
      opts.promoteCandidate = true;
    } else if (arg === '--config') {
      opts.configPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

async function readOptionalJson(filePath, schema, label) {
  if (!filePath) return null;
  const raw = await fsp.readFile(filePath, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid ${label} JSON at ${filePath}: ${err.message}`, { cause: err });
  }
  return schema.parse(parsed);
}

function inferSessionIdFromSummaryPath(summaryPath) {
  if (!summaryPath) return '';
  const base = path.basename(summaryPath);
  const m = /^(.+)-summary\.md$/.exec(base);
  return m ? m[1] : '';
}

export async function runMeetingSummarizeCli(
  argv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    model,
    registry,
    generateTextImpl,
  } = {},
) {
  const opts = parseCliArgs(argv);

  if (opts.help || argv.length === 0) {
    printHelp((line) => stdout.write(`${line}\n`));
    return 0;
  }

  const { config, configPath } = await loadEnrichConfig({
    configPath: opts.configPath || undefined,
    env,
  });

  if (opts.promoteCandidate) {
    if (!opts.outMdPath) {
      throw new Error('--promote-candidate requires --out-md <summary.md>');
    }
    const sessionId = opts.sessionId || inferSessionIdFromSummaryPath(opts.outMdPath);
    if (!sessionId) {
      throw new Error('--promote-candidate requires --session <id> or an <id>-summary.md path');
    }
    const promoted = await promoteCandidateSummary({
      sessionId,
      summaryPath: opts.outMdPath,
      artifactsDir: opts.artifactsDir || (env?.MEET_ARTIFACTS_DIR || ''),
    });
    stderr.write(
      `[meeting-summarize] Promoted candidate summary to ${promoted.summaryPath}${
        promoted.archivedRevisionPath ? ` (archived previous to ${promoted.archivedRevisionPath})` : ''
      }\n`,
    );
    if (opts.json) {
      stdout.write(`${JSON.stringify(promoted, null, 2)}\n`);
    } else {
      stdout.write(promoted.markdown);
    }
    return 0;
  }

  if (!opts.inPath && !opts.minutesPath) {
    throw new Error(
      'Missing required option --in <transcript.json|-> (or --minutes <minutes.v1.json>). Run "meeting-summarize --help" for usage.',
    );
  }

  const transcript = opts.inPath ? await readTranscriptInput(opts.inPath, { stdin }) : null;
  const minutes = await readOptionalJson(opts.minutesPath, MinutesV1Schema, 'minutes.v1');
  const calendar = await readOptionalJson(opts.calendarPath, CalendarV1Schema, 'calendar.v1');
  const glossary = await readOptionalJson(opts.glossaryPath, GlossaryV1Schema, 'glossary.v1');
  const links = await readOptionalJson(opts.linksPath, LinksV1Schema, 'links.v1');
  const userNotes = opts.notesFilePath ? await fsp.readFile(opts.notesFilePath, 'utf8') : '';

  const pairsInfo = await loadConfusionPairs({
    config,
    configPath,
    confusionPairsPath: opts.confusionPairsPath || undefined,
    env,
  });

  const obsidianRoot = opts.obsidianRoot || env?.MEET_OBSIDIAN_ROOT || config.vaultDir || '';
  const artifactsDir =
    opts.artifactsDir ||
    env?.MEET_ARTIFACTS_DIR ||
    (opts.outMdPath ? path.dirname(path.resolve(opts.outMdPath)) : '');

  const result = await generateMeetingSummary({
    transcript,
    minutes,
    calendar,
    glossary,
    links,
    confusionPairs: pairsInfo.pairs,
    userNotes,
    parentNoteMarkdown: userNotes,
    config,
    model,
    modelSpec: opts.modelSpec || env?.MEET_ENRICH_SUMMARIZE_MODEL || '',
    registry,
    preset: opts.preset || env?.MEET_ENRICH_PRESET || undefined,
    instructions: opts.instructions || env?.MEET_ENRICH_INSTRUCTIONS || '',
    force: opts.force,
    citationStyle: opts.citationStyle,
    obsidianRoot,
    artifactsDir,
    transcriptRelPath: opts.transcriptRelPath,
    minutesRelPath: opts.minutesRelPath,
    summaryPath: opts.outMdPath,
    allowOverwriteEdited:
      opts.allowOverwriteEdited || env?.MEET_ENRICH_ALLOW_OVERWRITE_EDITED === '1',
    generateTextImpl,
    onProgress: ({ model: activeModel, preset: activePreset, lengthTier }) => {
      stderr.write(
        `[meeting-summarize] Synthesizing summary (model=${activeModel}, preset=${activePreset}, tier=${lengthTier})...\n`,
      );
    },
  });

  if (result.skipped) {
    stderr.write(
      `[meeting-summarize] Skipped LLM generation (${result.reason}: words=${result.wordCount}, chars=${result.formattedChars}, hasUserNotes=${result.hasUserNotes})\n`,
    );
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          skipped: true,
          reason: result.reason,
          sessionId: result.sessionId,
          wordCount: result.wordCount,
          formattedChars: result.formattedChars,
          hasUserNotes: result.hasUserNotes,
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (result.needsConfirmation) {
    stderr.write(
      `[meeting-summarize] Staged candidate summary (${result.guard.errorCode}) at ${result.guard.candidateSummaryPath}\n`,
    );
  } else if (result.written) {
    stderr.write(
      `[meeting-summarize] Wrote summary to ${result.guard.summaryPath}${
        result.guard.archivedRevisionPath
          ? ` (archived previous to ${result.guard.archivedRevisionPath})`
          : ''
      }\n`,
    );
  }

  if (opts.json) {
    stdout.write(
      `${JSON.stringify(
        {
          ok: true,
          skipped: false,
          reason: null,
          sessionId: result.sessionId,
          status: result.status,
          written: result.written,
          needsConfirmation: result.needsConfirmation,
          errorCode: result.errorCode,
          summaryPath: result.guard?.summaryPath || null,
          candidateSummaryPath: result.guard?.candidateSummaryPath || null,
          archivedRevisionPath: result.guard?.archivedRevisionPath || null,
          lastGeneratedSummarySha256: result.guard?.lastGeneratedSummarySha256 || null,
          meta: result.meta,
          ...(!opts.outMdPath ? { markdown: result.markdown } : {}),
        },
        null,
        2,
      )}\n`,
    );
  } else if (!opts.outMdPath) {
    stdout.write(result.markdown);
  }

  return 0;
}

function isMainEntrypoint() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    const realEntry = fs.realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(realEntry).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainEntrypoint()) {
  runMeetingSummarizeCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[meeting-summarize] ERROR: ${formatEnrichError(err)}`);
      process.exitCode = 1;
    });
}
