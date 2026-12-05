import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import {
  extractMeetCodesFromEvent,
  isUntitledSession,
  matchSessionToGcalEvent,
  parseNdjsonPages,
} from '../scripts/backfill-gcal-titles.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/backfill-gcal-titles.mjs', import.meta.url));

test('extractMeetCodesFromEvent parses conferenceData, hangoutLink, and description Meet URLs', () => {
  assert.deepEqual(
    extractMeetCodesFromEvent({
      conferenceData: { conferenceId: 'abc-defg-hij' },
      hangoutLink: 'https://meet.google.com/abc-defg-hij',
    }),
    ['abc-defg-hij'],
  );

  assert.deepEqual(
    extractMeetCodesFromEvent({
      description: 'Join video call: https://meet.google.com/xyz-mnop-qrs?hs=122',
    }),
    ['xyz-mnop-qrs'],
  );
});

test('isUntitledSession detects code-only and static Meet UI titles while preserving real titles', () => {
  assert.equal(isUntitledSession({ meetingCode: 'abc-defg-hij', title: 'abc-defg-hij' }), true);
  assert.equal(isUntitledSession({ meetingCode: 'abc-defg-hij', title: 'Ready to join?' }), true);
  assert.equal(isUntitledSession({ meetingCode: 'abc-defg-hij', title: 'Meet - abc-defg-hij' }), true);
  assert.equal(isUntitledSession({ meetingCode: 'abc-defg-hij', title: 'Planning Sync' }), false);
});

test('matchSessionToGcalEvent disambiguates recurring Meet codes by session startTime', () => {
  const events = [
    {
      id: 'ev1',
      summary: 'Weekly Design Sync',
      start: { dateTime: '2026-11-10T17:00:00Z' },
      end: { dateTime: '2026-11-10T18:00:00Z' },
      conferenceData: { conferenceId: 'abc-defg-hij' },
    },
    {
      id: 'ev2',
      summary: 'Ad-hoc Architecture Review',
      start: { dateTime: '2026-11-15T19:00:00Z' },
      end: { dateTime: '2026-11-15T20:00:00Z' },
      conferenceData: { conferenceId: 'abc-defg-hij' },
    },
  ];

  const matchNov15 = matchSessionToGcalEvent(
    {
      meetingCode: 'abc-defg-hij',
      startTime: Date.parse('2026-11-15T19:05:00Z'),
    },
    events,
  );
  assert.equal(matchNov15.matched, true);
  assert.equal(matchNov15.title, 'Ad-hoc Architecture Review');
  assert.equal(matchNov15.matchType, 'time-window');

  const outsideAmbiguous = matchSessionToGcalEvent(
    {
      meetingCode: 'abc-defg-hij',
      startTime: Date.parse('2026-11-28T10:00:00Z'),
    },
    events,
  );
  assert.equal(outsideAmbiguous.matched, false);
  assert.equal(outsideAmbiguous.reason, 'ambiguous-multiple-titles');
});

test('matchSessionToGcalEvent falls back to unique-code-summary when all recurring instances share one title', () => {
  const events = [
    {
      id: 'ev1',
      summary: 'Standup',
      start: { dateTime: '2026-11-01T16:00:00Z' },
      end: { dateTime: '2026-11-01T16:15:00Z' },
      hangoutLink: 'https://meet.google.com/stu-vwxy-zab',
    },
  ];

  const match = matchSessionToGcalEvent(
    {
      meetingCode: 'stu-vwxy-zab',
      startTime: Date.parse('2026-11-20T16:01:00Z'),
    },
    events,
  );
  assert.equal(match.matched, true);
  assert.equal(match.title, 'Standup');
  assert.equal(match.matchType, 'unique-code-summary');
});

test('parseNdjsonPages parses both NDJSON and pretty-printed single-page JSON', () => {
  const ndjson = [
    'Using keyring backend: keyring',
    '{"items":[{"id":"1","summary":"Sync A"}]}',
    '{"items":[{"id":"2","summary":"Sync B"}]}',
  ].join('\n');
  const items = parseNdjsonPages(ndjson);
  assert.equal(items.length, 2);
  assert.equal(items[1].summary, 'Sync B');

  const pretty = `Using keyring backend: keyring\n{\n  "items": [\n    { "id": "3", "summary": "Sync C" }\n  ]\n}\n`;
  assert.deepEqual(parseNdjsonPages(pretty), [{ id: '3', summary: 'Sync C' }]);
});

test('backfill-gcal-titles throws immediately on non-2xx HTTP responses without falling back to SinkEngine', async () => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = await fsp.mkdtemp(path.join(realTmp, 'backfill-http-err-'));
  const vaultDir = path.join(tmpDir, 'vault');
  await fsp.mkdir(path.join(vaultDir, 'Meetings', '_artifacts'), { recursive: true });
  await fsp.writeFile(
    path.join(vaultDir, 'Meetings', '_artifacts', '.state.json'),
    JSON.stringify({ version: 1, sessions: {} }),
    'utf8',
  );
  const sinkConfigPath = path.join(tmpDir, 'sink-config.json');
  await fsp.writeFile(sinkConfigPath, JSON.stringify({ vaultDir }), 'utf8');

  const srv = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Unauthorized' }));
  });

  try {
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const addr = srv.address();
    const sinkUrl = `http://127.0.0.1:${addr.port}`;

    let failedErr = null;
    try {
      await execFileAsync(process.execPath, [SCRIPT_PATH, '--sink-url', sinkUrl, '--dry-run'], {
        env: {
          ...process.env,
          HOME: tmpDir,
          MEET_SINK_CONFIG: sinkConfigPath,
        },
      });
    } catch (err) {
      failedErr = err;
    }

    assert.ok(failedErr, 'Expected non-zero exit on HTTP 401');
    assert.match(failedErr.stderr, /HTTP 401/);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
