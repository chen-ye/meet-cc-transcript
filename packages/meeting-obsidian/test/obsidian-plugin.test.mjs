import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { EditorState } from '@codemirror/state';
import { WidgetType } from '@codemirror/view';
import esbuild from 'esbuild';

import {
  extractMeetingIdentity,
  findSummaryHeadingAnchor,
  findSummaryHeadingAnchorInLines,
} from '../src/anchor.ts';
import {
  buildCreateConfusionPairRequest,
  buildGetMetaRequest,
  buildGetSessionRequest,
  buildHealthRequest,
  buildRunHookRequest,
  createMeetSinkClient,
  normalizeSinkUrl,
  parseLoopbackSinkUrl,
  sanitizeEnrichOptions,
  validateConfusionPairInput,
} from '../src/api-core.ts';
import {
  createMeetingPanelStateField,
  refreshMeetingPanelEffect,
} from '../src/live-preview-field.ts';
import {
  extractWikilinkPath,
  resolveCandidateSummaryRelPath,
  resolveLinksJsonRelPath,
  resolveMinutesRelPath,
  resolveSummaryRelPath,
  unwrapLinkText,
} from '../src/paths.ts';
import {
  ALL_ENRICH_STAGES,
  RELINK_SUMMARIZE_STAGES,
  TEACH_REFRESH_STAGES,
  buildActionEnrichOptions,
  derivePanelViewModel,
  extractAcpActivity,
  extractActiveStage,
  extractModelOptionsFromMeta,
  formatDurationMs,
  formatRelationLabel,
  getConfirmationKey,
  isNeedsConfirmationState,
  shouldPollSession,
} from '../src/state.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(__dirname, '..');

async function loadBundledStoreModule() {
  const result = await esbuild.build({
    entryPoints: [path.join(pkgRoot, 'src/store.ts')],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

describe('anchor & frontmatter identification', () => {
  it('finds ## Summary offset across frontmatter, callouts, and code fences', () => {
    const doc = [
      '---',
      'type: meeting',
      'title: "Weekly Sync"',
      '## Summary',
      'session_id: abc-defg-hij_1762984812000',
      '---',
      '',
      '## Notes',
      '- Check prototype',
      '',
      '> [!note]- Quoted example',
      '> ## Summary',
      '',
      '```markdown',
      '## Summary',
      '```',
      '',
      '~~~',
      '## Summary',
      '~~~',
      '',
      '## Summary',
      '![[Meetings/_artifacts/abc-defg-hij_1762984812000-summary]]',
      '',
    ].join('\n');

    const anchor = findSummaryHeadingAnchor(doc);
    assert.ok(anchor, 'expected to locate real ## Summary heading');
    assert.equal(anchor.lineNumber, 22);
    assert.equal(doc.slice(anchor.from, anchor.to), '## Summary');
  });

  it('handles CRLF line endings and optional closing ATX hashes', () => {
    const doc = [
      '---',
      'type: meeting',
      'session_id: crlf-call_1762984812000',
      '---',
      '',
      '## Notes',
      '- Line 1',
      '',
      '## summary ##',
      '![[Meetings/_artifacts/crlf-call_1762984812000-summary]]',
    ].join('\r\n');

    const anchor = findSummaryHeadingAnchor(doc);
    assert.ok(anchor);
    assert.equal(anchor.lineNumber, 9);
    assert.equal(doc.slice(anchor.from, anchor.to), '## summary ##');
  });

  it('returns null when ## Summary is absent or frontmatter is unclosed', () => {
    assert.equal(findSummaryHeadingAnchor('---\ntype: meeting\n## Summary\n'), null);
    assert.equal(findSummaryHeadingAnchor('# Title\n\n## Notes\n- Hello\n'), null);
  });

  it('strictly requires type === "meeting" and non-empty session_id', () => {
    assert.equal(extractMeetingIdentity(null), null);
    assert.equal(extractMeetingIdentity({ type: 'note', session_id: 'abc_123' }), null);
    assert.equal(extractMeetingIdentity({ type: 'meeting', session_id: '   ' }), null);
    assert.equal(extractMeetingIdentity({ type: 'meeting' }), null);

    const identity = extractMeetingIdentity({
      type: 'meeting',
      title: 'Design Review',
      session_id: 'abc-defg-hij_1762984812000',
      summary: '[[Work/Meetings/_artifacts/abc-defg-hij_1762984812000-summary]]',
      minutes: '[[Work/Meetings/_artifacts/abc-defg-hij_1762984812000-minutes]]',
    });
    assert.deepEqual(identity, {
      sessionId: 'abc-defg-hij_1762984812000',
      title: 'Design Review',
      summaryTarget: '[[Work/Meetings/_artifacts/abc-defg-hij_1762984812000-summary]]',
      minutesTarget: '[[Work/Meetings/_artifacts/abc-defg-hij_1762984812000-minutes]]',
      transcriptTarget: null,
    });
  });
});

function collectDecorations(decoSet) {
  const items = [];
  const iter = decoSet.iter();
  while (iter.value) {
    items.push({ from: iter.from, to: iter.to, spec: iter.value.spec });
    iter.next();
  }
  return items;
}

describe('CodeMirror 6 StateField block widget', () => {
  class StubPanelWidget extends WidgetType {
    constructor(sessionId) {
      super();
      this.sessionId = sessionId;
    }

    eq(other) {
      return other instanceof StubPanelWidget && other.sessionId === this.sessionId;
    }

    toDOM() {
      return {};
    }
  }

  it('places a block: true, side: -1 widget at ## Summary and tracks edits above it', () => {
    let enabled = true;
    const field = createMeetingPanelStateField({
      findAnchorInLines: findSummaryHeadingAnchorInLines,
      resolveContext: () => ({
        enabled,
        filePath: 'Meetings/2026-12-04 1000 Weekly Sync.md',
        identity: {
          sessionId: 'abc-defg-hij_1762984812000',
          title: 'Weekly Sync',
          summaryTarget: null,
          minutesTarget: null,
          transcriptTarget: null,
        },
      }),
      createWidget: (ctx) => new StubPanelWidget(ctx.identity.sessionId),
    });

    const initialDoc = [
      '---',
      'type: meeting',
      'session_id: abc-defg-hij_1762984812000',
      '---',
      '',
      '## Notes',
      '- ',
      '',
      '## Summary',
      '![[Meetings/_artifacts/abc-defg-hij_1762984812000-summary]]',
    ].join('\n');

    let state = EditorState.create({ doc: initialDoc, extensions: [field] });
    const initialAnchor = findSummaryHeadingAnchor(initialDoc);
    assert.ok(initialAnchor);

    let decos = collectDecorations(state.field(field));
    assert.equal(decos.length, 1);
    assert.equal(decos[0].from, initialAnchor.from);
    assert.equal(decos[0].to, initialAnchor.from);
    assert.equal(decos[0].spec.block, true);
    assert.equal(decos[0].spec.side, -1);

    // Edit notes above ## Summary; offset should shift cleanly without dropping widget
    const inserted = 'Added bullet point\n- Second point';
    const notesPos = initialDoc.indexOf('- ') + 2;
    state = state.update({ changes: { from: notesPos, insert: inserted } }).state;
    decos = collectDecorations(state.field(field));
    assert.equal(decos.length, 1);
    assert.equal(decos[0].from, initialAnchor.from + inserted.length);
    assert.equal(decos[0].spec.block, true);
    assert.equal(decos[0].spec.side, -1);

    // Disabling live preview and dispatching refresh effect removes decoration without mutating doc
    const docBeforeRefresh = state.doc.toString();
    enabled = false;
    state = state.update({ effects: refreshMeetingPanelEffect.of(undefined) }).state;
    assert.equal(collectDecorations(state.field(field)).length, 0);
    assert.equal(state.doc.toString(), docBeforeRefresh);

    // Re-enabling restores decoration cleanly
    enabled = true;
    state = state.update({ effects: refreshMeetingPanelEffect.of(undefined) }).state;
    assert.equal(collectDecorations(state.field(field)).length, 1);
  });

  it('produces no decorations on non-meeting notes', () => {
    const field = createMeetingPanelStateField({
      findAnchorInLines: findSummaryHeadingAnchorInLines,
      resolveContext: () => null,
      createWidget: (ctx) => new StubPanelWidget(ctx.identity.sessionId),
    });

    const state = EditorState.create({
      doc: '# Regular Note\n\n## Summary\nHello\n',
      extensions: [field],
    });
    assert.equal(collectDecorations(state.field(field)).length, 0);
  });
});

describe('requestUrl descriptors & MeetSinkClient', () => {
  it('formats CSRF and Bearer headers cleanly across all endpoints', () => {
    const cfg = { sinkUrl: 'http://127.0.0.1:27182/', authToken: 'secret-tok' };
    assert.equal(normalizeSinkUrl('http://127.0.0.1:27182///'), 'http://127.0.0.1:27182');
    assert.equal(normalizeSinkUrl(''), 'http://127.0.0.1:27182');

    const healthReq = buildHealthRequest(cfg);
    assert.equal(healthReq.url, 'http://127.0.0.1:27182/v1/health');
    assert.equal(healthReq.headers['X-Meet-Sink'], '1');
    assert.equal(healthReq.headers.Authorization, 'Bearer secret-tok');
    assert.equal(healthReq.throw, false);

    const sessionReq = buildGetSessionRequest(cfg, 'abc-defg_1762984812000');
    assert.equal(sessionReq.url, 'http://127.0.0.1:27182/v1/sessions/abc-defg_1762984812000');
    assert.equal(sessionReq.method, 'GET');

    const metaReq = buildGetMetaRequest({ sinkUrl: 'http://127.0.0.1:27182', authToken: '' });
    assert.equal(metaReq.url, 'http://127.0.0.1:27182/v1/enrich/meta');
    assert.equal(metaReq.headers.Authorization, undefined);
    assert.equal(metaReq.headers['X-Meet-Sink'], '1');

    const hookReq = buildRunHookRequest(cfg, 'abc-defg_1762984812000', {
      enrichOptions: {
        stages: ['summarize', 'summarize'],
        preset: 'standup',
        instructions: '  Keep concise  ',
        minutesModel: '   ',
        summarizeModel: 'local:default',
        chatter: 'aside',
        allowOverwriteEdited: true,
      },
    });
    assert.equal(hookReq.method, 'POST');
    assert.equal(hookReq.contentType, 'application/json');
    assert.equal(hookReq.headers['Content-Type'], 'application/json');
    assert.equal(hookReq.headers['X-Meet-Sink'], '1');
    assert.equal(hookReq.headers.Authorization, 'Bearer secret-tok');

    const parsedBody = JSON.parse(hookReq.body);
    assert.equal(parsedBody.cmd, undefined);
    assert.deepEqual(parsedBody.enrichOptions, {
      stages: ['summarize'],
      preset: 'standup',
      instructions: 'Keep concise',
      summarizeModel: 'local:default',
      chatter: 'aside',
      allowOverwriteEdited: true,
    });

    const cpReq = buildCreateConfusionPairRequest(cfg, {
      heard: '  jay rpc ',
      canonical: ' gRPC ',
      note: ' RPC framework ',
    });
    assert.equal(cpReq.url, 'http://127.0.0.1:27182/v1/enrich/confusion-pairs');
    assert.equal(cpReq.method, 'POST');
    assert.equal(cpReq.headers['X-Meet-Sink'], '1');
    assert.deepEqual(JSON.parse(cpReq.body), {
      heard: 'jay rpc',
      canonical: 'gRPC',
      note: 'RPC framework',
    });
  });

  it('validates confusion pair inputs and sanitizes empty enrich options', () => {
    assert.equal(sanitizeEnrichOptions({ instructions: '   ', minutesModel: '' }), null);
    assert.equal(validateConfusionPairInput({ heard: '', canonical: 'gRPC' }).ok, false);
    assert.equal(validateConfusionPairInput({ heard: 'line1\nline2', canonical: 'gRPC' }).ok, false);
    assert.equal(validateConfusionPairInput({ heard: 'jay rpc', canonical: '' }).ok, false);
    const valid = validateConfusionPairInput({ heard: 'jay rpc', canonical: 'gRPC' });
    assert.equal(valid.ok, true);
  });

  it('restricts normalizeSinkUrl and createMeetSinkClient to loopback HTTP origins', async () => {
    assert.equal(normalizeSinkUrl('http://localhost:27182///'), 'http://localhost:27182');
    assert.equal(normalizeSinkUrl('http://[::1]:27182/'), 'http://[::1]:27182');
    assert.equal(normalizeSinkUrl('https://127.0.0.1:27182'), 'http://127.0.0.1:27182');
    assert.equal(normalizeSinkUrl('http://evil.example:27182'), 'http://127.0.0.1:27182');
    assert.equal(normalizeSinkUrl('http://127.0.0.1:27182/extra?a=1'), 'http://127.0.0.1:27182');
    assert.equal(parseLoopbackSinkUrl('http://user:pass@127.0.0.1:27182'), null);
    assert.equal(parseLoopbackSinkUrl('http://192.168.1.20:27182'), null);

    let called = 0;
    const client = createMeetSinkClient(
      async () => {
        called += 1;
        return { status: 200, json: { ok: true } };
      },
      () => ({ sinkUrl: 'https://attacker.example:8443', authToken: 'secret' }),
    );
    const blocked = await client.getHealth();
    assert.equal(blocked.ok, false);
    assert.equal(called, 0);
    if (!blocked.ok) {
      assert.equal(blocked.offline, false);
      assert.match(blocked.error, /non-loopback/i);
    }
  });

  it('degrades gracefully when meet-sink is offline without throwing uncaught rejections', async () => {
    const client = createMeetSinkClient(
      async () => {
        throw new Error('net::ERR_CONNECTION_REFUSED');
      },
      () => ({ sinkUrl: 'http://127.0.0.1:27182', authToken: '' }),
    );

    const res = await client.getSession('abc-defg_1762984812000');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.offline, true);
      assert.equal(res.status, 0);
      assert.match(res.error, /Cannot reach meet-sink/);
    }

    const hookRes = await client.runHook('abc-defg_1762984812000', {
      enrichOptions: { stages: ['summarize'] },
    });
    assert.equal(hookRes.ok, false);
    if (!hookRes.ok) {
      assert.equal(hookRes.offline, true);
    }
  });

  it('handles HTTP 200, 401, 404, and non-JSON error bodies cleanly', async () => {
    const requests = [];
    const client = createMeetSinkClient(
      async (req) => {
        requests.push(req);
        if (req.url.endsWith('/v1/health')) {
          return { status: 200, json: { ok: true, version: '1.7.0', vaultDir: '~/Vault', activeSessions: 0, totalSessions: 2 } };
        }
        if (req.url.includes('unauth')) {
          return { status: 401, text: JSON.stringify({ ok: false, error: 'Unauthorized' }) };
        }
        if (req.url.includes('missing')) {
          return { status: 404, json: { ok: false, error: 'Session not found' } };
        }
        return { status: 502, text: 'Bad Gateway' };
      },
      () => ({ sinkUrl: 'http://127.0.0.1:27182', authToken: '' }),
    );

    const ok = await client.getHealth();
    assert.equal(ok.ok, true);
    assert.equal(requests[0].headers['X-Meet-Sink'], '1');

    const unauth = await client.getSession('unauth_123');
    assert.equal(unauth.ok, false);
    if (!unauth.ok) {
      assert.equal(unauth.unauthorized, true);
      assert.equal(unauth.offline, false);
    }

    const missing = await client.getSession('missing_123');
    assert.equal(missing.ok, false);
    if (!missing.ok) {
      assert.equal(missing.notFound, true);
    }

    const bad = await client.getMeta();
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.equal(bad.status, 502);
      assert.match(bad.error, /HTTP 502/);
    }
  });
});

describe('state derivation, ACP progress, offline, and USER_EDITED_SUMMARY flow', () => {
  const baseSession = {
    sessionId: 'abc-defg-hij_1762984812000',
    meetingCode: 'abc-defg-hij',
    title: 'Design Sync',
    status: 'ended',
    startTime: 1762984812000,
    syncedUpdatedAt: 1762985000000,
    lastSeenAt: 1762985000000,
    graceDeadlineAt: null,
    utteranceCount: 42,
    titleHydrated: true,
    noteOpened: true,
    noteRelPath: 'Meetings/2026-12-04 1000 Design Sync.md',
    transcriptRelPath: 'Meetings/_artifacts/abc-defg-hij_1762984812000-transcript.md',
    summaryRelPath: 'Meetings/_artifacts/abc-defg-hij_1762984812000-summary.md',
    minutesRelPath: 'Meetings/_artifacts/abc-defg-hij_1762984812000-minutes.md',
    hookRunning: false,
    pendingRerun: false,
    pendingRerunOptions: null,
    enrichment: null,
  };

  function makeSnapshot(overrides = {}) {
    return {
      sessionId: baseSession.sessionId,
      connection: 'online',
      session: baseSession,
      errorMessage: null,
      submitting: false,
      lastActionLabel: null,
      lastUpdatedAt: 1000,
      awaitingRunUntilMs: 0,
      awaitingConfirmationCheck: false,
      seenConfirmationKey: null,
      hasMinutesFile: false,
      ...overrides,
    };
  }

  it('derives offline badge and disables polling when sink is unreachable', () => {
    const snap = makeSnapshot({
      connection: 'offline',
      session: null,
      errorMessage: 'Cannot reach meet-sink at http://127.0.0.1:27182',
    });
    const vm = derivePanelViewModel(snap, 'http://127.0.0.1:27182');
    assert.equal(vm.tone, 'offline');
    assert.equal(vm.statusLabel, 'Sink offline');
    assert.equal(vm.isOffline, true);
    assert.equal(vm.isActionDisabled, true);
    assert.equal(shouldPollSession(snap, 2000), false);
  });

  it('switches primary action from Summarize to Re-summarize (Fast) once minutes exist', () => {
    const withoutMinutes = derivePanelViewModel(makeSnapshot({ hasMinutesFile: false }), 'http://127.0.0.1:27182');
    assert.equal(withoutMinutes.primaryActionLabel, 'Summarize');
    assert.equal(withoutMinutes.primaryActionStages, null);

    const withMinutes = derivePanelViewModel(makeSnapshot({ hasMinutesFile: true }), 'http://127.0.0.1:27182');
    assert.equal(withMinutes.primaryActionLabel, 'Re-summarize (Fast)');
    assert.deepEqual(withMinutes.primaryActionStages, ['summarize']);
  });

  it('surfaces live stage, ACP tool step, active model, and enables polling while running', () => {
    const snap = makeSnapshot({
      hasMinutesFile: true,
      session: {
        ...baseSession,
        hookRunning: true,
        enrichment: {
          status: 'running',
          stage: 'link',
          activeModel: 'local:qwen3',
          acp: { toolName: 'grep', step: 3 },
        },
      },
    });
    const vm = derivePanelViewModel(snap, 'http://127.0.0.1:27182');
    assert.equal(vm.tone, 'running');
    assert.equal(vm.statusLabel, 'Running · Link');
    assert.equal(vm.statusDetail, 'tool: grep · step 3');
    assert.equal(vm.activeModel, 'local:qwen3');
    assert.equal(vm.isRunning, true);
    assert.equal(shouldPollSession(snap, 2000), true);
  });

  it('handles USER_EDITED_SUMMARY needs_confirmation state and builds overwrite options', () => {
    const enrichment = {
      status: 'needs_confirmation',
      errorCode: 'USER_EDITED_SUMMARY',
      candidateSummarySha256: 'deadbeef',
      updatedAt: 1762986000000,
    };
    assert.equal(isNeedsConfirmationState(enrichment), true);
    assert.ok(getConfirmationKey(enrichment));

    const snap = makeSnapshot({
      hasMinutesFile: true,
      session: { ...baseSession, enrichment },
    });
    const vm = derivePanelViewModel(snap, 'http://127.0.0.1:27182');
    assert.equal(vm.needsConfirmation, true);
    assert.equal(vm.tone, 'warning');
    assert.equal(vm.statusLabel, 'Edit conflict');
    assert.equal(shouldPollSession(snap, 2000), false);

    const confirmOptions = buildActionEnrichOptions(
      ['summarize'],
      {
        preset: 'standup',
        instructions: 'Focus on decisions',
        minutesModel: '',
        summarizeModel: 'local:default',
        chatter: 'aside',
      },
      { allowOverwriteEdited: true },
    );
    assert.deepEqual(confirmOptions, {
      stages: ['summarize'],
      preset: 'standup',
      instructions: 'Focus on decisions',
      summarizeModel: 'local:default',
      chatter: 'aside',
      allowOverwriteEdited: true,
    });
  });

  it('extracts model choices and defaults from /v1/enrich/meta response', () => {
    const defaults = extractModelOptionsFromMeta({
      ok: true,
      configExists: true,
      configPath: '~/.config/meeting-enrich/config.json',
      vaultDir: '~/Vault',
      artifactsDir: '~/Vault/Meetings/_artifacts',
      confusionPairsPath: '~/.config/meeting-enrich/confusion-pairs.json',
      config: {
        minutes: { model: 'local:default', chatter: 'omit' },
        summarize: { model: 'custom-llm:fast', preset: 'review' },
        providers: {
          local: { defaultModel: 'default', models: ['qwen-local'] },
          apple: { enabled: true },
          custom: {
            'custom-llm': {
              baseURL: 'http://127.0.0.1:9000/v1',
              defaultModel: 'fast',
              models: ['deep'],
            },
          },
        },
      },
    });

    assert.equal(defaults.minutesDefault, 'local:default');
    assert.equal(defaults.summarizeDefault, 'custom-llm:fast');
    assert.equal(defaults.chatterDefault, 'omit');
    assert.equal(defaults.presetDefault, 'review');
    assert.ok(defaults.models.includes('local:default'));
    assert.ok(defaults.models.includes('local:qwen-local'));
    assert.ok(defaults.models.includes('apple:system'));
    assert.ok(defaults.models.includes('custom-llm:fast'));
    assert.ok(defaults.models.includes('custom-llm:deep'));
  });

  it('exports expected stage presets and formatting helpers', () => {
    assert.deepEqual(ALL_ENRICH_STAGES, ['calendar', 'glossary', 'minutes', 'link', 'summarize']);
    assert.deepEqual(RELINK_SUMMARIZE_STAGES, ['link', 'summarize']);
    assert.deepEqual(TEACH_REFRESH_STAGES, ['glossary', 'minutes', 'summarize']);
    assert.equal(formatDurationMs(450), '450ms');
    assert.equal(formatDurationMs(2450), '2.5s');
    assert.equal(formatDurationMs(125000), '2m 5s');
    assert.equal(formatRelationLabel('contradicts_prior'), 'Contradicts');
  });

  it('filters out done stage, renders enrichment.message, and marks done+skipped summarize as Skipped', () => {
    assert.equal(extractActiveStage({ status: 'running', stage: 'done' }), null);
    assert.equal(
      extractActiveStage({
        status: 'running',
        stage: 'done',
        stages: { summarize: { status: 'running' } },
      }),
      'summarize',
    );

    const runningDoneSnap = makeSnapshot({
      session: {
        ...baseSession,
        hookRunning: true,
        enrichment: {
          status: 'done',
          stage: 'done',
          message: 'Extracting minutes chunk 2/3...',
        },
      },
    });
    const runningVm = derivePanelViewModel(runningDoneSnap, 'http://127.0.0.1:27182');
    assert.equal(runningVm.statusLabel, 'Running…');
    assert.equal(runningVm.statusDetail, 'Extracting minutes chunk 2/3...');
    assert.equal(
      extractAcpActivity(
        { status: 'running', stage: 'minutes', message: 'Extracting minutes chunk 1/2...' },
        'minutes',
      ),
      'Extracting minutes chunk 1/2...',
    );

    const skippedSummarySnap = makeSnapshot({
      session: {
        ...baseSession,
        enrichment: {
          status: 'done',
          stage: 'done',
          message: 'Enrichment complete.',
          stages: {
            minutes: { status: 'done' },
            summarize: { status: 'skipped', reason: 'transcript_too_short' },
          },
        },
      },
    });
    const skippedVm = derivePanelViewModel(skippedSummarySnap, 'http://127.0.0.1:27182');
    assert.equal(skippedVm.tone, 'neutral');
    assert.equal(skippedVm.statusLabel, 'Skipped');
    assert.equal(skippedVm.statusDetail, 'transcript_too_short');
  });
});

describe('vault-relative artifact path resolution', () => {
  it('resolves links.json and candidate-summary.md paths across sub-vaults and offline notes', () => {
    assert.equal(
      extractWikilinkPath('[[Work/Meetings/_artifacts/id-summary|Summary]]'),
      'Work/Meetings/_artifacts/id-summary',
    );
    assert.equal(
      unwrapLinkText('[[Docs/Architecture#Overview|Arch Spec]]'),
      'Docs/Architecture#Overview',
    );
    assert.equal(unwrapLinkText('[[Docs/Architecture|Arch Spec]]'), 'Docs/Architecture');
    assert.equal(unwrapLinkText('[[Docs/Architecture#Overview]]'), 'Docs/Architecture#Overview');

    const linksFromAbs = resolveLinksJsonRelPath({
      sessionId: 'abc-defg_1762984812000',
      session: {
        linksJsonAbsPath: '/private/var/folders/test/Vault/Work/Meetings/_artifacts/abc-defg_1762984812000-links.json',
        summaryRelPath: 'Work/Meetings/_artifacts/abc-defg_1762984812000-summary.md',
      },
      vaultBasePath: '/var/folders/test/Vault',
    });
    assert.equal(linksFromAbs, 'Work/Meetings/_artifacts/abc-defg_1762984812000-links.json');

    const linksOfflineFromFrontmatter = resolveLinksJsonRelPath({
      sessionId: 'abc-defg_1762984812000',
      session: null,
      identity: {
        sessionId: 'abc-defg_1762984812000',
        title: 'Sync',
        summaryTarget: '[[Work/Meetings/_artifacts/abc-defg_1762984812000-summary]]',
        minutesTarget: null,
        transcriptTarget: null,
      },
    });
    assert.equal(
      linksOfflineFromFrontmatter,
      'Work/Meetings/_artifacts/abc-defg_1762984812000-links.json',
    );

    const candidatePath = resolveCandidateSummaryRelPath({
      sessionId: 'abc-defg_1762984812000',
      session: {
        summaryRelPath: 'Meetings/_artifacts/abc-defg_1762984812000-summary.md',
        enrichment: {
          candidateSummaryPath: '/Users/alex/Vault/Meetings/_artifacts/.enrich/abc-defg_1762984812000-candidate-summary.md',
        },
      },
      vaultBasePath: '/Users/alex/Vault',
    });
    assert.equal(
      candidatePath,
      'Meetings/_artifacts/.enrich/abc-defg_1762984812000-candidate-summary.md',
    );

    assert.equal(
      resolveSummaryRelPath({
        sessionId: 'abc_123',
        identity: {
          sessionId: 'abc_123',
          title: null,
          summaryTarget: '[[Meetings/_artifacts/abc_123-summary]]',
          minutesTarget: null,
          transcriptTarget: null,
        },
      }),
      'Meetings/_artifacts/abc_123-summary.md',
    );

    assert.equal(
      resolveMinutesRelPath({
        sessionId: 'abc_123',
        identity: {
          sessionId: 'abc_123',
          title: null,
          summaryTarget: null,
          minutesTarget: '[[Meetings/_artifacts/abc_123-minutes]]',
          transcriptTarget: null,
        },
      }),
      'Meetings/_artifacts/abc_123-minutes.md',
    );
  });
});

describe('MeetingSessionStore live flow (running -> USER_EDITED_SUMMARY -> overwrite)', () => {
  it('triggers confirmation callback once on USER_EDITED_SUMMARY and clears on overwrite apply', async () => {
    const { MeetingSessionStore } = await loadBundledStoreModule();
    const sid = 'abc-defg-hij_1762984812000';
    let serverPhase = 'idle';
    const hookPayloads = [];
    const confirmationEvents = [];

    const transport = async (req) => {
      if (req.url.endsWith('/v1/enrich/meta')) {
        return {
          status: 200,
          json: {
            ok: true,
            configExists: true,
            configPath: '~/.config/meeting-enrich/config.json',
            config: { minutes: { model: 'local:default' }, summarize: { model: 'local:default' } },
            vaultDir: '~/Vault',
            artifactsDir: '~/Vault/Meetings/_artifacts',
            confusionPairsPath: '~/.config/meeting-enrich/confusion-pairs.json',
          },
        };
      }
      if (req.url.endsWith(`/v1/sessions/${sid}/run-hook`)) {
        const body = JSON.parse(req.body);
        hookPayloads.push(body);
        serverPhase = body.enrichOptions?.allowOverwriteEdited ? 'completed' : 'needs_confirmation';
        return { status: 200, json: { ok: true, triggered: true, queued: false, reason: 'triggered' } };
      }
      if (req.url.endsWith(`/v1/sessions/${sid}`)) {
        const enrichment =
          serverPhase === 'needs_confirmation'
            ? {
                status: 'needs_confirmation',
                errorCode: 'USER_EDITED_SUMMARY',
                candidateSummarySha256: 'sha-1',
                updatedAt: 1762987000000,
              }
            : serverPhase === 'completed'
              ? { status: 'completed', stage: 'summarize', activeModel: 'local:default' }
              : null;
        return {
          status: 200,
          json: {
            ok: true,
            session: {
              sessionId: sid,
              meetingCode: 'abc-defg-hij',
              title: 'Weekly Sync',
              status: 'ended',
              startTime: 1762984812000,
              syncedUpdatedAt: 1762985000000,
              lastSeenAt: 1762985000000,
              graceDeadlineAt: null,
              utteranceCount: 25,
              titleHydrated: true,
              noteOpened: true,
              noteRelPath: 'Meetings/Weekly Sync.md',
              transcriptRelPath: `Meetings/_artifacts/${sid}-transcript.md`,
              summaryRelPath: `Meetings/_artifacts/${sid}-summary.md`,
              minutesRelPath: `Meetings/_artifacts/${sid}-minutes.md`,
              hookRunning: false,
              pendingRerun: false,
              pendingRerunOptions: null,
              enrichment,
            },
          },
        };
      }
      return { status: 404, json: { ok: false, error: 'Not found' } };
    };

    const client = createMeetSinkClient(transport, () => ({
      sinkUrl: 'http://127.0.0.1:27182',
      authToken: '',
    }));

    const store = new MeetingSessionStore({
      client,
      getSettings: () => ({
        sinkUrl: 'http://127.0.0.1:27182',
        authToken: '',
        defaultPreset: 'auto',
        showInReadingView: true,
        showInLivePreview: true,
      }),
      hasVaultFile: async () => true,
      onNeedsConfirmation: (sessionId, snapshot) => {
        confirmationEvents.push({ sessionId, status: snapshot.session?.enrichment?.status });
      },
    });

    try {
      await store.refreshSession(sid);
      assert.equal(confirmationEvents.length, 0);

      // User clicks Re-summarize -> lands on USER_EDITED_SUMMARY -> confirmation fires once
      const res1 = await store.triggerRunHook(sid, { stages: ['summarize'] }, 'Re-summarize');
      assert.equal(res1.ok, true);
      await store.refreshSession(sid);
      assert.equal(confirmationEvents.length, 1);
      assert.equal(confirmationEvents[0].sessionId, sid);

      // Subsequent refresh with same candidate does NOT re-trigger modal spam
      await store.refreshSession(sid);
      assert.equal(confirmationEvents.length, 1);

      // User confirms Archive My Edit & Apply
      const res2 = await store.triggerRunHook(
        sid,
        { stages: ['summarize'], allowOverwriteEdited: true },
        'Applying…',
      );
      assert.equal(res2.ok, true);
      const finalSnap = await store.refreshSession(sid);
      assert.equal(finalSnap.session?.enrichment?.status, 'completed');
      assert.equal(hookPayloads[1].enrichOptions.allowOverwriteEdited, true);
      assert.deepEqual(hookPayloads[1].enrichOptions.stages, ['summarize']);
    } finally {
      store.dispose();
    }
  });

  it('keeps form preset and chatter empty by default and suppresses modal during hookRunning startup race', async () => {
    const { MeetingSessionStore } = await loadBundledStoreModule();
    const sid = 'abc-defg-hij_1762984812000';
    let hookRunning = false;
    let enrichment = {
      status: 'needs_confirmation',
      errorCode: 'USER_EDITED_SUMMARY',
      candidateSummarySha256: 'sha-stale',
      updatedAt: 1762986000000,
    };
    const confirmationEvents = [];

    const client = createMeetSinkClient(
      async (req) => {
        if (req.url.endsWith('/v1/enrich/meta')) {
          return {
            status: 200,
            json: {
              ok: true,
              configExists: true,
              configPath: '~/.config/meeting-enrich/config.json',
              config: {
                minutes: { model: 'local:default', chatter: 'omit' },
                summarize: { model: 'local:default', preset: 'review' },
              },
              vaultDir: '~/Vault',
              artifactsDir: '~/Vault/Meetings/_artifacts',
              confusionPairsPath: '~/.config/meeting-enrich/confusion-pairs.json',
            },
          };
        }
        if (req.url.endsWith(`/v1/sessions/${sid}/run-hook`)) {
          hookRunning = true;
          return { status: 200, json: { ok: true, triggered: true, queued: false, reason: 'triggered' } };
        }
        if (req.url.endsWith(`/v1/sessions/${sid}`)) {
          return {
            status: 200,
            json: {
              ok: true,
              session: {
                sessionId: sid,
                meetingCode: 'abc-defg-hij',
                title: 'Weekly Sync',
                status: 'ended',
                startTime: 1762984812000,
                syncedUpdatedAt: 1762985000000,
                lastSeenAt: 1762985000000,
                graceDeadlineAt: null,
                utteranceCount: 25,
                titleHydrated: true,
                noteOpened: true,
                noteRelPath: 'Meetings/Weekly Sync.md',
                transcriptRelPath: `Meetings/_artifacts/${sid}-transcript.md`,
                summaryRelPath: `Meetings/_artifacts/${sid}-summary.md`,
                minutesRelPath: `Meetings/_artifacts/${sid}-minutes.md`,
                hookRunning,
                pendingRerun: false,
                pendingRerunOptions: null,
                enrichment,
              },
            },
          };
        }
        return { status: 404, json: { ok: false, error: 'Not found' } };
      },
      () => ({ sinkUrl: 'http://127.0.0.1:27182', authToken: '' }),
    );

    const store = new MeetingSessionStore({
      client,
      getSettings: () => ({
        sinkUrl: 'http://127.0.0.1:27182',
        authToken: '',
        defaultPreset: '',
        showInReadingView: true,
        showInLivePreview: true,
      }),
      hasVaultFile: async () => true,
      onNeedsConfirmation: (sessionId, snapshot) => {
        confirmationEvents.push({ sessionId, key: getConfirmationKey(snapshot.session?.enrichment) });
      },
    });

    try {
      const form = store.getFormState(sid);
      assert.equal(form.preset, '');
      assert.equal(form.chatter, '');
      assert.deepEqual(buildActionEnrichOptions(['summarize'], form), {
        stages: ['summarize'],
      });

      // Mark initial stale confirmation as already seen by user
      await store.refreshSession(sid);
      const staleKey = getConfirmationKey(enrichment);
      store.markConfirmationSeen(sid, staleKey);

      // Rerun with allowOverwriteEdited -> intermediate poll has hookRunning: true + stale needs_confirmation
      await store.triggerRunHook(
        sid,
        { stages: ['summarize'], allowOverwriteEdited: true },
        'Archiving & applying…',
      );
      const midSnap = await store.refreshSession(sid);
      assert.equal(midSnap.seenConfirmationKey, staleKey);
      assert.equal(confirmationEvents.length, 0);
      assert.equal(derivePanelViewModel(midSnap, 'http://127.0.0.1:27182').statusLabel, 'Running…');

      // Even if a fresh rerun sees a newer stale key while hookRunning is still true, wait until !isStillRunning
      enrichment = {
        status: 'needs_confirmation',
        errorCode: 'USER_EDITED_SUMMARY',
        candidateSummarySha256: 'sha-new',
        updatedAt: 1762989000000,
      };
      await store.refreshSession(sid);
      assert.equal(confirmationEvents.length, 0);

      // Once hook finishes (!hookRunning) with the new needs_confirmation, confirmation fires once
      hookRunning = false;
      await store.refreshSession(sid);
      assert.equal(confirmationEvents.length, 1);
      assert.equal(confirmationEvents[0].key, getConfirmationKey(enrichment));
    } finally {
      store.dispose();
    }
  });
});

describe('dist bundle verification', () => {
  it('emits manifest.json, main.js, styles.css without inline sourcemaps, externalized Obsidian/CM6, and zero fetch()', () => {
    const distDir = path.join(pkgRoot, 'dist');
    const manifestPath = path.join(distDir, 'manifest.json');
    const mainPath = path.join(distDir, 'main.js');
    const stylesPath = path.join(distDir, 'styles.css');

    assert.equal(fs.existsSync(manifestPath), true, 'dist/manifest.json must exist');
    assert.equal(fs.existsSync(mainPath), true, 'dist/main.js must exist');
    assert.equal(fs.existsSync(stylesPath), true, 'dist/styles.css must exist');

    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    assert.equal(manifest.id, 'meeting-enrich');

    const styles = fs.readFileSync(stylesPath, 'utf8');
    assert.match(styles, /\.meet-enrich-strip/);
    assert.match(styles, /--background-secondary/);

    const bundleRaw = fs.readFileSync(mainPath, 'utf8');
    assert.doesNotMatch(bundleRaw, /\/\/# sourceMappingURL=/);
    const bundleCode = bundleRaw;

    // Verify obsidian and CM6 singletons are externalized via require(), not bundled
    assert.match(bundleCode, /require\(["']obsidian["']\)/);
    assert.match(bundleCode, /require\(["']@codemirror\/state["']\)/);
    assert.match(bundleCode, /require\(["']@codemirror\/view["']\)/);
    assert.doesNotMatch(bundleCode, /node_modules\/obsidian/);
    assert.doesNotMatch(bundleCode, /node_modules\/@codemirror\/state/);
    assert.doesNotMatch(bundleCode, /node_modules\/@codemirror\/view/);

    // Verify window.fetch / global fetch is never invoked (must use requestUrl)
    assert.doesNotMatch(bundleCode, /\bwindow\.fetch\b/);
    assert.doesNotMatch(bundleCode, /\bglobalThis\.fetch\b/);
    assert.doesNotMatch(bundleCode, /(?<![.\w])fetch\s*\(/);
  });
});
