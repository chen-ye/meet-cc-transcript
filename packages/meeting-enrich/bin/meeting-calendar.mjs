#!/usr/bin/env node
import fs from 'node:fs';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import {
  backfillSinkCalendarTitles,
  createSinkHttpClient,
  matchMeetingCalendar,
  resolveSinkConnection,
  writeJsonAtomic,
} from '../src/calendar/index.mjs';
import { readTranscriptInput } from '../src/input.mjs';
import { formatEnrichError } from '../src/providers/errors.mjs';

function printTopHelp(out = console.log) {
  out(`Usage:
  meeting-calendar <command> [options]

Match Google Meet sessions and transcripts against Google Calendar (via gws CLI),
emitting strict calendar.v1 JSON or backfilling untitled meet-sink sessions over HTTP.

Commands:
  match       Match a transcript or Meet code/start-time and emit calendar.v1.json
  backfill    Match untitled meet-sink sessions and update titles via HTTP PUT

Common Options:
  --config <path>          Path to meeting-enrich config JSON
  --sink-url <url>         Override meet-sink HTTP URL (default: from config or http://127.0.0.1:27182)
  --calendar-id <id,...>   Comma-separated Google Calendar IDs (default: primary + owner/writer)
  --primary-only           Query only the user's primary calendar
  --page-limit <n>         Max paginated event pages per calendar (default: 20)
  --gws-command <cmd>      Override gws executable path (default: from config or "gws")
  --events-file <json>     Read Google Calendar events from a local JSON/NDJSON file instead of gws
  --json                   Emit machine-readable JSON output
  -h, --help               Show help (use "<command> --help" for command options)

Examples:
  meeting-calendar match --in transcript.json --out calendar.v1.json
  meeting-calendar match --code abc-defg-hij --start-time 2026-11-15T19:05:00Z
  cat transcript.json | meeting-calendar match --in -
  meeting-calendar backfill --dry-run
  meeting-calendar backfill --sink-url http://127.0.0.1:27182 --json`);
}

function printMatchHelp(out = console.log) {
  out(`Usage:
  meeting-calendar match [options]

Match a transcript JSON (or explicit --code / --start-time) against Google Calendar
events and emit a validated calendar.v1 JSON payload.

Options:
  --in <file|->            Transcript JSON path or "-" for stdin
  --session-id <id>        Fetch transcript metadata from meet-sink GET /v1/sessions/:id
  --code <code|url>        Google Meet code or URL (overrides transcript.meetingCode)
  --start-time <ms|iso>    Meeting start time as epoch ms or ISO-8601 timestamp
  --events-file <json>     Use local JSON/NDJSON events file instead of invoking gws
  --calendar-id <id,...>   Comma-separated Google Calendar IDs
  --primary-only           Query only the primary calendar
  --page-limit <n>         Max paginated event pages per calendar (default: 20)
  --gws-command <cmd>      Override gws CLI command
  --sink-url <url>         Override meet-sink HTTP URL (used with --session-id)
  --config <path>          Path to meeting-enrich config JSON
  --out <file>             Write calendar.v1.json atomically to <file>
  --json                   Also write calendar.v1.json to stdout when --out is set
  -h, --help               Show this help text

Examples:
  meeting-calendar match --in Meetings/_artifacts/abc-defg-hij_1788990000000-transcript.json
  meeting-calendar match --code abc-defg-hij --start-time 1788990000000 --events-file events.json
  meeting-calendar match --in - --out calendar.v1.json < transcript.json`);
}

function printBackfillHelp(out = console.log) {
  out(`Usage:
  meeting-calendar backfill [options]

Find untitled or code-only sessions in a running meet-sink daemon, match them against
Google Calendar, and update titles strictly via HTTP PUT /v1/sessions/:sessionId.

Options:
  --dry-run                Preview proposed updates without sending HTTP PUT requests
  --sink-url <url>         Override meet-sink HTTP URL
  --calendar-id <id,...>   Comma-separated Google Calendar IDs
  --primary-only           Query only the primary calendar
  --page-limit <n>         Max paginated event pages per calendar (default: 20)
  --gws-command <cmd>      Override gws CLI command
  --events-file <json>     Use local JSON/NDJSON events file instead of invoking gws
  --config <path>          Path to meeting-enrich config JSON
  --json                   Output summary report as JSON
  -h, --help               Show this help text

Examples:
  meeting-calendar backfill --dry-run
  meeting-calendar backfill --primary-only --json
  meeting-calendar backfill --sink-url http://127.0.0.1:27182`);
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Option ${flag} requires a value`);
  }
  return argv[index + 1];
}

function parseStartTimeArg(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) {
    throw new Error('Option --start-time requires a non-empty value');
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const ms = Number(trimmed);
    if (!Number.isFinite(ms) || ms <= 0) {
      throw new Error(`Invalid --start-time epoch ms value: ${raw}`);
    }
    return ms;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`Invalid --start-time ISO timestamp: ${raw}`);
  }
  return ms;
}

export function parseCliArgs(argv) {
  const args = [...argv];
  let command = '';
  if (args.length > 0 && !args[0].startsWith('-')) {
    command = args.shift();
  }

  const opts = {
    command,
    help: false,
    inPath: '',
    sessionId: '',
    code: '',
    startTime: null,
    eventsFile: '',
    calendarIds: [],
    primaryOnly: false,
    pageLimit: 20,
    gwsCommand: '',
    sinkUrl: '',
    configPath: '',
    outPath: '',
    dryRun: false,
    json: false,
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--in') {
      opts.inPath = requireNextArg(args, i, arg);
      i += 1;
    } else if (arg === '--session-id') {
      opts.sessionId = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--code') {
      opts.code = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--start-time') {
      opts.startTime = parseStartTimeArg(requireNextArg(args, i, arg));
      i += 1;
    } else if (arg === '--events-file') {
      opts.eventsFile = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--calendar-id') {
      const raw = requireNextArg(args, i, arg);
      i += 1;
      for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.calendarIds.push(part);
      }
    } else if (arg === '--primary-only') {
      opts.primaryOnly = true;
    } else if (arg === '--page-limit') {
      const raw = requireNextArg(args, i, arg);
      i += 1;
      const val = Number(raw);
      if (!Number.isInteger(val) || val < 1 || val > 200) {
        throw new Error(`Invalid --page-limit value: ${raw}`);
      }
      opts.pageLimit = val;
    } else if (arg === '--gws-command') {
      opts.gwsCommand = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--sink-url') {
      opts.sinkUrl = requireNextArg(args, i, arg).trim().replace(/\/+$/, '');
      i += 1;
    } else if (arg === '--config') {
      opts.configPath = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--out') {
      opts.outPath = requireNextArg(args, i, arg).trim();
      i += 1;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

export async function runMeetingCalendarCli(
  argv = process.argv.slice(2),
  {
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    runner,
    fetchImpl = globalThis.fetch,
  } = {},
) {
  const opts = parseCliArgs(argv);

  if (opts.help) {
    const writeLine = (line) => stdout.write(`${line}\n`);
    if (opts.command === 'match') {
      printMatchHelp(writeLine);
    } else if (opts.command === 'backfill') {
      printBackfillHelp(writeLine);
    } else {
      printTopHelp(writeLine);
    }
    return 0;
  }

  if (!opts.command) {
    printTopHelp((line) => stderr.write(`${line}\n`));
    throw new Error('Missing subcommand ("match" or "backfill").');
  }

  if (opts.command !== 'match' && opts.command !== 'backfill') {
    throw new Error(`Unknown command "${opts.command}". Expected "match" or "backfill".`);
  }

  const conn = await resolveSinkConnection({
    sinkUrl: opts.sinkUrl,
    configPath: opts.configPath,
    env,
  });
  const gwsCommand = opts.gwsCommand || conn.enrichConfig.calendar.gwsCommand || 'gws';
  const configCalendarId = conn.enrichConfig.calendar.calendarId || '';
  const onWarning = (msg) => stderr.write(`[meeting-calendar] WARN: ${msg}\n`);

  if (opts.command === 'match') {
    if (!opts.inPath && !opts.code && !opts.sessionId) {
      throw new Error(
        'match requires --in <transcript.json|->, --code <meet-code>, or --session-id <id>. Run "meeting-calendar match --help" for usage.',
      );
    }

    let transcript = null;
    if (opts.inPath) {
      transcript = await readTranscriptInput(opts.inPath, { stdin });
    } else if (opts.sessionId) {
      const sink = createSinkHttpClient({
        sinkUrl: conn.sinkUrl,
        authToken: conn.authToken,
        fetchImpl,
      });
      const session = await sink.getSession(opts.sessionId);
      if (!session) {
        throw new Error(`Session not found in meet-sink: ${opts.sessionId}`);
      }
      transcript = {
        sessionId: session.sessionId,
        meetingCode: session.meetingCode || '',
        startTime: typeof session.startTime === 'number' ? session.startTime : null,
      };
    }

    const calendarV1 = await matchMeetingCalendar({
      transcript,
      meetingCode: opts.code,
      startTime: opts.startTime,
      eventsFile: opts.eventsFile,
      calendarIds: opts.calendarIds,
      primaryOnly: opts.primaryOnly,
      pageLimit: opts.pageLimit,
      gwsCommand,
      configCalendarId,
      runner,
      onWarning,
    });

    const jsonText = `${JSON.stringify(calendarV1, null, 2)}\n`;
    if (opts.outPath) {
      const writtenPath = await writeJsonAtomic(opts.outPath, calendarV1);
      stderr.write(`[meeting-calendar] Wrote calendar.v1 to ${writtenPath}\n`);
      if (opts.json) {
        stdout.write(jsonText);
      }
    } else {
      stdout.write(jsonText);
    }
    return 0;
  }

  // opts.command === 'backfill'
  const report = await backfillSinkCalendarTitles({
    sinkUrl: conn.sinkUrl,
    authToken: conn.authToken,
    dryRun: opts.dryRun,
    primaryOnly: opts.primaryOnly,
    calendarIds: opts.calendarIds,
    pageLimit: opts.pageLimit,
    gwsCommand,
    configCalendarId,
    runner,
    eventsFile: opts.eventsFile,
    fetchImpl,
    onWarning,
  });

  if (opts.json) {
    stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  }

  if (report.untitledSessions === 0) {
    stdout.write(
      `No untitled meetings found (${report.totalSessions} total session(s) in meet-sink).\n`,
    );
    return 0;
  }

  stdout.write(
    `[meeting-calendar] ${report.dryRun ? 'DRY RUN — ' : ''}${report.updated.length} matched, ${report.unmatched.length} unmatched (${report.untitledSessions} untitled of ${report.totalSessions} total, ${report.eventsFetched} events scanned).\n`,
  );
  for (const u of report.updated) {
    stdout.write(`  ✔ ${u.sessionId}: "${u.oldTitle}" -> "${u.newTitle}" (${u.matchType})\n`);
  }
  for (const m of report.unmatched) {
    stdout.write(`  - ${m.sessionId} (${m.startedAt}): skipped (${m.reason})\n`);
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
  runMeetingCalendarCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[meeting-calendar] ERROR: ${formatEnrichError(err)}`);
      process.exitCode = 1;
    });
}
