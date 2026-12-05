#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { loadEnrichConfig } from '../src/config.mjs';
import { formatEnrichError } from '../src/providers/errors.mjs';
import {
  DEFAULT_ALLOWED_COMMANDS,
  discoverMeetingLinks,
  writeJsonAtomic,
} from '../src/link/index.mjs';
import { CalendarV1Schema } from '../src/schemas/calendar.mjs';
import { MinutesV1Schema } from '../src/schemas/minutes.mjs';

export function printHelp(out = console.log) {
  out(`meeting-link - Read-only BYO ACP cross-corpus discovery & anti-spam linker

Usage:
  meeting-link [options]

Reads a validated minutes.v1.json payload (file or stdin "-"), delegates
read-only cross-corpus discovery to a configured ACP agent, enforces strict
permission and path-containment gates, runs 1-turn JSON schema repair if needed,
and emits anti-spam gated links.v1.json.

Options:
  --in <minutes.v1.json|->   Input minutes.v1 JSON path or "-" for stdin (default: "-")
  --calendar <file>          Optional calendar.v1.json for attendee/event context
  --notes-file <md>          Optional user notes markdown file (e.g. ## Notes)
  --vault-dir <dir>          Workspace/vault root cwd for ACP agent (default: config.vaultDir or cwd)
  --agent-cmd <cmd>          ACP agent command (e.g. "opencode acp")
  --timeout-ms <ms>          ACP execution timeout in milliseconds (default: 120000)
  --config <file>            Path to meeting-enrich config.json
  --out <links.v1.json>      Write links.v1.json atomically to <file>
  --json                     Emit links.v1 JSON to stdout (even when --out is set)
  -h, --help                 Show this help text

Examples:
  meeting-link --in minutes.v1.json --vault-dir ~/Vault --agent-cmd "opencode acp" --out links.v1.json
  cat minutes.v1.json | meeting-link --in - --calendar calendar.v1.json --notes-file notes.md --json
  meeting-link --in minutes.v1.json --config ~/.config/meeting-enrich/config.json --timeout-ms 90000 --json`);
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Option ${flag} requires a value`);
  }
  return argv[index + 1];
}

export function parseCliArgs(argv) {
  const args = [...argv];
  if (args.length > 0 && args[0] === 'help') {
    return { help: true };
  }

  const opts = {
    help: false,
    inPath: '-',
    calendarPath: '',
    notesFile: '',
    vaultDir: '',
    agentCmd: '',
    timeoutMs: null,
    configPath: '',
    outPath: '',
    json: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--in') {
      opts.inPath = requireNextArg(args, i, arg);
      i += 1;
    } else if (arg === '--calendar') {
      opts.calendarPath = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--notes-file') {
      opts.notesFile = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--vault-dir') {
      opts.vaultDir = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--agent-cmd') {
      opts.agentCmd = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--timeout-ms') {
      const raw = requireNextArg(args, i, arg);
      i += 1;
      const ms = Number(raw);
      if (!Number.isFinite(ms) || ms <= 0) {
        throw new Error(`Invalid --timeout-ms value: ${raw}`);
      }
      opts.timeoutMs = Math.floor(ms);
    } else if (arg === '--config') {
      opts.configPath = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--out') {
      opts.outPath = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    } else {
      throw new Error(`Unexpected positional argument: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

async function readStreamUtf8(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonFileOrStdin(sourcePath, stdin) {
  const raw =
    !sourcePath || sourcePath === '-'
      ? await readStreamUtf8(stdin)
      : await fsp.readFile(sourcePath, 'utf8');
  if (!raw.trim()) {
    throw new Error('Input minutes JSON is empty');
  }
  return JSON.parse(raw);
}

async function readOptionalAllowedCommands(configPath, exists) {
  if (!exists || !configPath) return DEFAULT_ALLOWED_COMMANDS;
  try {
    const raw = JSON.parse(await fsp.readFile(configPath, 'utf8'));
    if (Array.isArray(raw?.link?.allowedCommands) && raw.link.allowedCommands.length > 0) {
      return raw.link.allowedCommands;
    }
  } catch {
    // Fall back to default allowlist
  }
  return DEFAULT_ALLOWED_COMMANDS;
}

function formatProgressLine(event) {
  if (!event || typeof event !== 'object') return '';
  if (event.type === 'tool_call' || event.type === 'tool_call_update') {
    const label = event.title || event.name || event.kind || event.toolCallId || 'tool';
    const status = event.status ? ` (${event.status})` : '';
    return `[meeting-link] ${event.type}: ${label}${status}\n`;
  }
  if (event.type === 'permission') {
    const verdict = event.allowed ? 'ALLOWED' : 'REJECTED';
    const label = event.title || event.name || event.kind || 'tool';
    return `[meeting-link] permission ${verdict}: ${label} (${event.reason})\n`;
  }
  if (event.type === 'schema_repair') {
    return `[meeting-link] schema_repair: ${event.error}\n`;
  }
  return '';
}

export async function runMeetingLinkCli(
  argv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    onProgress,
  } = {},
) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp((line) => stdout.write(`${line}\n`));
    return 0;
  }

  const loaded = await loadEnrichConfig({
    configPath: opts.configPath || undefined,
    env,
  });
  const config = loaded.config;
  const allowedCommands = await readOptionalAllowedCommands(loaded.configPath, loaded.exists);

  const rawMinutes = await readJsonFileOrStdin(opts.inPath, stdin);
  const minutes = MinutesV1Schema.parse(rawMinutes);

  let calendar = null;
  if (opts.calendarPath) {
    const rawCal = JSON.parse(await fsp.readFile(opts.calendarPath, 'utf8'));
    calendar = CalendarV1Schema.parse(rawCal);
  }

  let userNotes = '';
  if (opts.notesFile) {
    userNotes = await fsp.readFile(opts.notesFile, 'utf8');
  }

  const vaultDir = path.resolve(opts.vaultDir || config.vaultDir || process.cwd());
  const agentCmd = opts.agentCmd || config.link.acpCommand;
  const timeoutMs = opts.timeoutMs ?? config.link.timeoutMs;

  const progressHandler = (event) => {
    const line = formatProgressLine(event);
    if (line) {
      stderr.write(line);
    }
    if (typeof onProgress === 'function') {
      onProgress(event);
    }
  };

  const linksV1 = await discoverMeetingLinks({
    minutes,
    calendar,
    userNotes,
    vaultDir,
    agentCmd,
    allowedCommands,
    timeoutMs,
    maxVerified: config.link.maxVerified,
    maxPossibleRelated: config.link.maxPossibleRelated,
    env,
    onProgress: progressHandler,
  });

  const serialized = `${JSON.stringify(linksV1, null, 2)}\n`;
  if (opts.outPath) {
    const writtenPath = await writeJsonAtomic(opts.outPath, linksV1);
    stderr.write(
      `[meeting-link] Wrote links.v1 (${linksV1.verified.length} verified, ${linksV1.possibleRelated.length} possibleRelated) to ${writtenPath}\n`,
    );
    if (opts.json) {
      stdout.write(serialized);
    }
  } else {
    stdout.write(serialized);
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
  runMeetingLinkCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[meeting-link] ERROR: ${formatEnrichError(err)}`);
      process.exitCode = 1;
    });
}
