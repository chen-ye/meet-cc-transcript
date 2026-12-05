#!/usr/bin/env node

import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { fetchEventsForWindow } from '../packages/meeting-enrich/src/calendar/gws.mjs';
import {
  extractMeetCodesFromEvent,
  isUntitledSession,
  matchSessionToGcalEvent,
  normalizeMeetCodeFromString,
  parseEventTimeRange,
  parseNdjsonPages,
} from '../packages/meeting-enrich/src/calendar/match.mjs';
import { loadConfig } from '../sink/config.mjs';
import { SinkEngine } from '../sink/core.mjs';

export {
  extractMeetCodesFromEvent,
  isUntitledSession,
  matchSessionToGcalEvent,
  normalizeMeetCodeFromString,
  parseEventTimeRange,
  parseNdjsonPages,
};

function printHelp() {
  console.log(`Usage:
  node scripts/backfill-gcal-titles.mjs [options]

Match untitled/code-only saved meetings in meet-sink against Google Calendar (via gws CLI)
and backfill proper titles + Obsidian note filenames.

Options:
  --dry-run                Show proposed renames without modifying meet-sink or Obsidian
  --sink-url <url>         Override meet-sink HTTP URL (default: http://127.0.0.1:<config.port>)
  --calendar-id <id,...>   Comma-separated Google Calendar IDs (default: primary + owner/writer calendars)
  --primary-only           Query only the user's primary calendar
  --page-limit <n>         Max paginated event pages per calendar (default: 20)
  --json                   Output summary report as JSON
  -h, --help               Show this help text

Examples:
  node scripts/backfill-gcal-titles.mjs --dry-run
  npm run backfill:titles
  node scripts/backfill-gcal-titles.mjs --calendar-id primary --dry-run
`);
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    sinkUrl: '',
    calendarIds: [],
    primaryOnly: false,
    pageLimit: 20,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--primary-only') {
      opts.primaryOnly = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--sink-url') {
      opts.sinkUrl = String(argv[++i] || '').trim().replace(/\/+$/, '');
    } else if (arg === '--calendar-id') {
      const raw = String(argv[++i] || '');
      for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
        opts.calendarIds.push(part);
      }
    } else if (arg === '--page-limit') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1 || val > 200) {
        throw new Error(`Invalid --page-limit value: ${argv[i]}`);
      }
      opts.pageLimit = val;
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }
  return opts;
}

async function loadSinkSessionsAndUpdater({
  sinkUrl,
  authToken,
  vaultDir,
  meetingsSubdir,
  artifactsSubdir,
}) {
  const headers = {
    'Content-Type': 'application/json',
    'X-Meet-Sink': '1',
  };
  if (authToken) {
    headers.Authorization = `Bearer ${authToken}`;
  }

  let res;
  try {
    res = await fetch(`${sinkUrl}/v1/sessions`, { headers });
  } catch {
    // Fall through to offline SinkEngine when daemon is not running
    res = null;
  }

  if (res) {
    if (!res.ok) {
      let detail = '';
      try {
        const errData = await res.json();
        if (errData?.error) detail = `: ${errData.error}`;
      } catch {
        // Ignore non-JSON error body
      }
      throw new Error(`meet-sink HTTP ${res.status} fetching /v1/sessions${detail}`);
    }
    const data = await res.json();
    if (!Array.isArray(data?.sessions)) {
      throw new Error(`Invalid /v1/sessions response from ${sinkUrl}: missing sessions array`);
    }
    return {
      mode: 'http',
      sessions: data.sessions,
      async updateTitle(session, newTitle) {
        const putRes = await fetch(
          `${sinkUrl}/v1/sessions/${encodeURIComponent(session.sessionId)}`,
          {
            method: 'PUT',
            headers,
            body: JSON.stringify({
              meetingCode: session.meetingCode,
              title: newTitle,
              startTime: session.startTime,
              lastUpdated: session.syncedUpdatedAt || session.startTime,
              lifecycle: session.status === 'prejoin' ? 'prejoin' : 'backfill',
            }),
          },
        );
        if (!putRes.ok) {
          throw new Error(`HTTP ${putRes.status} updating ${session.sessionId}`);
        }
        return (await putRes.json()).session;
      },
    };
  }

  if (!vaultDir) {
    throw new Error('meet-sink HTTP daemon is not reachable and vaultDir is unset.');
  }
  const engine = new SinkEngine({
    config: { vaultDir, meetingsSubdir, artifactsSubdir },
  });
  await engine.init();
  const sessions = await engine.listSessions();
  return {
    mode: 'engine',
    sessions,
    async updateTitle(session, newTitle) {
      return await engine.upsertSession(session.sessionId, {
        meetingCode: session.meetingCode,
        title: newTitle,
        startTime: session.startTime,
        lastUpdated: session.syncedUpdatedAt || session.startTime,
        lifecycle: 'backfill',
      });
    },
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  const loaded = await loadConfig();
  const cfg = loaded.config;
  const sinkUrl = opts.sinkUrl || `http://127.0.0.1:${cfg.port}`;

  const sink = await loadSinkSessionsAndUpdater({
    sinkUrl,
    authToken: cfg.authToken,
    vaultDir: cfg.vaultDir,
    meetingsSubdir: cfg.meetingsSubdir,
    artifactsSubdir: cfg.artifactsSubdir,
  });

  const untitled = sink.sessions.filter(isUntitledSession);
  if (untitled.length === 0) {
    const report = {
      ok: true,
      mode: sink.mode,
      totalSessions: sink.sessions.length,
      untitledSessions: 0,
      updated: [],
      unmatched: [],
    };
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `No untitled meetings found (${sink.sessions.length} total session(s) in meet-sink).`,
      );
    }
    return;
  }

  const times = untitled.map((s) => Number(s.startTime)).filter((t) => Number.isFinite(t) && t > 0);
  const now = Date.now();
  const minMs = times.length > 0 ? Math.min(...times) - 2 * 86400000 : now - 30 * 86400000;
  const maxMs = times.length > 0 ? Math.max(...times) + 2 * 86400000 : now + 30 * 86400000;
  const timeMinIso = new Date(minMs).toISOString();
  const timeMaxIso = new Date(maxMs).toISOString();

  const { calendarIds, events: allEvents } = await fetchEventsForWindow({
    timeMinIso,
    timeMaxIso,
    calendarIds: opts.calendarIds,
    primaryOnly: opts.primaryOnly,
    pageLimit: opts.pageLimit,
  });

  const updated = [];
  const unmatched = [];

  for (const session of untitled) {
    const match = matchSessionToGcalEvent(session, allEvents);
    if (!match.matched) {
      unmatched.push({
        sessionId: session.sessionId,
        meetingCode: session.meetingCode,
        startedAt: session.startTime ? new Date(session.startTime).toISOString() : '',
        reason: match.reason,
      });
      continue;
    }

    let nextNoteRelPath = session.noteRelPath;
    if (!opts.dryRun) {
      const updatedRecord = await sink.updateTitle(session, match.title);
      if (updatedRecord?.noteRelPath) {
        nextNoteRelPath = updatedRecord.noteRelPath;
      }
    }

    updated.push({
      sessionId: session.sessionId,
      meetingCode: session.meetingCode,
      oldTitle: session.title,
      newTitle: match.title,
      matchType: match.matchType,
      noteRelPath: nextNoteRelPath,
    });
  }

  const report = {
    ok: true,
    dryRun: opts.dryRun,
    mode: sink.mode,
    calendarsQueried: calendarIds,
    eventsFetched: allEvents.length,
    totalSessions: sink.sessions.length,
    untitledSessions: untitled.length,
    updated,
    unmatched,
  };

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  console.log(
    `[gcal-backfill] ${opts.dryRun ? 'DRY RUN — ' : ''}${updated.length} matched, ${unmatched.length} unmatched (${untitled.length} untitled of ${sink.sessions.length} total, ${allEvents.length} events scanned).`,
  );
  for (const u of updated) {
    console.log(`  ✔ ${u.sessionId}: "${u.oldTitle}" -> "${u.newTitle}" (${u.matchType})`);
  }
  for (const m of unmatched) {
    console.log(`  - ${m.sessionId} (${m.startedAt}): skipped (${m.reason})`);
  }
}

const isEntrypoint =
  typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error(`[gcal-backfill] ERROR: ${err?.message || err}`);
    process.exit(1);
  });
}
