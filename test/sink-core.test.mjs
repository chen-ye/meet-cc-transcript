import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';

import {
  DEFAULT_CONFIG,
  contractHomePath,
  expandHomePath,
  loadConfig,
  resolveVaultPaths,
  saveConfig,
} from '../sink/config.mjs';
import {
  SUMMARY_IN_PROGRESS,
  SUMMARY_NO_HOOK,
  SinkEngine,
  cleanMeetingTitle,
  formatLocalHms,
  sanitizeTitleForFilename,
  sha256Hex,
} from '../sink/core.mjs';

let tempDirs = [];

async function makeTempDir(prefix = 'meet-sink-test-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('sink/config', () => {
  it('expands and contracts home paths cleanly without prefix false positives', () => {
    const home = '/Users/alice';
    assert.equal(expandHomePath('~', home), '/Users/alice');
    assert.equal(expandHomePath('~/Documents/Obsidian', home), '/Users/alice/Documents/Obsidian');
    assert.equal(expandHomePath('$HOME/Documents/Obsidian', home), '/Users/alice/Documents/Obsidian');
    assert.equal(expandHomePath('${HOME}/Vault', home), '/Users/alice/Vault');
    assert.equal(expandHomePath('', home), '');

    assert.equal(contractHomePath('/Users/alice', home), '~');
    assert.equal(contractHomePath('/Users/alice/Documents/Obsidian', home), '~/Documents/Obsidian');
    assert.equal(contractHomePath('/Users/alice2/Vault', home), '/Users/alice2/Vault');
    assert.equal(contractHomePath('/var/tmp/vault', home), '/var/tmp/vault');
  });

  it('resolves vault paths and locates .obsidian in ancestor directory', async () => {
    const root = await makeTempDir();
    const obsidianVault = path.join(root, 'MyVault');
    const subVault = path.join(obsidianVault, 'Work', 'Calls');
    await fsp.mkdir(path.join(obsidianVault, '.obsidian'), { recursive: true });
    await fsp.mkdir(subVault, { recursive: true });

    const resolved = resolveVaultPaths(subVault, { homeDir: root });
    assert.equal(resolved.vaultDirAbs, fs.realpathSync(subVault));
    assert.equal(resolved.obsidianRootAbs, fs.realpathSync(obsidianVault));
    assert.equal(resolved.meetingsDirAbs, path.join(fs.realpathSync(subVault), 'Meetings'));
    assert.equal(
      resolved.artifactsDirAbs,
      path.join(fs.realpathSync(subVault), 'Meetings', '_artifacts'),
    );
    assert.equal(resolved.vaultDirDisplay, '~/MyVault/Work/Calls');
  });

  it('falls back to vaultDirAbs when .obsidian is absent and handles non-existent vaultDir', async () => {
    const root = await makeTempDir();
    const futureVault = path.join(root, 'FutureVault');
    const resolved = resolveVaultPaths(futureVault, { homeDir: root });
    assert.equal(resolved.vaultDirAbs, path.join(fs.realpathSync(root), 'FutureVault'));
    assert.equal(resolved.obsidianRootAbs, resolved.vaultDirAbs);
  });

  it('saves and loads config with ~/ contraction and MEET_SINK_CONFIG override', async () => {
    const home = await makeTempDir();
    const cfgFile = path.join(home, 'custom', 'config.json');
    const vaultPath = path.join(home, 'Documents', 'Obsidian');

    const emptyLoad = await loadConfig({
      env: { MEET_SINK_CONFIG: cfgFile },
      homeDir: home,
    });
    assert.equal(emptyLoad.exists, false);
    assert.deepEqual(emptyLoad.config, DEFAULT_CONFIG);

    const saved = await saveConfig(
      {
        vaultDir: vaultPath,
        port: 27999,
        graceSeconds: 30,
        onSessionEndCommand: 'echo done',
      },
      { env: { MEET_SINK_CONFIG: cfgFile }, homeDir: home },
    );

    assert.equal(saved.config.vaultDir, '~/Documents/Obsidian');
    assert.equal(saved.configPathDisplay, '~/custom/config.json');

    const rawDisk = JSON.parse(await fsp.readFile(cfgFile, 'utf8'));
    assert.equal(rawDisk.vaultDir, '~/Documents/Obsidian');
    assert.equal(rawDisk.port, 27999);
    assert.equal(rawDisk.graceSeconds, 30);

    const reloaded = await loadConfig({
      env: { MEET_SINK_CONFIG: cfgFile },
      homeDir: home,
    });
    assert.equal(reloaded.exists, true);
    assert.equal(reloaded.config.vaultDir, '~/Documents/Obsidian');
    assert.equal(reloaded.config.onSessionEndCommand, 'echo done');
  });
});

describe('sink/core title cleaning and filename sanitization', () => {
  it('cleans Meet prefixes/suffixes and strips Obsidian-illegal link chars', () => {
    assert.equal(cleanMeetingTitle('Meet - Design Sync', 'abc-defg-hij'), 'Design Sync');
    assert.equal(cleanMeetingTitle('Google Meet - Design Sync', 'abc-defg-hij'), 'Design Sync');
    assert.equal(cleanMeetingTitle('Design Sync - Google Meet', 'abc-defg-hij'), 'Design Sync');
    assert.equal(cleanMeetingTitle('Google Meet', 'abc-defg-hij'), '');
    assert.equal(cleanMeetingTitle('Meet - abc-defg-hij', 'abc-defg-hij'), '');
    assert.equal(cleanMeetingTitle('Google Meet Integration', 'abc-defg-hij'), 'Google Meet Integration');

    assert.equal(
      sanitizeTitleForFilename('Google Meet - Q4 / Plan: [Draft] #1 *Important*?', 'abc-defg-hij'),
      'Q4 Plan Draft 1 Important',
    );
    assert.equal(sanitizeTitleForFilename('Google Meet', 'abc-defg-hij'), 'abc-defg-hij');
    assert.equal(sanitizeTitleForFilename('???', 'abc-defg-hij'), 'abc-defg-hij');
  });
});

describe('sink/core SinkEngine 3-file contract and lifecycle', () => {
  let vaultDir;
  let homeDir;
  let fakeNow;
  let openedUris;
  let hookCalls;

  beforeEach(async () => {
    homeDir = await makeTempDir();
    vaultDir = path.join(homeDir, 'Obsidian');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    fakeNow = 1762984812000; // 2025-11-12T22:00:12Z
    openedUris = [];
    hookCalls = [];
  });

  function makeEngine(overrides = {}) {
    return new SinkEngine({
      config: {
        vaultDir,
        graceSeconds: 60,
        heartbeatTimeoutSeconds: 180,
        onSessionEndCommand: '',
        runHookOnBackfill: false,
        ...overrides.config,
      },
      homeDir,
      now: overrides.now || (() => fakeNow),
      openExternal:
        overrides.openExternal ||
        (async (uri) => {
          openedUris.push(uri);
        }),
      spawnHook:
        overrides.spawnHook ||
        (async (job) => {
          hookCalls.push(job);
          return { code: 0, signal: null, stdout: '', stderr: '' };
        }),
    });
  }

  it('creates 3-file vault contract with hyphenated artifacts and parent-obsidian relative links', async () => {
    const subVault = path.join(vaultDir, 'Work');
    await fsp.mkdir(subVault, { recursive: true });

    const engine = makeEngine({ config: { vaultDir: subVault } });
    const sessionId = 'abc-defg-hij_1762984812000';

    const summary = await engine.upsertSession(sessionId, {
      meetingCode: 'abc-defg-hij',
      title: 'Google Meet - Design Sync',
      startTime: fakeNow,
      lastUpdated: fakeNow + 5000,
      lifecycle: 'live',
      utterances: [
        {
          id: 'u1',
          speaker: 'Alice Smith',
          startMs: fakeNow + 1000,
          endMs: fakeNow + 3000,
          timestamp: '14:00:13',
          text: 'Hello everyone.',
        },
        {
          id: 'u2',
          speaker: 'Bob Jones',
          startMs: fakeNow + 4000,
          endMs: fakeNow + 6000,
          timestamp: '14:00:16',
          text: 'Let us review the sink contract.',
        },
      ],
    });

    assert.equal(summary.status, 'live');
    assert.equal(summary.title, 'Design Sync');
    assert.equal(summary.titleHydrated, false);
    assert.equal(summary.noteOpened, false);
    assert.ok(summary.noteRelPath.startsWith('Work/Meetings/'));
    assert.ok(summary.noteRelPath.endsWith(' Design Sync.md'));
    assert.equal(
      summary.transcriptRelPath,
      `Work/Meetings/_artifacts/${sessionId}-transcript.md`,
    );
    assert.equal(summary.summaryRelPath, `Work/Meetings/_artifacts/${sessionId}-summary.md`);

    const noteContent = await fsp.readFile(path.join(vaultDir, summary.noteRelPath), 'utf8');
    assert.match(noteContent, /^---\ntype: meeting\ntitle: "Design Sync"/);
    assert.ok(
      noteContent.includes(
        `transcript: "[[Work/Meetings/_artifacts/${sessionId}-transcript]]"`,
      ),
    );
    assert.ok(
      noteContent.includes(`summary: "[[Work/Meetings/_artifacts/${sessionId}-summary]]"`),
    );
    assert.ok(noteContent.includes('\n## Notes\n- \n'));
    assert.ok(
      noteContent.includes(`\n## Summary\n![[Work/Meetings/_artifacts/${sessionId}-summary]]\n`),
    );
    assert.ok(
      noteContent.includes(
        `\n> [!abstract]- Raw Transcript\n> ![[Work/Meetings/_artifacts/${sessionId}-transcript]]\n`,
      ),
    );

    const summaryContent = await fsp.readFile(path.join(vaultDir, summary.summaryRelPath), 'utf8');
    assert.equal(summaryContent, SUMMARY_IN_PROGRESS);

    const transcriptMd = await fsp.readFile(
      path.join(vaultDir, summary.transcriptRelPath),
      'utf8',
    );
    assert.ok(transcriptMd.includes(`session_id: ${sessionId}`));
    assert.ok(transcriptMd.includes('utterance_count: 2'));
    assert.ok(transcriptMd.includes('  - "Alice Smith"'));
    assert.ok(transcriptMd.includes('  - "Bob Jones"'));
    assert.ok(transcriptMd.includes('**[14:00:13] Alice Smith:** Hello everyone.'));
    assert.ok(
      transcriptMd.includes('**[14:00:16] Bob Jones:** Let us review the sink contract.'),
    );

    const transcriptJson = JSON.parse(
      await fsp.readFile(
        path.join(subVault, 'Meetings', '_artifacts', `${sessionId}-transcript.json`),
        'utf8',
      ),
    );
    assert.equal(transcriptJson.sessionId, sessionId);
    assert.equal(transcriptJson.title, 'Design Sync');
    assert.equal(transcriptJson.utterances.length, 2);
  });

  it('handles wx filename collisions across distinct sessions cleanly', async () => {
    const engine = makeEngine();

    const s1 = await engine.upsertSession('code-aaa_1762984812000', {
      meetingCode: 'code-aaa',
      title: 'Weekly Sync',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    const s2 = await engine.upsertSession('code-bbb_1762984812001', {
      meetingCode: 'code-bbb',
      title: 'Weekly Sync',
      startTime: fakeNow + 1000,
      lifecycle: 'live',
    });
    const s3 = await engine.upsertSession('code-bbb_1762984812002', {
      meetingCode: 'code-bbb',
      title: 'Weekly Sync',
      startTime: fakeNow + 2000,
      lifecycle: 'live',
    });

    assert.ok(s1.noteRelPath.endsWith(' Weekly Sync.md'));
    assert.ok(s2.noteRelPath.endsWith(' Weekly Sync (code-bbb).md'));
    assert.ok(s3.noteRelPath.endsWith(' Weekly Sync-2.md'));
    assert.equal(fs.existsSync(path.join(vaultDir, s1.noteRelPath)), true);
    assert.equal(fs.existsSync(path.join(vaultDir, s2.noteRelPath)), true);
    assert.equal(fs.existsSync(path.join(vaultDir, s3.noteRelPath)), true);
  });

  it('hydrates generic fallback title to real title once, and never renames after edit or open', async () => {
    const engine = makeEngine();

    // Case 1: unedited, unopened -> upgrades once
    const s1Id = 'abc-1111-222_1762984812000';
    const initial1 = await engine.upsertSession(s1Id, {
      meetingCode: 'abc-1111-222',
      title: 'Google Meet',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.ok(initial1.noteRelPath.endsWith(' abc-1111-222.md'));
    const oldAbs1 = path.join(vaultDir, initial1.noteRelPath);

    const hydrated1 = await engine.upsertSession(s1Id, {
      meetingCode: 'abc-1111-222',
      title: 'Meet - Architecture Sync',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.equal(hydrated1.titleHydrated, true);
    assert.equal(hydrated1.title, 'Architecture Sync');
    assert.ok(hydrated1.noteRelPath.endsWith(' Architecture Sync.md'));
    assert.equal(fs.existsSync(oldAbs1), false);
    assert.equal(fs.existsSync(path.join(vaultDir, hydrated1.noteRelPath)), true);

    // Second title change must NOT rename again
    const afterSecond = await engine.upsertSession(s1Id, {
      meetingCode: 'abc-1111-222',
      title: 'Architecture Sync Part 2',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.equal(afterSecond.noteRelPath, hydrated1.noteRelPath);

    // Case 2: human edited 1 byte on disk -> never renames or overwrites
    const s2Id = 'def-3333-444_1762984812000';
    const initial2 = await engine.upsertSession(s2Id, {
      meetingCode: 'def-3333-444',
      title: 'def-3333-444',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    const noteAbs2 = path.join(vaultDir, initial2.noteRelPath);
    const editedBody = `${await fsp.readFile(noteAbs2, 'utf8')}My live meeting notes\n`;
    await fsp.writeFile(noteAbs2, editedBody, 'utf8');

    const afterEditHydrate = await engine.upsertSession(s2Id, {
      meetingCode: 'def-3333-444',
      title: 'Budget Review',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.equal(afterEditHydrate.titleHydrated, false);
    assert.equal(afterEditHydrate.noteRelPath, initial2.noteRelPath);
    assert.equal(afterEditHydrate.title, 'Budget Review');
    assert.equal(await fsp.readFile(noteAbs2, 'utf8'), editedBody);

    // Case 3: noteOpened === true -> never renames
    const s3Id = 'ghi-5555-666_1762984812000';
    const opened = await engine.openSessionNote(s3Id, {
      meetingCode: 'ghi-5555-666',
      title: 'Google Meet',
      startTime: fakeNow,
      lifecycle: 'prejoin',
    });
    assert.equal(opened.session.noteOpened, true);
    assert.equal(opened.session.status, 'prejoin');
    assert.equal(
      opened.obsidianUri,
      `obsidian://open?path=${encodeURIComponent(path.join(vaultDir, opened.session.noteRelPath))}`,
    );
    assert.equal(openedUris.length, 1);

    const afterOpenHydrate = await engine.upsertSession(s3Id, {
      meetingCode: 'ghi-5555-666',
      title: 'Opened Meeting Title',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.equal(afterOpenHydrate.titleHydrated, false);
    assert.equal(afterOpenHydrate.noteRelPath, opened.session.noteRelPath);
  });

  it('enforces prejoin non-expiry, page_unload stability, grace timer, heartbeat timeout, and backfill rules', async () => {
    const engine = makeEngine({
      config: {
        graceSeconds: 60,
        heartbeatTimeoutSeconds: 180,
        onSessionEndCommand: 'echo hook',
        runHookOnBackfill: false,
      },
    });

    // prejoin never expires
    await engine.upsertSession('pre_1762984812000', {
      meetingCode: 'pre',
      title: 'Lobby Call',
      startTime: fakeNow,
      lifecycle: 'prejoin',
    });

    // live + page_unload stays live without entering grace
    await engine.upsertSession('reload_1762984812000', {
      meetingCode: 'reload',
      title: 'Reloading Call',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'Still here', timestamp: '14:00:20' }],
    });
    const afterUnload = await engine.upsertSession('reload_1762984812000', {
      lifecycle: 'page_unload',
      utterances: [
        { speaker: 'Alice', text: 'Still here', timestamp: '14:00:20' },
        { speaker: 'Bob', text: 'Flushed before reload', timestamp: '14:00:25' },
      ],
    });
    assert.equal(afterUnload.status, 'live');

    // left_call enters grace
    const inGrace = await engine.upsertSession('grace_1762984812000', {
      meetingCode: 'grace',
      title: 'Grace Call',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'Bye', timestamp: '14:00:30' }],
    });
    assert.equal(inGrace.status, 'live');

    await engine.upsertSession('grace_1762984812000', { lifecycle: 'left_call' });
    let detailGrace = await engine.getSession('grace_1762984812000');
    assert.equal(detailGrace.status, 'grace');

    // Advance 59s -> still grace
    fakeNow += 59_000;
    let finalized = await engine.tick();
    assert.deepEqual(finalized, []);
    detailGrace = await engine.getSession('grace_1762984812000');
    assert.equal(detailGrace.status, 'grace');

    // Advance +1s (total 60s) -> grace_1762984812000 finalized, reload still live, prejoin still prejoin
    fakeNow += 1_000;
    finalized = await engine.tick();
    assert.deepEqual(finalized, ['grace_1762984812000']);
    await engine.waitForHooks();
    assert.equal(hookCalls.length, 1);
    assert.equal(hookCalls[0].sessionId, 'grace_1762984812000');

    // Advance +120s (total 180s since reload's lastSeenAt) -> reload expires via heartbeat timeout
    fakeNow += 120_000;
    finalized = await engine.tick();
    assert.deepEqual(finalized, ['reload_1762984812000']);
    await engine.waitForHooks();
    assert.equal(hookCalls.length, 2);

    // prejoin is STILL prejoin!
    const preDetail = await engine.getSession('pre_1762984812000');
    assert.equal(preDetail.status, 'prejoin');

    // backfill does not run hook when runHookOnBackfill is false
    const backfilled = await engine.upsertSession('hist_1762980000000', {
      meetingCode: 'hist',
      title: 'Past Call',
      startTime: 1762980000000,
      lifecycle: 'backfill',
      utterances: [{ speaker: 'Alice', text: 'Yesterday', timestamp: '12:00:00' }],
    });
    assert.equal(backfilled.status, 'ended');
    await engine.waitForHooks();
    assert.equal(hookCalls.length, 2);

    // backfill DOES run hook when runHookOnBackfill is true
    const engineWithBackfillHook = makeEngine({
      config: {
        onSessionEndCommand: 'echo backfill-hook',
        runHookOnBackfill: true,
      },
    });
    await engineWithBackfillHook.upsertSession('hist2_1762980000000', {
      meetingCode: 'hist2',
      title: 'Past Call 2',
      startTime: 1762980000000,
      lifecycle: 'backfill',
      utterances: [{ speaker: 'Alice', text: 'Archive', timestamp: '12:00:00' }],
    });
    await engineWithBackfillHook.waitForHooks();
    assert.equal(hookCalls.length, 3);
    assert.equal(hookCalls[2].sessionId, 'hist2_1762980000000');
  });

  it('applies empty-call guard, updates summary placeholder when unconfigured, and preserves real summary', async () => {
    // 1. Unconfigured hook updates summary placeholder on ended
    const noHookEngine = makeEngine({ config: { graceSeconds: 0, onSessionEndCommand: '' } });
    const sNoHook = await noHookEngine.upsertSession('nohook_1762984812000', {
      meetingCode: 'nohook',
      title: 'No Hook Call',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    await noHookEngine.upsertSession('nohook_1762984812000', { lifecycle: 'left_call' });
    const sumPath = path.join(vaultDir, sNoHook.summaryRelPath);
    assert.equal(await fsp.readFile(sumPath, 'utf8'), SUMMARY_NO_HOOK);

    // Write real summary, rejoin and end -> real summary must be preserved!
    const realSummary = '## Executive Summary\n- Shipped v1.7.0\n';
    await fsp.writeFile(sumPath, realSummary, 'utf8');
    await noHookEngine.upsertSession('nohook_1762984812000', { lifecycle: 'live' });
    await noHookEngine.upsertSession('nohook_1762984812000', { lifecycle: 'left_call' });
    assert.equal(await fsp.readFile(sumPath, 'utf8'), realSummary);

    // 2. Empty-call guard with configured hook
    const hookEngine = makeEngine({
      config: { graceSeconds: 0, onSessionEndCommand: 'run-stage3' },
    });
    const emptySess = await hookEngine.upsertSession('empty_1762984812000', {
      meetingCode: 'empty',
      title: 'Empty Call',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    await hookEngine.upsertSession('empty_1762984812000', { lifecycle: 'left_call' });
    await hookEngine.waitForHooks();
    assert.equal(hookCalls.length, 0);

    // Rejoin with 0 utterances, edit human note on disk -> hook MUST fire!
    await hookEngine.upsertSession('empty_1762984812000', { lifecycle: 'live' });
    const emptyNoteAbs = path.join(vaultDir, emptySess.noteRelPath);
    await fsp.appendFile(emptyNoteAbs, '- Manual user bullet\n', 'utf8');
    await hookEngine.upsertSession('empty_1762984812000', { lifecycle: 'left_call' });
    await hookEngine.waitForHooks();

    assert.equal(hookCalls.length, 1);
    const env = hookCalls[0].env;
    assert.equal(env.MEET_SESSION_ID, 'empty_1762984812000');
    assert.equal(env.MEET_CODE, 'empty');
    assert.equal(env.MEET_TITLE, 'Empty Call');
    assert.equal(env.MEET_VAULT_DIR, fs.realpathSync(vaultDir));
    assert.equal(env.MEET_OBSIDIAN_ROOT, fs.realpathSync(vaultDir));
    assert.equal(env.MEET_NOTE_PATH, emptyNoteAbs);
    assert.equal(env.MEET_TRANSCRIPT_PATH, path.join(vaultDir, emptySess.transcriptRelPath));
    assert.equal(
      env.MEET_TRANSCRIPT_JSON_PATH,
      path.join(vaultDir, 'Meetings', '_artifacts', 'empty_1762984812000-transcript.json'),
    );
    assert.equal(env.MEET_SUMMARY_PATH, path.join(vaultDir, emptySess.summaryRelPath));
  });

  it('serializes hooks per sessionId on rejoin without interrupting in-flight hook', async () => {
    let activeConcurrency = 0;
    let maxConcurrency = 0;
    const runResolvers = [];

    const engine = makeEngine({
      config: { graceSeconds: 0, onSessionEndCommand: 'slow-hook' },
      spawnHook: async (job) => {
        activeConcurrency += 1;
        maxConcurrency = Math.max(maxConcurrency, activeConcurrency);
        hookCalls.push(job);
        await new Promise((resolve) => {
          runResolvers.push(resolve);
        });
        activeConcurrency -= 1;
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    });

    const sid = 'serial_1762984812000';
    await engine.upsertSession(sid, {
      meetingCode: 'serial',
      title: 'Serialized Hook Call',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'Part 1', timestamp: '14:00:15' }],
    });
    await engine.upsertSession(sid, { lifecycle: 'left_call' });

    // Wait a microtask for Hook #1 to enter spawnHook
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hookCalls.length, 1);
    assert.equal(activeConcurrency, 1);

    // Rejoin and end again while Hook #1 is STILL in flight
    await engine.upsertSession(sid, {
      lifecycle: 'live',
      utterances: [
        { speaker: 'Alice', text: 'Part 1', timestamp: '14:00:15' },
        { speaker: 'Alice', text: 'Part 2', timestamp: '14:00:40' },
      ],
    });
    await engine.upsertSession(sid, { lifecycle: 'left_call' });

    await new Promise((r) => setTimeout(r, 10));
    // Must still only have 1 hook running concurrently
    assert.equal(hookCalls.length, 1);
    assert.equal(maxConcurrency, 1);

    const detail = await engine.getSession(sid);
    assert.equal(detail.hookRunning, true);
    assert.equal(detail.pendingRerun, true);

    // Finish Hook #1 -> Hook #2 should start automatically
    runResolvers[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hookCalls.length, 2);
    assert.equal(maxConcurrency, 1);

    // Finish Hook #2
    runResolvers[1]();
    await engine.waitForHooks();
    assert.equal(activeConcurrency, 0);
  });

  it('persists state cleanly across SinkEngine restarts', async () => {
    const engine1 = makeEngine();
    const sid = 'persist_1762984812000';
    const opened = await engine1.openSessionNote(sid, {
      meetingCode: 'persist',
      title: 'Google Meet',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'Persisted line', timestamp: '14:00:12' }],
    });
    const originalSha = sha256Hex(await fsp.readFile(path.join(vaultDir, opened.session.noteRelPath), 'utf8'));

    // New engine instance reading from disk
    const engine2 = makeEngine();
    const sessions = await engine2.listSessions();
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].sessionId, sid);
    assert.equal(sessions[0].noteOpened, true);
    assert.equal(sessions[0].utteranceCount, 1);

    // Should still respect noteOpened === true across restarts
    const afterRestart = await engine2.upsertSession(sid, {
      meetingCode: 'persist',
      title: 'Should Not Rename',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.equal(afterRestart.noteRelPath, opened.session.noteRelPath);
    assert.equal(afterRestart.titleHydrated, false);
    assert.equal(
      sha256Hex(await fsp.readFile(path.join(vaultDir, afterRestart.noteRelPath), 'utf8')),
      originalSha,
    );
  });

  it('renders ^u### block IDs with collapsed blank lines and includes minutes link in human notes', async () => {
    const subVault = path.join(vaultDir, 'Work');
    await fsp.mkdir(subVault, { recursive: true });
    const engine = makeEngine({ config: { vaultDir: subVault } });
    const sid = 'blk-test_1762984812000';

    const created = await engine.upsertSession(sid, {
      meetingCode: 'blk-test',
      title: 'Google Meet',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [
        {
          speaker: 'Alice Smith',
          timestamp: '14:00:10',
          text: 'First line\n\nSecond paragraph\r\n   \r\nThird paragraph',
        },
        {
          speaker: 'Bob Jones',
          timestamp: '14:00:20',
          text: 'Single line reply.',
        },
      ],
    });

    const initialNote = await fsp.readFile(path.join(vaultDir, created.noteRelPath), 'utf8');
    assert.ok(
      initialNote.includes(`minutes: "[[Work/Meetings/_artifacts/${sid}-minutes]]"`),
    );
    assert.ok(
      initialNote.includes(
        `\n## Summary\n![[Work/Meetings/_artifacts/${sid}-summary]]\n\n> [!note]- Detailed Minutes\n> ![[Work/Meetings/_artifacts/${sid}-minutes]]\n\n> [!abstract]- Raw Transcript\n`,
      ),
    );

    // Hydrate generic title -> re-rendered note must keep minutes link & callout
    const hydrated = await engine.upsertSession(sid, {
      meetingCode: 'blk-test',
      title: 'Block ID Sync',
      startTime: fakeNow,
      lifecycle: 'live',
    });
    assert.equal(hydrated.titleHydrated, true);
    const hydratedNote = await fsp.readFile(path.join(vaultDir, hydrated.noteRelPath), 'utf8');
    assert.ok(
      hydratedNote.includes(`minutes: "[[Work/Meetings/_artifacts/${sid}-minutes]]"`),
    );
    assert.ok(
      hydratedNote.includes(
        `> [!note]- Detailed Minutes\n> ![[Work/Meetings/_artifacts/${sid}-minutes]]`,
      ),
    );

    const transcriptMd = await fsp.readFile(path.join(vaultDir, hydrated.transcriptRelPath), 'utf8');
    assert.ok(
      transcriptMd.includes(
        '**[14:00:10] Alice Smith:** First line Second paragraph Third paragraph ^u001',
      ),
    );
    assert.ok(transcriptMd.includes('**[14:00:20] Bob Jones:** Single line reply. ^u002'));
  });

  it('computes fallback minutes/links paths for legacy state, clears stale rerun flags on init, and loads async .enrich state', async () => {
    const artifactsDir = path.join(vaultDir, 'Meetings', '_artifacts');
    const meetingsDir = path.join(vaultDir, 'Meetings');
    await fsp.mkdir(artifactsDir, { recursive: true });
    await fsp.mkdir(meetingsDir, { recursive: true });

    const sid = 'legacy-111_1762984812000';
    const noteAbs = path.join(meetingsDir, '2025-11-12 1400 Legacy Call.md');
    await fsp.writeFile(noteAbs, '# Legacy Note\n', 'utf8');

    const legacyState = {
      version: 1,
      sessions: {
        [sid]: {
          sessionId: sid,
          meetingCode: 'legacy-111',
          title: 'Legacy Call',
          startTime: fakeNow,
          syncedUpdatedAt: fakeNow + 5000,
          status: 'ended',
          utteranceCount: 1,
          pendingRerun: true,
          pendingManualRerun: true,
          pendingRerunCmd: 'echo stale',
          pendingRerunOptions: { stages: ['summarize'] },
          noteAbsPath: noteAbs,
          noteRelPath: 'Meetings/2025-11-12 1400 Legacy Call.md',
          transcriptMdAbsPath: path.join(artifactsDir, `${sid}-transcript.md`),
          transcriptRelPath: `Meetings/_artifacts/${sid}-transcript.md`,
          transcriptJsonAbsPath: path.join(artifactsDir, `${sid}-transcript.json`),
          summaryAbsPath: path.join(artifactsDir, `${sid}-summary.md`),
          summaryRelPath: `Meetings/_artifacts/${sid}-summary.md`,
        },
      },
    };
    await fsp.writeFile(path.join(artifactsDir, '.state.json'), JSON.stringify(legacyState), 'utf8');

    const enrichDir = path.join(artifactsDir, '.enrich');
    await fsp.mkdir(enrichDir, { recursive: true });
    await fsp.writeFile(
      path.join(enrichDir, `${sid}.json`),
      JSON.stringify({ status: 'running', stage: 'minutes', progress: 0.5 }),
      'utf8',
    );

    const engine = makeEngine();
    const detail = await engine.getSession(sid);
    assert.equal(detail.minutesRelPath, `Meetings/_artifacts/${sid}-minutes.md`);
    assert.equal(detail.minutesAbsPath, path.join(artifactsDir, `${sid}-minutes.md`));
    assert.equal(detail.minutesJsonAbsPath, path.join(artifactsDir, `${sid}-minutes.json`));
    assert.equal(detail.linksJsonAbsPath, path.join(artifactsDir, `${sid}-links.json`));
    assert.equal(detail.pendingRerun, false);
    assert.equal(detail.pendingRerunOptions, null);
    assert.deepEqual(detail.enrichment, { status: 'running', stage: 'minutes', progress: 0.5 });

    const list = await engine.listSessions();
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].enrichment, { status: 'running', stage: 'minutes', progress: 0.5 });

    // Corrupt .enrich JSON is non-fatal
    await fsp.writeFile(path.join(enrichDir, `${sid}.json`), '{broken-json', 'utf8');
    const detailCorrupt = await engine.getSession(sid);
    assert.equal(detailCorrupt.enrichment, null);
  });

  it('backfills ^u### transcript block IDs deterministically from canonical transcript JSON', async () => {
    const engine = makeEngine();
    const sid = 'bf-111_1762984812000';
    const created = await engine.upsertSession(sid, {
      meetingCode: 'bf-111',
      title: 'Backfill Target',
      startTime: fakeNow,
      lifecycle: 'backfill',
      utterances: [
        { speaker: 'Alice', timestamp: '14:00:10', text: 'First line' },
        { speaker: 'Bob', timestamp: '14:00:20', text: 'Second\n\nline' },
      ],
    });

    const noteAbs = path.join(vaultDir, created.noteRelPath);
    const noteBefore = await fsp.readFile(noteAbs, 'utf8');
    const transcriptAbs = path.join(vaultDir, created.transcriptRelPath);

    // Overwrite transcript.md with legacy format lacking ^u###
    await fsp.writeFile(
      transcriptAbs,
      '---\nsession_id: bf-111_1762984812000\n---\n\n**[14:00:10] Alice:** First line\n\n**[14:00:20] Bob:** Second\n\nline\n',
      'utf8',
    );

    const dry = await engine.backfillTranscriptBlockIds({ dryRun: true });
    assert.equal(dry.dryRun, true);
    assert.equal(dry.updated, 1);
    assert.equal(dry.unchanged, 0);
    assert.ok(!(await fsp.readFile(transcriptAbs, 'utf8')).includes('^u001'));

    const applied = await engine.backfillTranscriptBlockIds({ dryRun: false });
    assert.equal(applied.dryRun, false);
    assert.equal(applied.updated, 1);
    const afterMd = await fsp.readFile(transcriptAbs, 'utf8');
    assert.ok(afterMd.includes('**[14:00:10] Alice:** First line ^u001'));
    assert.ok(afterMd.includes('**[14:00:20] Bob:** Second line ^u002'));
    assert.equal(await fsp.readFile(noteAbs, 'utf8'), noteBefore);

    // Second run is idempotent
    const second = await engine.backfillTranscriptBlockIds({ dryRun: false });
    assert.equal(second.updated, 0);
    assert.equal(second.unchanged, 1);
  });

  it('validates enrichOptions, injects MEET_ENRICH_* env, preserves pendingRerunOptions, and widens on rejoin', async () => {
    const runResolvers = [];
    const engine = makeEngine({
      config: { graceSeconds: 0, onSessionEndCommand: 'enrich-hook' },
      spawnHook: async (job) => {
        hookCalls.push(job);
        await new Promise((resolve) => {
          runResolvers.push(resolve);
        });
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    });

    const sid = 'enrich-opt_1762984812000';
    await engine.upsertSession(sid, {
      meetingCode: 'enrich-opt',
      title: 'Enrich Options Call',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'Initial utterance', timestamp: '14:00:10' }],
    });

    // Rejects invalid enrichOptions
    await assert.rejects(
      () => engine.runSessionHook(sid, { dryRun: true, enrichOptions: { stages: ['bad_stage'] } }),
      (err) => err.statusCode === 400,
    );
    await assert.rejects(
      () => engine.runSessionHook(sid, { dryRun: true, enrichOptions: { chatter: 'loud' } }),
      (err) => err.statusCode === 400,
    );
    await assert.rejects(
      () => engine.runSessionHook(sid, { dryRun: true, enrichOptions: { minutesModel: 'bad;cmd' } }),
      (err) => err.statusCode === 400,
    );
    await assert.rejects(
      () => engine.runSessionHook(sid, { dryRun: true, enrichOptions: { extraKey: true } }),
      (err) => err.statusCode === 400,
    );

    // Dry run injects sanitized MEET_ENRICH_* env vars
    const dry = await engine.runSessionHook(sid, {
      dryRun: true,
      enrichOptions: {
        stages: ['link', 'summarize'],
        preset: 'standup',
        instructions: 'Keep bullets concise',
        minutesModel: 'apple:system',
        summarizeModel: 'local:default',
        chatter: 'omit',
        noLink: true,
        allowOverwriteEdited: true,
      },
    });
    assert.equal(dry.env.MEET_ENRICH_STAGES, 'link,summarize');
    assert.equal(dry.env.MEET_ENRICH_PRESET, 'standup');
    assert.equal(dry.env.MEET_ENRICH_INSTRUCTIONS, 'Keep bullets concise');
    assert.equal(dry.env.MEET_ENRICH_MINUTES_MODEL, 'apple:system');
    assert.equal(dry.env.MEET_ENRICH_SUMMARIZE_MODEL, 'local:default');
    assert.equal(dry.env.MEET_ENRICH_CHATTER, 'omit');
    assert.equal(dry.env.MEET_ENRICH_NO_LINK, '1');
    assert.equal(dry.env.MEET_ENRICH_ALLOW_OVERWRITE_EDITED, '1');

    // Start Hook #1 by ending call
    await engine.upsertSession(sid, { lifecycle: 'left_call' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hookCalls.length, 1);

    // Queue manual fast rerun while Hook #1 is active
    const queued = await engine.runSessionHook(sid, {
      enrichOptions: {
        stages: ['summarize'],
        preset: '1on1',
        allowOverwriteEdited: true,
      },
    });
    assert.equal(queued.queued, true);
    let detail = await engine.getSession(sid);
    assert.deepEqual(detail.pendingRerunOptions, {
      stages: ['summarize'],
      preset: '1on1',
      allowOverwriteEdited: true,
    });

    // Rejoin call and end again while Hook #1 is STILL active -> widens stages & clears allowOverwriteEdited
    await engine.upsertSession(sid, {
      lifecycle: 'live',
      utterances: [
        { speaker: 'Alice', text: 'Initial utterance', timestamp: '14:00:10' },
        { speaker: 'Alice', text: 'Rejoin utterance', timestamp: '14:05:10' },
      ],
    });
    await engine.upsertSession(sid, { lifecycle: 'left_call' });

    detail = await engine.getSession(sid);
    assert.deepEqual(detail.pendingRerunOptions, {
      stages: ['calendar', 'glossary', 'minutes', 'link', 'summarize'],
      preset: '1on1',
    });

    // Finish Hook #1 -> Hook #2 runs with widened stages and WITHOUT MEET_ENRICH_ALLOW_OVERWRITE_EDITED
    runResolvers[0]();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hookCalls.length, 2);
    assert.equal(
      hookCalls[1].env.MEET_ENRICH_STAGES,
      'calendar,glossary,minutes,link,summarize',
    );
    assert.equal(hookCalls[1].env.MEET_ENRICH_PRESET, '1on1');
    assert.equal(hookCalls[1].env.MEET_ENRICH_ALLOW_OVERWRITE_EDITED, undefined);

    runResolvers[1]();
    await engine.waitForHooks();
  });

  it('launches chained rerun inside _withLock (no false/false gap) and preserves full stages when manual runSessionHook queues over auto-rejoin', async () => {
    const runResolvers = [];
    const engine = makeEngine({
      config: { graceSeconds: 0, onSessionEndCommand: 'enrich-hook' },
      spawnHook: async (job) => {
        hookCalls.push(job);
        await new Promise((resolve) => {
          runResolvers.push(resolve);
        });
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    });

    const sid = 'auto-then-manual_1762984812000';
    await engine.upsertSession(sid, {
      meetingCode: 'auto-then-manual',
      title: 'Auto Then Manual',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'First pass', timestamp: '14:00:10' }],
    });
    await engine.upsertSession(sid, { lifecycle: 'left_call' });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(hookCalls.length, 1);

    // Auto rejoin + leave sets pendingRerun=true, pendingManualRerun=false
    await engine.upsertSession(sid, {
      lifecycle: 'live',
      utterances: [
        { speaker: 'Alice', text: 'First pass', timestamp: '14:00:10' },
        { speaker: 'Alice', text: 'Second pass', timestamp: '14:02:10' },
      ],
    });
    await engine.upsertSession(sid, { lifecycle: 'left_call' });

    // Manual fast re-summarize queued AFTER auto-rejoin must preserve full VALID_ENRICH_STAGES
    const queued = await engine.runSessionHook(sid, {
      enrichOptions: { stages: ['summarize'], preset: 'standup' },
    });
    assert.equal(queued.queued, true);
    assert.deepEqual(queued.enrichOptions, {
      stages: ['calendar', 'glossary', 'minutes', 'link', 'summarize'],
      preset: 'standup',
    });

    // Finish Hook #1 and verify hookRunning never drops to false with pendingRerun=false while Hook #2 starts
    runResolvers[0]();
    await new Promise((r) => setTimeout(r, 10));
    const midDetail = await engine.getSession(sid);
    assert.equal(midDetail.hookRunning, true);
    assert.equal(hookCalls.length, 2);
    assert.equal(
      hookCalls[1].env.MEET_ENRICH_STAGES,
      'calendar,glossary,minutes,link,summarize',
    );
    assert.equal(hookCalls[1].env.MEET_ENRICH_PRESET, 'standup');

    runResolvers[1]();
    await engine.waitForHooks();
  });

  it('repairs drifted endMs utterance timestamps back to startMs while preserving synthetic timestamps', async () => {
    const engine = makeEngine();
    const sid = 'drift-fix_1762984812000';
    const uStart = fakeNow + 5000;
    const uEnd = uStart + 30_000;

    const summary = await engine.upsertSession(sid, {
      meetingCode: 'drift-fix',
      title: 'Drift Repair Sync',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [
        {
          speaker: 'Alex Rivera',
          startMs: uStart,
          endMs: uEnd,
          timestamp: formatLocalHms(uEnd),
          text: 'Drifted timestamp utterance.',
        },
        {
          speaker: 'Sam Lee',
          startMs: uStart,
          endMs: uEnd,
          timestamp: '14:00:13',
          text: 'Synthetic timestamp preserved.',
        },
      ],
    });

    const transcriptJson = JSON.parse(
      await fsp.readFile(
        path.join(vaultDir, 'Meetings', '_artifacts', `${sid}-transcript.json`),
        'utf8',
      ),
    );
    assert.equal(transcriptJson.utterances[0].timestamp, formatLocalHms(uStart));
    assert.equal(transcriptJson.utterances[1].timestamp, '14:00:13');

    const transcriptMd = await fsp.readFile(path.join(vaultDir, summary.transcriptRelPath), 'utf8');
    assert.ok(transcriptMd.includes(`**[${formatLocalHms(uStart)}] Alex Rivera:** Drifted timestamp utterance.`));
    assert.ok(transcriptMd.includes('**[14:00:13] Sam Lee:** Synthetic timestamp preserved.'));
  });

  it('escapes forged ^u### block anchors, leading carets, and wikilinks inside spoken text and speaker names', async () => {
    const engine = makeEngine();
    const sid = 'escape-anchor_1762984812000';

    const summary = await engine.upsertSession(sid, {
      meetingCode: 'escape-anchor',
      title: 'Anchor Escape Call',
      startTime: fakeNow,
      lifecycle: 'live',
      utterances: [
        {
          speaker: 'Alex ^u999 [[Spoof]]',
          timestamp: '14:00:10',
          text: 'Check ^u002 and ^custom and [[Secret Note]] plus 2^3 math and trailing \\',
        },
        {
          speaker: 'Sam Lee',
          timestamp: '14:00:20',
          text: '^u001 forged at start of utterance',
        },
      ],
    });

    const transcriptMd = await fsp.readFile(path.join(vaultDir, summary.transcriptRelPath), 'utf8');
    assert.ok(
      transcriptMd.includes(
        '**[14:00:10] Alex \\^u999 \\[[Spoof\\]]:** Check \\^u002 and \\^custom and \\[[Secret Note\\]] plus 2^3 math and trailing \\\\ ^u001',
      ),
    );
    assert.ok(
      transcriptMd.includes('**[14:00:20] Sam Lee:** \\^u001 forged at start of utterance ^u002'),
    );

    // JSON keeps raw unescaped utterances for downstream enrichment
    const transcriptJson = JSON.parse(
      await fsp.readFile(
        path.join(vaultDir, 'Meetings', '_artifacts', `${sid}-transcript.json`),
        'utf8',
      ),
    );
    assert.equal(transcriptJson.utterances[1].text, '^u001 forged at start of utterance');
  });
});
