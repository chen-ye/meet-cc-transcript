#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  CANONICAL_STAGES,
  formatEnrichError,
  parseStagesList,
  runBatchEnrich,
  runSessionEnrich,
} from '../src/enrich/index.mjs';
import { MinutesChatterModeSchema } from '../src/schemas/minutes.mjs';
import { normalizeSummarizePreset } from '../src/summarize/prompts.mjs';

function printMainHelp(out = (line) => process.stdout.write(`${line}\n`)) {
  out(`meeting-enrich - Modular meeting enrichment DAG orchestrator & batch runner

Usage:
  meeting-enrich <subcommand> [options]

Subcommands:
  run       Enrich a single meeting session (calendar -> glossary -> minutes -> link -> summarize)
  batch     Scan vault _artifacts/*-transcript.json and enrich multiple sessions
  help      Show help for a subcommand

Options:
  -h, --help      Show help

Examples:
  meeting-enrich run --from-env
  meeting-enrich run --session abc-defg-hij_1788990000000 --vault-dir ~/Vault --no-link
  meeting-enrich run --session abc-defg-hij_1788990000000 --stages summarize --preset standup
  meeting-enrich batch --vault-dir ~/Vault --missing-only --limit 10 --concurrency 2 --dry-run`);
}

function printSubcommandHelp(sub, out = (line) => process.stdout.write(`${line}\n`)) {
  if (sub === 'run') {
    out(`Usage:
  meeting-enrich run [options]

Options:
  --session <id>               Session ID (or read from MEET_SESSION_ID)
  --from-env                   Read MEET_* and MEET_ENRICH_* hook environment variables
  --vault-dir <dir>            Vault directory (default: MEET_VAULT_DIR, config.vaultDir, or sinkConfigPath)
  --obsidian-root <dir>        Obsidian vault root (auto-discovered via .obsidian/)
  --artifacts-dir <dir>        Artifacts directory (default: <vault>/Meetings/_artifacts)
  --meetings-dir <dir>         Meetings note directory (default: <vault>/Meetings)
  --note-path <md>             Parent meeting note path (for ## Notes and minutes link check)
  --transcript-json <file>     Transcript JSON path (or --in <file>)
  --transcript-md <file>       Transcript Markdown path
  --summary-path <file>        Output -summary.md path
  --stages <csv>               Comma-separated stages: ${CANONICAL_STAGES.join(',')}
  --no-link                    Skip ACP link discovery stage
  --preset <name>              Summary preset: auto | standup | 1on1 | review | interview
  --instructions <text>        Custom summary instructions
  --minutes-model <spec>       Model spec for Stage 1 minutes
  --summarize-model <spec>     Model spec for Stage 2 summarize
  --chatter <aside|omit|keep>  Chatter policy for Stage 1 minutes
  --force                      Bypass stage fingerprint caches and substance guard
  --dry-run                    Show planned/cached/widened stages without running models
  --allow-overwrite-edited     Archive human-edited -summary.md and overwrite/promote
  --events-file <json>         Local calendar events JSON/NDJSON file
  --agent-cmd <cmd>            Override ACP command for link stage
  --config <file>              Path to meeting-enrich config.json
  --json                       Emit machine-readable JSON result to stdout
  -h, --help                   Show this help text`);
    return;
  }

  if (sub === 'batch') {
    out(`Usage:
  meeting-enrich batch [options]

Options:
  --vault-dir <dir>            Vault directory (default: MEET_VAULT_DIR, config.vaultDir, or sinkConfigPath)
  --obsidian-root <dir>        Obsidian vault root
  --artifacts-dir <dir>        Artifacts directory
  --meetings-dir <dir>         Meetings directory
  --missing-only               Only process sessions lacking a generated summary/target artifact
  --stages <csv>               Comma-separated stages to run per session
  --no-link                    Skip ACP link discovery stage
  --limit <n>                  Maximum number of sessions to process
  --concurrency <n>            Max concurrent sessions (default: 1)
  --dry-run                    Preview matched sessions and stage plans without executing
  --force                      Bypass stage fingerprint caches and substance guard
  --preset <name>              Summary preset
  --instructions <text>        Custom summary instructions
  --minutes-model <spec>       Model spec for Stage 1 minutes
  --summarize-model <spec>     Model spec for Stage 2 summarize
  --chatter <aside|omit|keep>  Chatter policy for Stage 1 minutes
  --allow-overwrite-edited     Archive human-edited -summary.md and overwrite/promote
  --events-file <json>         Local calendar events JSON/NDJSON file
  --agent-cmd <cmd>            Override ACP command for link stage
  --config <file>              Path to meeting-enrich config.json
  --json                       Emit JSON report to stdout
  -h, --help                   Show this help text`);
    return;
  }

  printMainHelp(out);
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Option ${flag} requires a value`);
  }
  return argv[index + 1];
}

function parseIntOpt(raw, flag, minVal = 1) {
  const num = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isFinite(num) || num < minVal || String(num) !== String(raw).trim()) {
    throw new Error(`Invalid ${flag} value "${raw}": expected integer >= ${minVal}`);
  }
  return num;
}

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    fromEnv: false,
    sessionId: '',
    vaultDir: '',
    obsidianRoot: '',
    artifactsDir: '',
    meetingsDir: '',
    notePath: '',
    transcriptJsonPath: '',
    transcriptMdPath: '',
    summaryPath: '',
    stages: null,
    noLink: undefined,
    preset: '',
    instructions: '',
    minutesModel: '',
    summarizeModel: '',
    chatter: '',
    force: false,
    dryRun: false,
    allowOverwriteEdited: undefined,
    eventsFile: '',
    agentCmd: '',
    configPath: '',
    missingOnly: false,
    limit: null,
    concurrency: 1,
    json: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--from-env') {
      opts.fromEnv = true;
    } else if (arg === '--session' || arg === '--session-id') {
      opts.sessionId = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--vault-dir') {
      opts.vaultDir = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--obsidian-root') {
      opts.obsidianRoot = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--artifacts-dir') {
      opts.artifactsDir = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--meetings-dir') {
      opts.meetingsDir = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--note-path') {
      opts.notePath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--transcript-json' || arg === '--in') {
      opts.transcriptJsonPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--transcript-md') {
      opts.transcriptMdPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--summary-path') {
      opts.summaryPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--stages') {
      opts.stages = parseStagesList(requireNextArg(argv, i, arg));
      i += 1;
    } else if (arg === '--no-link') {
      opts.noLink = true;
    } else if (arg === '--preset') {
      opts.preset = normalizeSummarizePreset(requireNextArg(argv, i, arg));
      i += 1;
    } else if (arg === '--instructions') {
      opts.instructions = requireNextArg(argv, i, arg);
      i += 1;
    } else if (arg === '--minutes-model') {
      opts.minutesModel = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--summarize-model') {
      opts.summarizeModel = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--chatter') {
      opts.chatter = MinutesChatterModeSchema.parse(requireNextArg(argv, i, arg).trim());
      i += 1;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--allow-overwrite-edited') {
      opts.allowOverwriteEdited = true;
    } else if (arg === '--events-file') {
      opts.eventsFile = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--agent-cmd') {
      opts.agentCmd = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--config') {
      opts.configPath = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--missing-only') {
      opts.missingOnly = true;
    } else if (arg === '--limit') {
      opts.limit = parseIntOpt(requireNextArg(argv, i, arg), '--limit', 0);
      i += 1;
    } else if (arg === '--concurrency') {
      opts.concurrency = parseIntOpt(requireNextArg(argv, i, arg), '--concurrency', 1);
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

export async function runMeetingEnrichCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    model,
    registry,
    generateTextImpl,
    gwsRunner,
  } = {},
) {
  if (argv.length === 0 || argv[0] === '-h' || argv[0] === '--help') {
    printMainHelp((line) => stdout.write(`${line}\n`));
    return 0;
  }

  if (argv[0] === 'help') {
    printSubcommandHelp(argv[1] || '', (line) => stdout.write(`${line}\n`));
    return 0;
  }

  let subcommand = 'run';
  let rest = argv;
  if (argv[0] === 'run' || argv[0] === 'batch') {
    subcommand = argv[0];
    rest = argv.slice(1);
  } else if (!argv[0].startsWith('-')) {
    throw new Error(`Unknown subcommand "${argv[0]}". Expected "run", "batch", or "help".`);
  }

  const opts = parseCliArgs(rest);
  if (opts.help) {
    printSubcommandHelp(subcommand, (line) => stdout.write(`${line}\n`));
    return 0;
  }

  if (subcommand === 'batch') {
    const report = await runBatchEnrich({
      vaultDir: opts.vaultDir,
      obsidianRoot: opts.obsidianRoot,
      artifactsDir: opts.artifactsDir,
      meetingsDir: opts.meetingsDir,
      missingOnly: opts.missingOnly,
      stages: opts.stages,
      noLink: opts.noLink,
      limit: opts.limit,
      concurrency: opts.concurrency,
      dryRun: opts.dryRun,
      force: opts.force,
      preset: opts.preset,
      instructions: opts.instructions,
      minutesModel: opts.minutesModel,
      summarizeModel: opts.summarizeModel,
      chatter: opts.chatter,
      allowOverwriteEdited: Boolean(opts.allowOverwriteEdited),
      eventsFile: opts.eventsFile,
      acpAgentCmd: opts.agentCmd,
      configPath: opts.configPath,
      env,
      model,
      registry,
      generateTextImpl,
      gwsRunner,
      onSessionComplete: (outcome, idx, total) => {
        stderr.write(
          `[meeting-enrich] [${idx + 1}/${total}] ${outcome.sessionId}: ${outcome.status}${
            outcome.error ? ` (${outcome.error})` : ''
          }\n`,
        );
        if (Array.isArray(outcome.warnings) && outcome.warnings.length > 0) {
          for (const w of outcome.warnings) {
            stderr.write(
              `[meeting-enrich] ${outcome.sessionId} WARNING: ${typeof w === 'string' ? w : w.message}\n`,
            );
          }
        }
      },
    });

    if (opts.json) {
      stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    } else {
      stdout.write(
        `Processed ${report.processed}/${report.totalDiscovered} session(s) (done=${report.counts.done}, skipped=${report.counts.skipped}, needs_confirmation=${report.counts.needsConfirmation}, dry_run=${report.counts.dryRun}, errors=${report.counts.error})\n`,
      );
    }
    return report.ok ? 0 : 1;
  }

  // subcommand === 'run'
  const result = await runSessionEnrich({
    sessionId: opts.sessionId,
    vaultDir: opts.vaultDir,
    obsidianRoot: opts.obsidianRoot,
    artifactsDir: opts.artifactsDir,
    meetingsDir: opts.meetingsDir,
    notePath: opts.notePath,
    transcriptJsonPath: opts.transcriptJsonPath,
    transcriptMdPath: opts.transcriptMdPath,
    summaryPath: opts.summaryPath,
    stages: opts.stages,
    noLink: opts.noLink,
    preset: opts.preset,
    instructions: opts.instructions,
    minutesModel: opts.minutesModel,
    summarizeModel: opts.summarizeModel,
    chatter: opts.chatter,
    force: opts.force,
    dryRun: opts.dryRun,
    allowOverwriteEdited: opts.allowOverwriteEdited,
    eventsFile: opts.eventsFile,
    acpAgentCmd: opts.agentCmd,
    configPath: opts.configPath,
    env,
    model,
    registry,
    generateTextImpl,
    gwsRunner,
    onProgress: (ev) => {
      stderr.write(`[meeting-enrich] ${ev.sessionId} [${ev.stage}] ${ev.message}\n`);
    },
  });

  if (opts.json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    stdout.write(
      `[meeting-enrich] ${result.sessionId}: ${result.status}${
        result.errorCode ? ` (${result.errorCode})` : ''
      }\n`,
    );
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
  runMeetingEnrichCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[meeting-enrich] ERROR: ${formatEnrichError(err)}`);
      process.exitCode = 1;
    });
}
