import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { SinkEngine } from '../../../sink/core.mjs';
import { createSinkServer } from '../../../sink/server.mjs';
import { runMeetingCalendarCli } from '../bin/meeting-calendar.mjs';
import {
  backfillSinkCalendarTitles,
  exportGoogleDocText,
  extractLinksFromEvent,
  extractRelatedCalendarTerms,
  fetchEventsForWindow,
  matchMeetingCalendar,
  matchSessionToGcalEvent,
  toCalendarV1Payload,
} from '../src/calendar/index.mjs';
import { CalendarV1Schema } from '../src/schemas/calendar.mjs';

const execFileAsync = promisify(execFile);
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(PKG_ROOT, 'bin', 'meeting-calendar.mjs');

async function withTempDir(fn) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(realTmp, 'meeting-calendar-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function getUnusedPort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function makeCaptureStream() {
  let buf = '';
  return {
    stream: {
      write(chunk) {
        buf += String(chunk);
        return true;
      },
    },
    read() {
      return buf;
    },
  };
}

test('calendar matching core is zero-dep and never touches .state.json or SinkEngine', async () => {
  const files = [
    path.join(PKG_ROOT, 'src', 'calendar', 'match.mjs'),
    path.join(PKG_ROOT, 'src', 'calendar', 'gws.mjs'),
    path.join(PKG_ROOT, 'src', 'calendar', 'index.mjs'),
    BIN_PATH,
  ];
  for (const file of files) {
    const src = await fsp.readFile(file, 'utf8');
    assert.equal(src.includes('.state.json'), false, `${path.basename(file)} must not reference .state.json`);
    assert.equal(src.includes('SinkEngine'), false, `${path.basename(file)} must not reference SinkEngine`);
  }

  for (const zeroDepFile of [files[0], files[1]]) {
    const src = await fsp.readFile(zeroDepFile, 'utf8');
    const imports = [...src.matchAll(/^\s*import\s+[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1]);
    for (const spec of imports) {
      assert.ok(
        spec.startsWith('node:') || spec.startsWith('./'),
        `${path.basename(zeroDepFile)} must only import Node built-ins or local files, found: ${spec}`,
      );
    }
  }
});

test('matchSessionToGcalEvent extracts rich calendar.v1 metadata for recurring time-window matches', () => {
  const events = [
    {
      id: 'evt_rec_1_20261110',
      recurringEventId: 'evt_rec_1',
      summary: 'Weekly Architecture Sync',
      start: { dateTime: '2026-11-10T17:00:00Z' },
      end: { dateTime: '2026-11-10T18:00:00Z' },
      htmlLink: 'https://www.google.com/calendar/event?eid=rec1',
      hangoutLink: 'https://meet.google.com/abc-defg-hij',
      conferenceData: {
        conferenceId: 'abc-defg-hij',
        entryPoints: [
          { entryPointType: 'video', uri: 'https://meet.google.com/abc-defg-hij' },
          { entryPointType: 'phone', uri: 'tel:+1-555-0100' },
        ],
      },
      organizer: { displayName: 'Alex Rivera', email: 'alex@example.com' },
      attendees: [
        { displayName: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
        { displayName: 'Sam Lee', email: 'sam@example.com', responseStatus: 'tentative' },
      ],
      location: 'Virtual https://docs.example.com/room-notes',
      description:
        'Agenda: <a href="https://tracker.example.com/PROJ-42">PROJ-42</a> and https://wiki.example.com/spec.',
      attachments: [
        {
          title: 'Architecture Spec',
          fileUrl: 'https://docs.google.com/document/d/doc-spec-123/edit',
          mimeType: 'application/vnd.google-apps.document',
        },
        {
          fileUrl: 'https://drive.google.com/open?id=drive-file-456',
        },
        {
          title: 'Explicit File',
          fileUrl: 'https://drive.example.com/file/123',
          fileId: 'explicit-123',
          mimeType: 'application/pdf',
        },
      ],
    },
    {
      id: 'evt_rec_1_20261117',
      recurringEventId: 'evt_rec_1',
      summary: 'Sprint Retrospective',
      start: { dateTime: '2026-11-17T17:00:00Z' },
      end: { dateTime: '2026-11-17T18:00:00Z' },
      conferenceData: { conferenceId: 'abc-defg-hij' },
      organizer: { displayName: 'Sam Lee', email: 'sam@example.com' },
      attendees: [
        { displayName: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted', self: false },
      ],
    },
  ];

  const matched = matchSessionToGcalEvent(
    {
      meetingCode: 'https://meet.google.com/abc-defg-hij',
      startTime: Date.parse('2026-11-10T17:04:00Z'),
    },
    events,
  );

  assert.equal(matched.matched, true);
  assert.equal(matched.matchType, 'time-window');
  assert.equal(matched.eventId, 'evt_rec_1_20261110');
  assert.equal(matched.recurringEventId, 'evt_rec_1');
  assert.equal(matched.title, 'Weekly Architecture Sync');
  assert.equal(matched.startTime, Date.parse('2026-11-10T17:00:00Z'));
  assert.equal(matched.endTime, Date.parse('2026-11-10T18:00:00Z'));
  assert.deepEqual(matched.organizer, { name: 'Alex Rivera', email: 'alex@example.com' });
  assert.deepEqual(matched.attendees, [
    { name: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
    { name: 'Sam Lee', email: 'sam@example.com', responseStatus: 'tentative', self: false },
  ]);
  assert.match(matched.description, /PROJ-42/);
  assert.equal(matched.htmlLink, 'https://www.google.com/calendar/event?eid=rec1');
  assert.equal(matched.location, 'Virtual https://docs.example.com/room-notes');
  assert.deepEqual(matched.attachments, [
    {
      title: 'Architecture Spec',
      fileUrl: 'https://docs.google.com/document/d/doc-spec-123/edit',
      fileId: 'doc-spec-123',
      mimeType: 'application/vnd.google-apps.document',
    },
    {
      title: null,
      fileUrl: 'https://drive.google.com/open?id=drive-file-456',
      fileId: 'drive-file-456',
      mimeType: null,
    },
    {
      title: 'Explicit File',
      fileUrl: 'https://drive.example.com/file/123',
      fileId: 'explicit-123',
      mimeType: 'application/pdf',
    },
  ]);
  assert.deepEqual(matched.links, [
    'https://www.google.com/calendar/event?eid=rec1',
    'https://meet.google.com/abc-defg-hij',
    'https://docs.example.com/room-notes',
    'https://tracker.example.com/PROJ-42',
    'https://wiki.example.com/spec',
    'https://docs.google.com/document/d/doc-spec-123/edit',
    'https://drive.google.com/open?id=drive-file-456',
    'https://drive.example.com/file/123',
  ]);

  const validated = CalendarV1Schema.parse(toCalendarV1Payload(matched));
  assert.equal(validated.schemaVersion, 'calendar.v1');
  assert.equal(validated.attendees.length, 2);
  assert.equal(validated.attachments.length, 3);
  assert.equal(validated.htmlLink, 'https://www.google.com/calendar/event?eid=rec1');

  // Unmatched validates cleanly against CalendarV1Schema
  const unmatched = matchSessionToGcalEvent({ meetingCode: 'zzz-zzzz-zzz', startTime: 1700000000000 }, events);
  assert.equal(unmatched.matched, false);
  const unmatchedV1 = CalendarV1Schema.parse(toCalendarV1Payload(unmatched));
  assert.equal(unmatchedV1.matched, false);
  assert.equal(unmatchedV1.htmlLink, null);
  assert.equal(unmatchedV1.location, null);
  assert.deepEqual(unmatchedV1.attachments, []);
  assert.deepEqual(unmatchedV1.attendees, []);
  assert.deepEqual(unmatchedV1.links, []);

  assert.deepEqual(extractLinksFromEvent(null), []);
});

test('fetchEventsForWindow uses pluggable runner, skips failing secondary calendars, and throws on primary failure', async () => {
  const warnings = [];
  const calls = [];
  const runner = async (args) => {
    calls.push(args);
    if (args[1] === 'calendarList') {
      return [
        'Using keyring backend: keyring',
        JSON.stringify({
          items: [
            { id: 'alex@example.com', primary: true, accessRole: 'owner' },
            { id: 'team@example.com', accessRole: 'writer' },
            { id: 'readonly@example.com', accessRole: 'reader' },
          ],
        }),
      ].join('\n');
    }
    const params = JSON.parse(args[args.indexOf('--params') + 1]);
    if (params.calendarId === 'team@example.com') {
      throw new Error('Forbidden secondary calendar');
    }
    return JSON.stringify({
      items: [{ id: 'ev-primary', summary: 'Team Sync', hangoutLink: 'https://meet.google.com/abc-defg-hij' }],
    });
  };

  const res = await fetchEventsForWindow({
    timeMinIso: '2026-11-01T00:00:00.000Z',
    timeMaxIso: '2026-11-30T00:00:00.000Z',
    runner,
    onWarning: (msg) => warnings.push(msg),
  });

  assert.deepEqual(res.calendarIds, ['primary', 'team@example.com']);
  assert.equal(res.events.length, 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /team@example\.com/);

  await assert.rejects(
    () =>
      fetchEventsForWindow({
        timeMinIso: '2026-11-01T00:00:00.000Z',
        timeMaxIso: '2026-11-30T00:00:00.000Z',
        primaryOnly: true,
        runner: async () => {
          throw new Error('Primary calendar down');
        },
      }),
    /Primary calendar down/,
  );
});

test('meeting-calendar CLI supports layered --help, match from stdin/--in/--out, and custom --gws-command', async () => {
  await withTempDir(async (tmpDir) => {
    // Top-level, match, and backfill --help include Examples:
    for (const args of [['--help'], ['match', '--help'], ['backfill', '--help']]) {
      const stdout = makeCaptureStream();
      const stderr = makeCaptureStream();
      const code = await runMeetingCalendarCli(args, {
        stdout: stdout.stream,
        stderr: stderr.stream,
      });
      assert.equal(code, 0);
      assert.match(stdout.read(), /Usage:/);
      assert.match(stdout.read(), /Examples:/);
      assert.equal(stderr.read(), '');
    }

    // Happy path: recurring event matched via --in transcript.json and --events-file, written to --out
    const transcriptPath = path.join(tmpDir, 'transcript.json');
    const eventsPath = path.join(tmpDir, 'events.json');
    const outPath = path.join(tmpDir, 'calendar.v1.json');

    await fsp.writeFile(
      transcriptPath,
      JSON.stringify({
        sessionId: 'abc-defg-hij_1794330240000',
        meetingCode: 'abc-defg-hij',
        title: 'Meet - abc-defg-hij',
        startTime: Date.parse('2026-11-10T17:04:00Z'),
        utterances: [{ speaker: 'Alex Rivera', timestamp: '17:04:00', text: 'Hello team.' }],
      }),
      'utf8',
    );

    await fsp.writeFile(
      eventsPath,
      JSON.stringify({
        items: [
          {
            id: 'evt_rec_1_20261103',
            recurringEventId: 'evt_rec_1',
            summary: 'Wrong Week Title',
            start: { dateTime: '2026-11-03T17:00:00Z' },
            end: { dateTime: '2026-11-03T18:00:00Z' },
            conferenceData: { conferenceId: 'abc-defg-hij' },
          },
          {
            id: 'evt_rec_1_20261110',
            recurringEventId: 'evt_rec_1',
            summary: 'Weekly Product Review',
            start: { dateTime: '2026-11-10T17:00:00Z' },
            end: { dateTime: '2026-11-10T18:00:00Z' },
            conferenceData: { conferenceId: 'abc-defg-hij' },
            organizer: { displayName: 'Alex Rivera', email: 'alex@example.com' },
            attendees: [
              { displayName: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
              { displayName: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted' },
            ],
            description: 'Notes: https://notes.example.com/weekly',
            htmlLink: 'https://www.google.com/calendar/event?eid=weekly10',
          },
        ],
      }),
      'utf8',
    );

    const matchStdout = makeCaptureStream();
    const matchStderr = makeCaptureStream();
    const matchExit = await runMeetingCalendarCli(
      ['match', '--in', transcriptPath, '--events-file', eventsPath, '--out', outPath],
      { stdout: matchStdout.stream, stderr: matchStderr.stream, env: { ...process.env, HOME: tmpDir } },
    );
    assert.equal(matchExit, 0);
    assert.equal(matchStdout.read(), '');
    assert.match(matchStderr.read(), /Wrote calendar\.v1/);

    const written = CalendarV1Schema.parse(JSON.parse(await fsp.readFile(outPath, 'utf8')));
    assert.equal(written.matched, true);
    assert.equal(written.title, 'Weekly Product Review');
    assert.equal(written.recurringEventId, 'evt_rec_1');
    assert.equal(written.attendees.length, 2);
    assert.equal(written.links.includes('https://notes.example.com/weekly'), true);

    // Pipe stdin (`--in -`) + --code / --start-time ISO via --gws-command mock script
    const mockGwsPath = path.join(tmpDir, 'mock-gws.mjs');
    await fsp.writeFile(
      mockGwsPath,
      [
        '#!/usr/bin/env node',
        'const args = process.argv.slice(2);',
        'if (args[1] === "calendarList") {',
        '  console.log(JSON.stringify({ items: [{ id: "alex@example.com", primary: true, accessRole: "owner" }] }));',
        '} else {',
        '  console.log(JSON.stringify({ items: [{ id: "ev-mock", summary: "Design Critique", start: { dateTime: "2026-11-15T19:00:00Z" }, end: { dateTime: "2026-11-15T20:00:00Z" }, hangoutLink: "https://meet.google.com/stu-vwxy-zab", attendees: [{ displayName: "Jordan Patel", email: "jordan@example.com", responseStatus: "accepted", self: false }] }] }));',
        '}',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );

    const pipeStdout = makeCaptureStream();
    const pipeStderr = makeCaptureStream();
    const pipeExit = await runMeetingCalendarCli(
      [
        'match',
        '--in',
        '-',
        '--code',
        'stu-vwxy-zab',
        '--start-time',
        '2026-11-15T19:05:00Z',
        '--gws-command',
        mockGwsPath,
      ],
      {
        stdin: Readable.from([JSON.stringify({ utterances: [{ speaker: 'Jordan Patel', text: 'Hi' }] })]),
        stdout: pipeStdout.stream,
        stderr: pipeStderr.stream,
        env: { ...process.env, HOME: tmpDir },
      },
    );
    assert.equal(pipeExit, 0);
    const pipedResult = CalendarV1Schema.parse(JSON.parse(pipeStdout.read()));
    assert.equal(pipedResult.matched, true);
    assert.equal(pipedResult.title, 'Design Critique');
    assert.equal(pipedResult.attendees[0].name, 'Jordan Patel');

    // Also test matchMeetingCalendar helper directly
    const directRes = await matchMeetingCalendar({
      meetingCode: 'stu-vwxy-zab',
      startTime: Date.parse('2026-11-15T19:05:00Z'),
      gwsCommand: mockGwsPath,
    });
    assert.equal(directRes.title, 'Design Critique');
  });
});

test('meeting-calendar backfill updates meet-sink strictly over HTTP PUT and fails cleanly when unreachable', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });

    const authToken = 'test-backfill-token';
    const engine = new SinkEngine({
      config: {
        vaultDir,
        meetingsSubdir: 'Meetings',
        artifactsSubdir: 'Meetings/_artifacts',
        authToken,
      },
      homeDir: tmpDir,
    });

    const server = createSinkServer({ engine, port: 0 });
    const { port, url: sinkUrl } = await server.start();

    try {
      const startMs = Date.parse('2026-11-15T19:02:00Z');
      const sessionId = `abc-defg-hij_${startMs}`;
      await engine.upsertSession(sessionId, {
        meetingCode: 'abc-defg-hij',
        title: 'Ready to join?',
        startTime: startMs,
        lastUpdated: startMs + 60000,
        lifecycle: 'left_call',
        utterances: [{ speaker: 'Alex Rivera', timestamp: '19:02:00', text: 'Let us begin.' }],
      });

      const eventsFile = path.join(tmpDir, 'events.json');
      await fsp.writeFile(
        eventsFile,
        JSON.stringify([
          {
            id: 'evt_http_1',
            summary: 'Platform Sync',
            start: { dateTime: '2026-11-15T19:00:00Z' },
            end: { dateTime: '2026-11-15T20:00:00Z' },
            conferenceData: { conferenceId: 'abc-defg-hij' },
          },
        ]),
        'utf8',
      );

      // 1. Dry-run does not mutate meet-sink state
      const dryOut = await backfillSinkCalendarTitles({
        sinkUrl,
        authToken,
        dryRun: true,
        eventsFile,
      });
      assert.equal(dryOut.ok, true);
      assert.equal(dryOut.dryRun, true);
      assert.equal(dryOut.updated.length, 1);
      assert.equal(dryOut.updated[0].newTitle, 'Platform Sync');
      const beforeSession = await engine.getSession(sessionId);
      assert.equal(beforeSession.title, 'abc-defg-hij');

      // 2. Real CLI execution via subprocess using sink config for authToken
      const sinkConfigPath = path.join(tmpDir, 'sink-config.json');
      await fsp.writeFile(
        sinkConfigPath,
        JSON.stringify({ port, vaultDir, authToken }),
        'utf8',
      );

      const { stdout: cliStdout } = await execFileAsync(
        process.execPath,
        [BIN_PATH, 'backfill', '--events-file', eventsFile, '--json'],
        {
          env: {
            ...process.env,
            HOME: tmpDir,
            MEET_SINK_CONFIG: sinkConfigPath,
          },
        },
      );
      const report = JSON.parse(cliStdout);
      assert.equal(report.ok, true);
      assert.equal(report.mode, 'http');
      assert.equal(report.updated.length, 1);
      assert.equal(report.updated[0].newTitle, 'Platform Sync');

      const afterSession = await engine.getSession(sessionId);
      assert.equal(afterSession.title, 'Platform Sync');
      assert.match(afterSession.noteRelPath, /Platform Sync\.md$/);

      // 3. Failure path: unreachable meet-sink exits non-zero cleanly with zero filesystem writes
      await server.close();
      const closedPort = await getUnusedPort();
      const stateFile = path.join(vaultDir, 'Meetings', '_artifacts', '.state.json');
      const stateBefore = await fsp.readFile(stateFile, 'utf8');

      let failedErr = null;
      try {
        await execFileAsync(
          process.execPath,
          [BIN_PATH, 'backfill', '--sink-url', `http://127.0.0.1:${closedPort}`, '--events-file', eventsFile],
          {
            env: {
              ...process.env,
              HOME: tmpDir,
              MEET_SINK_CONFIG: sinkConfigPath,
            },
          },
        );
      } catch (err) {
        failedErr = err;
      }

      assert.ok(failedErr, 'backfill against unreachable meet-sink must exit non-zero');
      assert.notEqual(failedErr.code, 0);
      assert.match(failedErr.stderr, /meet-sink serve/);
      assert.match(failedErr.stderr, /meet-sink service status/);

      const stateAfter = await fsp.readFile(stateFile, 'utf8');
      assert.equal(stateAfter, stateBefore, '.state.json must have zero writes when daemon is offline');
    } finally {
      await server.close().catch(() => {});
    }
  });
});

test('calendar matching handles exclusive all-day end.date, custom Meet slugs, default calendarId "", and skips prejoin backfill', async () => {
  const { normalizeMeetCodeFromString, parseEventTimeRange } = await import('../src/calendar/match.mjs');
  const { DEFAULT_ENRICH_CONFIG } = await import('../src/config.mjs');

  assert.equal(DEFAULT_ENRICH_CONFIG.calendar.calendarId, '');

  const range = parseEventTimeRange({
    start: { date: '2026-11-10' },
    end: { date: '2026-11-11' },
  });
  assert.equal(range.isAllDay, true);
  assert.equal(range.startMs, new Date(2026, 10, 10, 0, 0, 0, 0).getTime());
  assert.equal(range.endMs, new Date(2026, 10, 11, 0, 0, 0, 0).getTime() - 1);

  assert.equal(normalizeMeetCodeFromString('https://meet.google.com/team-standup?authuser=0'), 'team-standup');
  assert.equal(normalizeMeetCodeFromString('https://meet.google.com/lookup/custom-room'), 'custom-room');
  assert.equal(normalizeMeetCodeFromString('team-standup'), 'team-standup');

  const customMatch = matchSessionToGcalEvent(
    { meetingCode: 'team-standup', startTime: Date.parse('2026-11-10T17:05:00Z') },
    [
      {
        id: 'evt-custom',
        summary: 'Team Standup',
        start: { dateTime: '2026-11-10T17:00:00Z' },
        end: { dateTime: '2026-11-10T17:30:00Z' },
        hangoutLink: 'https://meet.google.com/team-standup',
      },
    ],
  );
  assert.equal(customMatch.matched, true);
  assert.equal(customMatch.title, 'Team Standup');

  await withTempDir(async (tmpDir) => {
    const vaultDir = path.join(tmpDir, 'vault');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    const engine = new SinkEngine({ config: { vaultDir }, homeDir: tmpDir });
    const server = createSinkServer({ engine, port: 0, tickIntervalMs: 0 });
    const { url: sinkUrl } = await server.start();
    try {
      const startMs = Date.parse('2026-11-15T19:02:00Z');
      const prejoinId = `abc-defg-hij_${startMs}`;
      await engine.upsertSession(prejoinId, {
        meetingCode: 'abc-defg-hij',
        title: 'Ready to join?',
        startTime: startMs,
        lifecycle: 'prejoin',
      });
      const res = await backfillSinkCalendarTitles({
        sinkUrl,
        events: [
          {
            id: 'evt-1',
            summary: 'Platform Sync',
            start: { dateTime: '2026-11-15T19:00:00Z' },
            end: { dateTime: '2026-11-15T20:00:00Z' },
            conferenceData: { conferenceId: 'abc-defg-hij' },
          },
        ],
      });
      assert.equal(res.untitledSessions, 0);
      assert.equal(res.updated.length, 0);
      const prejoinSess = await engine.getSession(prejoinId);
      assert.equal(prejoinSess.status, 'prejoin');
    } finally {
      await server.close().catch(() => {});
    }
  });
});

test('extractRelatedCalendarTerms extracts attendee/recurring +/-14d sibling terms and exportGoogleDocText degrades non-fatally', async () => {
  const anchorStart = Date.parse('2026-11-15T18:00:00Z');
  const currentCal = CalendarV1Schema.parse({
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'time-window',
    eventId: 'evt-current',
    recurringEventId: 'rec-series-1',
    title: 'Weekly Sync',
    startTime: anchorStart,
    endTime: anchorStart + 3600000,
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [
      { name: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
      { name: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted', self: false },
    ],
    description: null,
    htmlLink: null,
    location: null,
    attachments: [],
    links: [],
  });

  const events = [
    {
      id: 'evt-current',
      summary: 'Weekly Sync',
      start: { dateTime: '2026-11-15T18:00:00Z' },
      end: { dateTime: '2026-11-15T19:00:00Z' },
      attendees: [{ displayName: 'Sam Lee', email: 'sam@example.com' }],
    },
    {
      id: 'evt-sibling-att',
      summary: 'AtlasDB Migration Prep',
      start: { dateTime: '2026-11-10T18:00:00Z' },
      end: { dateTime: '2026-11-10T19:00:00Z' },
      attendees: [
        { displayName: 'Sam Lee', email: 'sam@example.com' },
        { displayName: 'Jordan Chen', email: 'jordan@example.com' },
      ],
      description: 'Coordinate PROJ-412 rollout.',
    },
    {
      id: 'evt-sibling-rec',
      recurringEventId: 'rec-series-1',
      summary: 'Prior GRPC Review',
      start: { dateTime: '2026-11-08T18:00:00Z' },
      end: { dateTime: '2026-11-08T19:00:00Z' },
    },
    {
      id: 'evt-outside-window',
      summary: 'Old Quarterly Offsite',
      start: { dateTime: '2026-10-01T18:00:00Z' },
      end: { dateTime: '2026-10-01T19:00:00Z' },
      attendees: [{ displayName: 'Sam Lee', email: 'sam@example.com' }],
    },
    {
      id: 'evt-unrelated',
      summary: 'External Vendor Demo',
      start: { dateTime: '2026-11-14T18:00:00Z' },
      end: { dateTime: '2026-11-14T19:00:00Z' },
      attendees: [{ displayName: 'Other Person', email: 'other@example.com' }],
    },
  ];

  const { siblingEvents, relatedCalendarTerms } = extractRelatedCalendarTerms(currentCal, events, {
    windowDays: 14,
  });
  assert.equal(siblingEvents.length, 2);
  const canonicals = new Set(relatedCalendarTerms.map((t) => t.canonical));
  assert.ok(canonicals.has('AtlasDB'));
  assert.ok(canonicals.has('Jordan Chen'));
  assert.ok(canonicals.has('PROJ-412'));
  assert.ok(canonicals.has('GRPC'));
  assert.equal(canonicals.has('Other Person'), false);
  assert.ok(relatedCalendarTerms.every((t) => t.sourceTier === 'session-implicit'));

  const exported = await exportGoogleDocText('doc-atlas-123', {
    maxChars: 30,
    runner: async (args) => {
      assert.deepEqual(args, [
        'drive',
        'files',
        'export',
        '--params',
        JSON.stringify({ fileId: 'doc-atlas-123', mimeType: 'text/plain' }),
      ]);
      return 'AtlasDB SQL schema notes for migration review.';
    },
  });
  assert.equal(exported.fileId, 'doc-atlas-123');
  assert.equal(exported.truncated, true);
  assert.ok(exported.text.length <= 30);

  const offline = await exportGoogleDocText('doc-atlas-123', {
    runner: async () => {
      throw new Error('offline');
    },
  });
  assert.equal(offline, null);
});
