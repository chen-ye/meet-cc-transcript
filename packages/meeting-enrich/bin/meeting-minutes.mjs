#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { loadEnrichConfig } from '../src/config.mjs';
import { readTranscriptInput } from '../src/input.mjs';
import {
  formatEnrichError,
  generateMeetingMinutes,
  normalizeSummarizePreset,
  writeFileAtomic,
} from '../src/minutes/index.mjs';
import { CalendarV1Schema } from '../src/schemas/calendar.mjs';
import { GlossaryV1Schema } from '../src/schemas/glossary.mjs';
import { MinutesChatterModeSchema } from '../src/schemas/minutes.mjs';

const VALID_CITATION_STYLES = new Set(['auto', 'obsidian', 'standalone']);

function printHelp(out = (line) => process.stdout.write(`${line}\n`)) {
  out(`meeting-minutes - Grounded meeting minutes extractor (Stage 0/1 pipeline)

Usage:
  meeting-minutes --in <transcript.json|-> [options]

Options:
  --in <file|->                  Transcript JSON path or "-" for stdin
  --calendar <file>              Optional calendar.v1.json for attendee verification
  --glossary <file>              Optional glossary.v1.json for per-chunk term hints
  --notes-file <md>              Optional user notes markdown file for focus weighting
  --model <provider:model>       Model spec (e.g. "local:default", "apple:system", "google:gemini-2.5-flash")
  --preset <name>                Meeting preset: auto | standup | 1on1 | review | interview (default: auto)
  --chatter <aside|omit|keep>    Chatter handling policy (default: aside)
  --citation-style <style>       Citation format: auto | obsidian | standalone (default: auto)
  --obsidian-root <dir>          Vault root directory for vault-relative wikilink citations
  --transcript-rel-path <path>   Vault-relative transcript markdown path for obsidian citations
  --chunk-chars <n>              Override adaptive chunk character budget
  --out <minutes.v1.json>        Write validated minutes.v1 JSON atomically to <file>
  --out-md <minutes.md>          Write rendered Markdown minutes atomically to <file>
  --config <file>                Path to meeting-enrich config.json
  --json                         Write minutes.v1 JSON to stdout (logs/progress go to stderr)
  -h, --help                     Show this help text

Examples:
  meeting-minutes --in session-transcript.json --out minutes.v1.json --out-md session-minutes.md
  cat transcript.json | meeting-minutes --in - --model apple:system --chatter omit --json
  meeting-minutes --in transcript.json --calendar calendar.v1.json --glossary glossary.v1.json --notes-file note.md --json
  meeting-minutes --in transcript.json --obsidian-root ~/Vault --transcript-rel-path Meetings/_artifacts/abc-transcript.md --citation-style obsidian --out-md abc-minutes.md`);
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
    calendarPath: '',
    glossaryPath: '',
    notesFilePath: '',
    modelSpec: '',
    preset: '',
    chatter: '',
    citationStyle: 'auto',
    obsidianRoot: '',
    transcriptRelPath: '',
    chunkChars: undefined,
    outPath: '',
    outMdPath: '',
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
    } else if (arg === '--calendar') {
      opts.calendarPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--glossary') {
      opts.glossaryPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--notes-file') {
      opts.notesFilePath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--model') {
      opts.modelSpec = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--preset') {
      opts.preset = normalizeSummarizePreset(requireNextArg(argv, i, arg));
      i += 1;
    } else if (arg === '--chatter') {
      const val = requireNextArg(argv, i, arg).trim();
      i += 1;
      opts.chatter = MinutesChatterModeSchema.parse(val);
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
    } else if (arg === '--transcript-rel-path') {
      opts.transcriptRelPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--chunk-chars') {
      const raw = requireNextArg(argv, i, arg).trim();
      i += 1;
      const num = Number.parseInt(raw, 10);
      if (!Number.isFinite(num) || num < 200) {
        throw new Error(`Invalid --chunk-chars "${raw}": expected an integer >= 200`);
      }
      opts.chunkChars = num;
    } else if (arg === '--out') {
      opts.outPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--out-md') {
      opts.outMdPath = requireNextArg(argv, i, arg).trim();
      i += 1;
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

export async function runMeetingMinutesCli(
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

  const inPath = opts.inPath;
  if (!inPath) {
    throw new Error(
      'Missing required option --in <transcript.json|->. Run "meeting-minutes --help" for usage.',
    );
  }

  const { config } = await loadEnrichConfig({
    configPath: opts.configPath || undefined,
    env,
  });

  const transcript = await readTranscriptInput(inPath, { stdin });
  const calendar = await readOptionalJson(opts.calendarPath, CalendarV1Schema, 'calendar.v1');
  const glossary = await readOptionalJson(opts.glossaryPath, GlossaryV1Schema, 'glossary.v1');
  const userNotes = opts.notesFilePath ? await fsp.readFile(opts.notesFilePath, 'utf8') : '';
  const obsidianRoot = opts.obsidianRoot || config.vaultDir || '';

  const { minutes, markdown, warnings, meta } = await generateMeetingMinutes({
    transcript,
    calendar,
    glossary,
    userNotes,
    config,
    model,
    modelSpec: opts.modelSpec,
    registry,
    chatter: opts.chatter || undefined,
    preset: opts.preset || undefined,
    chunkChars: opts.chunkChars,
    citationStyle: opts.citationStyle,
    obsidianRoot,
    transcriptRelPath: opts.transcriptRelPath,
    generateTextImpl,
    onProgress: (ev) => {
      if (ev?.stage === 'warning') {
        stderr.write(`[meeting-minutes] WARNING: ${ev.message}\n`);
        return;
      }
      const { chunkIndex, totalChunks, turnCount, glossaryHintCount } = ev;
      stderr.write(
        `[meeting-minutes] Extracting chunk ${chunkIndex + 1}/${totalChunks} (${turnCount} turns, ${glossaryHintCount} glossary hints)...\n`,
      );
    },
  });

  if (Array.isArray(warnings) && warnings.length > 0) {
    stderr.write(`[meeting-minutes] Completed with ${warnings.length} warning(s).\n`);
  }

  const jsonText = `${JSON.stringify(minutes, null, 2)}\n`;

  if (opts.outPath) {
    const writtenJson = await writeFileAtomic(opts.outPath, jsonText);
    stderr.write(`[meeting-minutes] Wrote minutes.v1 (${meta.model}) to ${writtenJson}\n`);
  }

  if (opts.outMdPath) {
    const writtenMd = await writeFileAtomic(opts.outMdPath, markdown);
    stderr.write(`[meeting-minutes] Wrote markdown minutes to ${writtenMd}\n`);
  }

  if (opts.json || (!opts.outPath && !opts.outMdPath)) {
    stdout.write(jsonText);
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
  runMeetingMinutesCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[meeting-minutes] ERROR: ${formatEnrichError(err)}`);
      process.exitCode = 1;
    });
}
