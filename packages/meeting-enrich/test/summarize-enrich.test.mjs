import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { runMeetingEnrichCli } from '../bin/meeting-enrich.mjs';
import { runMeetingSummarizeCli } from '../bin/meeting-summarize.mjs';
import {
  formatEnrichError,
  planSessionStages,
  runBatchEnrich,
  runSessionEnrich,
} from '../src/enrich/index.mjs';
import { normalizeTranscriptInput } from '../src/input.mjs';
import { generateMeetingMinutes } from '../src/minutes/index.mjs';
import { createMeetingProviderRegistry } from '../src/providers/registry.mjs';
import {
  SUMMARY_IN_PROGRESS,
  SUMMARY_NO_HOOK,
  SUMMARY_TOO_BRIEF,
  assessTranscriptSubstance,
  classifySummaryFile,
  extractUserNotes,
  generateMeetingSummary,
  postprocessSummaryMarkdown,
  sha256Hex,
  stripPreambleAndFences,
} from '../src/summarize/index.mjs';
import { isSessionMissingOutput } from '../src/enrich/batch.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SUMMARIZE_BIN = path.join(PKG_ROOT, 'bin', 'meeting-summarize.mjs');
const ENRICH_BIN = path.join(PKG_ROOT, 'bin', 'meeting-enrich.mjs');

async function withTempDir(fn) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(realTmp, 'meeting-summarize-enrich-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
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

function runSubprocess(binPath, args, { env, stdinText } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [binPath, ...args],
      {
        cwd: PKG_ROOT,
        env: { ...process.env, ...env },
      },
      (error, stdout, stderr) => {
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout,
          stderr,
        });
      },
    );
    if (stdinText !== undefined) {
      child.stdin.end(stdinText);
    }
  });
}

function makeDualModeLanguageModel({
  provider = 'local',
  modelId = 'default',
  onMinutes,
  onSummarize,
} = {}) {
  const minuteCalls = [];
  const summarizeCalls = [];

  return {
    minuteCalls,
    summarizeCalls,
    model: {
      specificationVersion: 'v4',
      provider,
      modelId,
      supportedUrls: {},
      async doGenerate(callOptions) {
        if (callOptions.responseFormat?.type === 'json') {
          minuteCalls.push(callOptions);
          const payload = onMinutes
            ? await onMinutes(callOptions, minuteCalls.length - 1)
            : {
                sections: [
                  {
                    heading: 'Engineering Sync',
                    items: [
                      {
                        id: 'm1',
                        speaker: 'Alex Rivera',
                        modality: 'decision',
                        text: 'Adopt the ACME telemetry schema for Q4.',
                        context: 'Discussed during schema review',
                        owner: null,
                        dueText: null,
                        explicitCommitment: null,
                        evidenceQuote: 'adopt the new ACME telemetry schema',
                        utteranceIds: ['u001', 'u002'],
                      },
                      {
                        id: 'm2',
                        speaker: 'Sam Lee',
                        modality: 'action',
                        text: 'Verify FastReq requirements traceability before Friday.',
                        context: null,
                        owner: 'Sam Lee',
                        dueText: 'Friday',
                        explicitCommitment: true,
                        evidenceQuote: 'I will verify the fast wreck requirements traceability matrix',
                        utteranceIds: ['u003'],
                      },
                    ],
                  },
                ],
                unclearSpans: [],
              };
          return {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            finishReason: { unified: 'stop', raw: 'stop' },
            usage: {
              inputTokens: { total: 120, noCache: 120, cacheRead: 0, cacheWrite: 0 },
              outputTokens: { total: 45, text: 45, reasoning: 0 },
            },
            warnings: [],
          };
        }

        summarizeCalls.push(callOptions);
        const text = onSummarize
          ? await onSummarize(callOptions, summarizeCalls.length - 1)
          : [
              '### Summary',
              'Alex Rivera and Sam Lee agreed to adopt the ACME telemetry schema for Q4 ([14:50 ^u001]).',
              '',
              '### Decisions',
              '- Adopt the ACME telemetry schema for Q4 ([14:50 ^u002]).',
              '',
              '### Action Items',
              '- [ ] Sam Lee: Verify FastReq requirements traceability before Friday ([14:51 ^u003]).',
              '',
              '### Key Topics',
              '#### Telemetry Schema',
              '- Finalized the Q4 ACME schema rollout ([14:50 ^u001]).',
            ].join('\n');

        return {
          content: [{ type: 'text', text }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 140, noCache: 140, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 60, text: 60, reasoning: 0 },
          },
          warnings: [],
        };
      },
    },
  };
}

function makeSubstantialTranscript(sessionId = 'abc-defg-hij_1794330240000') {
  return {
    sessionId,
    meetingCode: 'abc-defg-hij',
    title: 'Weekly Architecture Sync',
    startTime: 1794330240000,
    lastUpdated: 1794330540000,
    utterances: [
      {
        speaker: 'Alex Rivera',
        timestamp: '14:50:00',
        text: 'Let us finalize the ack me telemetry schema migration for the fourth quarter milestone today.',
      },
      {
        speaker: 'Sam Lee',
        timestamp: '14:50:30',
        text: 'Sounds good, we agreed to adopt the new ACME telemetry schema and deprecate the legacy CSV export.',
      },
      {
        speaker: 'Sam Lee',
        timestamp: '14:51:00',
        text: 'I will verify the fast wreck requirements traceability matrix and update the rollout ticket before Friday afternoon.',
      },
      {
        speaker: 'Alex Rivera',
        timestamp: '14:51:45',
        text: 'Great, please also confirm whether this blocks any open retry backoff items in the backlog.',
      },
    ],
  };
}

async function writeMockAcpLinkerScript(filePath) {
  const sdkAcpUrl = new URL(
    '../../../node_modules/@agentclientprotocol/sdk/dist/v1/stable/acp.js',
    import.meta.url,
  ).href;

  const script = `import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import * as acp from ${JSON.stringify(sdkAcpUrl)};

const app = acp.agent({ name: 'mock-acp-linker' });

app.onRequest(acp.methods.agent.initialize, async () => ({
  protocolVersion: acp.PROTOCOL_VERSION,
  agentCapabilities: { loadSession: false },
  agentInfo: { name: 'mock-acp-linker', version: '1.0.0' },
}));

app.onRequest(acp.methods.agent.session.new, async () => ({
  sessionId: 'mock-link-session',
}));

app.onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
  await client.notify(acp.methods.client.session.update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-1',
      title: 'Read backlog notes',
      kind: 'read',
      status: 'completed',
    },
  });
  const payload = {
    cues: [
      {
        id: 'cue-1',
        kind: 'action_duplicate',
        text: 'Retry backoff ticket mentioned',
        utteranceIds: ['u004'],
      },
      {
        id: 'cue-2',
        kind: 'decision_continuity',
        text: 'Telemetry schema supersedes CSV decision',
        utteranceIds: ['u002'],
      },
    ],
    verified: [
      {
        cueId: 'cue-1',
        relation: 'duplicate_issue',
        target: {
          source: 'jira',
          id: 'PROJ-10',
          title: 'Retry backoff audit',
          url: 'https://tracker.example.com/browse/PROJ-10',
          status: 'Open',
          updatedAt: '2026-11-01',
        },
        evidenceQuote: 'Audit retry backoff behavior and confirm rollout',
        rationale: 'Matches retry backoff action item',
        utteranceIds: ['u004'],
      },
      {
        cueId: 'cue-2',
        relation: 'contradicts_prior',
        target: {
          source: 'vault',
          id: 'RFC-007',
          title: 'Keep legacy CSV export through Q4',
          url: null,
          status: null,
          updatedAt: null,
        },
        evidenceQuote: 'Keep legacy CSV export enabled through Q4.',
        rationale: 'Current decision deprecates CSV export immediately.',
        utteranceIds: ['u002'],
      },
    ],
    possibleRelated: [],
  };
  await client.notify(acp.methods.client.session.update, {
    sessionId: params.sessionId,
    update: {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: JSON.stringify(payload) },
    },
  });
  return { stopReason: 'end_turn' };
});

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
const conn = app.connect(stream);
await conn.closed;
`;
  await fsp.writeFile(filePath, script, 'utf8');
}

function buildParentNote({
  sessionId,
  title = 'Weekly Architecture Sync',
  notesBody = '- \n',
  includeMinutesEmbed = true,
} = {}) {
  return [
    '---',
    'type: meeting',
    `title: ${JSON.stringify(title)}`,
    'date: 2026-11-10',
    `session_id: ${sessionId}`,
    `transcript: "[[Meetings/_artifacts/${sessionId}-transcript]]"`,
    `summary: "[[Meetings/_artifacts/${sessionId}-summary]]"`,
    ...(includeMinutesEmbed ? [`minutes: "[[Meetings/_artifacts/${sessionId}-minutes]]"`] : []),
    '---',
    '',
    '## Notes',
    notesBody.trimEnd(),
    '',
    '## Summary',
    `![[Meetings/_artifacts/${sessionId}-summary]]`,
    '',
    ...(includeMinutesEmbed
      ? ['> [!note]- Detailed Minutes', `> ![[Meetings/_artifacts/${sessionId}-minutes]]`, '']
      : []),
    '> [!abstract]- Raw Transcript',
    `> ![[Meetings/_artifacts/${sessionId}-transcript]]`,
    '',
  ].join('\n');
}

test('extractUserNotes strips sink/core.mjs empty stub bullets and isolates ## Notes', () => {
  const defaultStubNote = buildParentNote({
    sessionId: 'abc-defg-hij_1794330240000',
    notesBody: '- \n*   \n+ \n- [ ] \n  - []\n',
  });
  assert.equal(extractUserNotes(defaultStubNote), '');

  const noteWithoutNotesSection = [
    '---',
    'type: meeting',
    'session_id: abc_123',
    '---',
    '',
    '## Summary',
    '![[Meetings/_artifacts/abc_123-summary]]',
  ].join('\n');
  assert.equal(extractUserNotes(noteWithoutNotesSection), '');

  const populatedNote = buildParentNote({
    sessionId: 'abc-defg-hij_1794330240000',
    notesBody: '- \n- Check **ACME** latency\n### Follow-ups\n- Confirm FastReq sync\n- [ ] ',
  });
  assert.equal(
    extractUserNotes(populatedNote),
    '- Check **ACME** latency\n### Follow-ups\n- Confirm FastReq sync',
  );
});

test('substance guard skips 2-word transcript + default "-" stub without calling LLM, and allows user notes or --force', async () => {
  await withTempDir(async (tmpDir) => {
    const tinyTranscript = normalizeTranscriptInput({
      sessionId: 'tiny-call_1794330240000',
      meetingCode: 'tiny-call',
      title: 'Quick Check',
      utterances: [{ speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Hello there' }],
    });

    const stubNote = buildParentNote({
      sessionId: tinyTranscript.sessionId,
      notesBody: '- ',
    });

    const assessment = assessTranscriptSubstance({
      transcript: tinyTranscript,
      userNotes: stubNote,
    });
    assert.equal(assessment.sufficient, false);
    assert.equal(assessment.reason, 'insufficient_substance');
    assert.equal(assessment.hasUserNotes, false);

    const { model, summarizeCalls } = makeDualModeLanguageModel();
    const skipped = await generateMeetingSummary({
      transcript: tinyTranscript,
      userNotes: stubNote,
      parentNoteMarkdown: stubNote,
      model,
    });
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.reason, 'insufficient_substance');
    assert.equal(summarizeCalls.length, 0);

    // CLI subprocess check with tiny transcript + default stub
    const tPath = path.join(tmpDir, 'tiny-transcript.json');
    const nPath = path.join(tmpDir, 'tiny-note.md');
    await fsp.writeFile(tPath, JSON.stringify(tinyTranscript), 'utf8');
    await fsp.writeFile(nPath, stubNote, 'utf8');

    const cliRes = await runSubprocess(SUMMARIZE_BIN, [
      '--in',
      tPath,
      '--notes-file',
      nPath,
    ]);
    assert.equal(cliRes.code, 0);
    const cliJson = JSON.parse(cliRes.stdout);
    assert.equal(cliJson.skipped, true);
    assert.equal(cliJson.reason, 'insufficient_substance');

    // Real user notes bypass substance guard
    const realNotes = buildParentNote({
      sessionId: tinyTranscript.sessionId,
      notesBody: '- Discussed **deadline** shift to Tuesday',
    });
    const withNotes = await generateMeetingSummary({
      transcript: tinyTranscript,
      userNotes: realNotes,
      parentNoteMarkdown: realNotes,
      model,
    });
    assert.equal(withNotes.skipped, false);
    assert.equal(summarizeCalls.length, 1);

    // --force bypasses substance guard
    const forced = await generateMeetingSummary({
      transcript: tinyTranscript,
      userNotes: stubNote,
      parentNoteMarkdown: stubNote,
      force: true,
      model,
    });
    assert.equal(forced.skipped, false);
    assert.equal(summarizeCalls.length, 2);

    // Substance skip writes terminal SUMMARY_TOO_BRIEF stub when -summary.md is missing/empty/placeholder
    const artifactsDir = path.join(tmpDir, 'Meetings', '_artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    const stubSid = 'brief-call_1794330240000';
    const stubSummaryPath = path.join(artifactsDir, `${stubSid}-summary.md`);
    const stubStatePath = path.join(artifactsDir, '.enrich', `${stubSid}.json`);
    await fsp.writeFile(stubSummaryPath, SUMMARY_IN_PROGRESS, 'utf8');

    const stubSkipped = await generateMeetingSummary({
      transcript: { ...tinyTranscript, sessionId: stubSid },
      userNotes: stubNote,
      parentNoteMarkdown: stubNote,
      artifactsDir,
      summaryPath: stubSummaryPath,
      enrichStatePath: stubStatePath,
      model,
    });
    assert.equal(stubSkipped.skipped, true);
    assert.equal(stubSkipped.written, true);
    assert.equal(await fsp.readFile(stubSummaryPath, 'utf8'), SUMMARY_TOO_BRIEF);
    const stubState = JSON.parse(await fsp.readFile(stubStatePath, 'utf8'));
    assert.equal(stubState.lastGeneratedSummarySha256, sha256Hex(SUMMARY_TOO_BRIEF));
    assert.equal(classifySummaryFile(SUMMARY_TOO_BRIEF, stubState), 'generated');
    assert.equal(classifySummaryFile(SUMMARY_TOO_BRIEF, null), 'generated');
    assert.equal(
      await isSessionMissingOutput({
        artifactsDir,
        sessionId: stubSid,
        activeStages: ['summarize'],
      }),
      false,
    );
  });
});

test('meeting-summarize strips preamble/fences, normalizes terms, validates ^u###, weaves links.v1, and adds plain wikilink footer for legacy notes', async () => {
  await withTempDir(async (tmpDir) => {
    const obsidianRoot = tmpDir;
    const meetingsDir = path.join(tmpDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    await fsp.mkdir(path.join(tmpDir, '.obsidian'), { recursive: true });

    const sessionId = 'abc-defg-hij_1794330240000';
    const transcript = normalizeTranscriptInput(makeSubstantialTranscript(sessionId));

    const links = {
      schemaVersion: 'links.v1',
      sessionId,
      agent: 'mock-acp',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'contradicts_prior',
          target: {
            source: 'vault',
            id: 'RFC-007',
            title: 'Legacy CSV Retention',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Keep CSV through Q4',
          rationale: 'Deprecating CSV contradicts RFC-007.',
          utteranceIds: ['u002'],
        },
        {
          cueId: null,
          relation: 'duplicate_issue',
          target: {
            source: 'jira',
            id: 'PROJ-10',
            title: 'Retry backoff audit',
            url: 'https://tracker.example.com/browse/PROJ-10',
            status: 'Open',
            updatedAt: null,
          },
          evidenceQuote: 'Audit retry backoff behavior',
          rationale: 'Matches follow-up action item.',
          utteranceIds: ['u004'],
        },
      ],
      possibleRelated: [],
      trace: { steps: 1, toolCalls: 1, rejectedCount: 0, durationMs: 12 },
    };

    const legacyNote = buildParentNote({
      sessionId,
      notesBody: '- Focus on **telemetry migration**',
      includeMinutesEmbed: false,
    });

    const { model, summarizeCalls } = makeDualModeLanguageModel({
      onSummarize: () =>
        [
          'Here is the summary:',
          '```markdown',
          '### Summary',
          'Alex Rivera and Sam Lee finalized the ack me telemetry plan ([14:50 ^u001], [14:55 ^u999]).',
          '',
          '### Action Items',
          '- [ ] Sam Lee: Confirm retry backoff items and fast wreck sync ([14:51 ^u004]).',
          '',
          '### Key Topics',
          '#### Telemetry Plan',
          '- Replaced legacy export ([[wrong#^u999|15:99]], ^u002).',
          '```',
        ].join('\n'),
    });

    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    const res = await generateMeetingSummary({
      transcript,
      links,
      confusionPairs: [
        { heard: 'ack me', canonical: 'ACME', note: null, updatedAt: null },
        { heard: 'fast wreck', canonical: 'FastReq', note: null, updatedAt: null },
      ],
      userNotes: legacyNote,
      parentNoteMarkdown: legacyNote,
      preset: 'review',
      instructions: 'Be concise and highlight risks.',
      obsidianRoot,
      artifactsDir,
      summaryPath,
      model,
    });

    assert.equal(res.skipped, false);
    assert.equal(res.written, true);
    assert.equal(summarizeCalls.length, 1);

    // Check prompt carried preset, instructions, and ## Notes emphasis
    const promptBody = JSON.stringify(summarizeCalls[0].prompt);
    assert.match(promptBody, /Preset \(review\)/);
    assert.match(promptBody, /Be concise and highlight risks/);
    assert.match(promptBody, /telemetry migration/);

    // Check postprocessed markdown
    assert.ok(res.markdown.startsWith('### Summary'));
    assert.ok(!res.markdown.includes('Here is the summary:'));
    assert.ok(!res.markdown.includes('```'));
    assert.ok(res.markdown.includes('ACME'));
    assert.ok(!res.markdown.includes('ack me'));
    assert.ok(res.markdown.includes('FastReq'));
    assert.ok(!res.markdown.includes('fast wreck'));

    // Valid ^u001, ^u002, ^u004 converted to vault-relative Obsidian wikilinks; u999 stripped!
    assert.ok(
      res.markdown.includes(`[[Meetings/_artifacts/${sessionId}-transcript#^u001|14:50]]`),
    );
    assert.ok(
      res.markdown.includes(`[[Meetings/_artifacts/${sessionId}-transcript#^u002|14:50:30]]`),
    );
    assert.ok(!res.markdown.includes('u999'));
    assert.deepEqual(res.meta.droppedCitations, ['u999']);

    // links.v1 safety-net weaving
    assert.match(res.markdown, /> \[!warning\] Contradicts Prior Decision: RFC-007/);
    assert.match(res.markdown, /- \[ \] Sam Lee:.*\[PROJ-10\]\(https:\/\/tracker\.example\.com\/browse\/PROJ-10\)/);
    assert.match(res.markdown, /### Related Context/);

    // Plain wikilink footer for legacy parent note (NOT ![[...]])
    assert.ok(
      res.markdown.includes(`[[Meetings/_artifacts/${sessionId}-minutes|Detailed Minutes]]`),
    );
    assert.ok(
      !res.markdown.includes(`![[Meetings/_artifacts/${sessionId}-minutes`),
    );

    // Modern parent note with ![[...-minutes]] should NOT add duplicate footer
    const modernNote = buildParentNote({
      sessionId,
      notesBody: '- Focus on **telemetry migration**',
      includeMinutesEmbed: true,
    });
    const postModern = postprocessSummaryMarkdown('### Summary\nDone ([14:50 ^u001]).', {
      transcript,
      obsidianRoot,
      artifactsDir,
      parentNoteMarkdown: modernNote,
      minutesLinkTarget: `Meetings/_artifacts/${sessionId}-minutes`,
      sessionId,
    });
    assert.ok(!postModern.markdown.includes('Detailed Minutes'));

    // stripPreambleAndFences normalizes # / ## without truncating ## Summary before ### Decisions
    const normalizedH2 = stripPreambleAndFences(
      'Sure, here is the summary:\n## Summary\nAgreed on plan.\n### Decisions\n- Ship v2',
    );
    assert.equal(
      normalizedH2,
      '### Summary\nAgreed on plan.\n#### Decisions\n- Ship v2',
    );
    const normalizedH1 = stripPreambleAndFences('# Overview\n## Details\nText');
    assert.equal(normalizedH1, '### Overview\n#### Details\nText');

    // formatLinkTargetDisplay / weaveLinksSafetyNet neutralizes unsafe URLs
    const unsafePost = postprocessSummaryMarkdown('### Summary\nDone ([14:50 ^u001]).', {
      transcript,
      links: {
        schemaVersion: 'links.v1',
        sessionId,
        agent: 'mock',
        cues: [],
        verified: [
          {
            cueId: null,
            relation: 'background_spec',
            target: {
              source: 'vault',
              id: 'EvilNote',
              title: 'Unsafe URL test',
              url: 'javascript:alert(1)',
              status: null,
              updatedAt: null,
            },
            evidenceQuote: 'quote',
            rationale: 'rationale',
            utteranceIds: ['u001'],
          },
        ],
        possibleRelated: [],
        trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
      },
    });
    assert.ok(!unsafePost.markdown.includes('javascript:'));
    assert.ok(unsafePost.markdown.includes('EvilNote'));
  });
});

test('detached-safe user-edit revision guard stages USER_EDITED_SUMMARY and archives on --allow-overwrite-edited', async () => {
  await withTempDir(async (tmpDir) => {
    const artifactsDir = path.join(tmpDir, 'Meetings', '_artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    const sessionId = 'guard-call_1794330240000';
    const transcript = normalizeTranscriptInput(makeSubstantialTranscript(sessionId));
    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    const enrichStatePath = path.join(artifactsDir, '.enrich', `${sessionId}.json`);

    // 1. Overwrites SUMMARY_IN_PROGRESS without creating revisions/
    await fsp.writeFile(summaryPath, SUMMARY_IN_PROGRESS, 'utf8');
    const { model } = makeDualModeLanguageModel();
    const first = await generateMeetingSummary({
      transcript,
      artifactsDir,
      summaryPath,
      enrichStatePath,
      model,
    });
    assert.equal(first.written, true);
    assert.equal(first.guard.archivedRevisionPath, null);
    const state1 = JSON.parse(await fsp.readFile(enrichStatePath, 'utf8'));
    assert.equal(state1.lastGeneratedSummarySha256, sha256Hex(first.markdown));

    // 2. Overwrites SUMMARY_NO_HOOK when reset to placeholder
    await fsp.writeFile(summaryPath, SUMMARY_NO_HOOK, 'utf8');
    const second = await generateMeetingSummary({
      transcript,
      artifactsDir,
      summaryPath,
      enrichStatePath,
      model,
    });
    assert.equal(second.written, true);
    assert.equal(second.guard.archivedRevisionPath, null);

    // 3. Human edits -summary.md -> stages candidate without overwriting
    const humanEdit = '### Summary\nMy manual meeting notes.\n';
    await fsp.writeFile(summaryPath, humanEdit, 'utf8');

    const blocked = await generateMeetingSummary({
      transcript,
      artifactsDir,
      summaryPath,
      enrichStatePath,
      model,
    });
    assert.equal(blocked.written, false);
    assert.equal(blocked.needsConfirmation, true);
    assert.equal(blocked.errorCode, 'USER_EDITED_SUMMARY');
    assert.equal(await fsp.readFile(summaryPath, 'utf8'), humanEdit);

    const candidateContent = await fsp.readFile(blocked.guard.candidateSummaryPath, 'utf8');
    assert.ok(candidateContent.startsWith('### Summary'));
    const blockedState = JSON.parse(await fsp.readFile(enrichStatePath, 'utf8'));
    assert.equal(blockedState.status, 'needs_confirmation');
    assert.equal(blockedState.errorCode, 'USER_EDITED_SUMMARY');
    assert.equal(blockedState.candidateSummaryPath, blocked.guard.candidateSummaryPath);

    // 4. Promote candidate via CLI --promote-candidate -> archives humanEdit & promotes atomically
    const stdout = makeCaptureStream();
    const stderr = makeCaptureStream();
    const exitCode = await runMeetingSummarizeCli(
      [
        '--session',
        sessionId,
        '--out-md',
        summaryPath,
        '--promote-candidate',
        '--json',
      ],
      { stdout: stdout.stream, stderr: stderr.stream },
    );
    assert.equal(exitCode, 0);
    const promotedJson = JSON.parse(stdout.read());
    assert.equal(promotedJson.promoted, true);
    assert.equal(promotedJson.written, true);
    assert.ok(promotedJson.archivedRevisionPath);
    assert.equal(await fsp.readFile(promotedJson.archivedRevisionPath, 'utf8'), humanEdit);
    assert.equal(await fsp.readFile(summaryPath, 'utf8'), candidateContent);
    await assert.rejects(() => fsp.access(blocked.guard.candidateSummaryPath));

    const finalState = JSON.parse(await fsp.readFile(enrichStatePath, 'utf8'));
    assert.equal(finalState.status, 'done');
    assert.equal(finalState.errorCode, null);
    assert.equal(finalState.lastGeneratedSummarySha256, sha256Hex(candidateContent));
  });
});

test('meeting-enrich DAG: full pipeline -> cached Re-summarize -> ## Notes invalidates link/summarize only -> rejoin widens to minutes', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = tmpDir;
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const sessionId = 'abc-defg-hij_1794330240000';
    const transcriptJsonPath = path.join(artifactsDir, `${sessionId}-transcript.json`);
    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    const notePath = path.join(meetingsDir, `2026-11-10 1450 Weekly Sync.md`);
    const eventsFile = path.join(tmpDir, 'events.json');
    const mockAcpPath = path.join(tmpDir, 'mock-acp-linker.mjs');

    await writeMockAcpLinkerScript(mockAcpPath);
    await fsp.writeFile(
      eventsFile,
      JSON.stringify([
        {
          id: 'evt-1',
          summary: 'Weekly Architecture Sync',
          hangoutLink: 'https://meet.google.com/abc-defg-hij',
          start: { dateTime: '2026-11-10T17:00:00Z' },
          end: { dateTime: '2026-11-10T18:00:00Z' },
          organizer: { displayName: 'Alex Rivera', email: 'alex@example.com' },
          attendees: [
            { displayName: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
            { displayName: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted', self: false },
          ],
        },
      ]),
      'utf8',
    );

    const transcript = makeSubstantialTranscript(sessionId);
    await fsp.writeFile(transcriptJsonPath, JSON.stringify(transcript, null, 2), 'utf8');
    await fsp.writeFile(
      notePath,
      buildParentNote({ sessionId, notesBody: '- Check **ACME** rollout' }),
      'utf8',
    );
    await fsp.writeFile(summaryPath, SUMMARY_IN_PROGRESS, 'utf8');

    const { model, minuteCalls, summarizeCalls } = makeDualModeLanguageModel();
    const configPath = path.join(tmpDir, 'enrich-config.json');
    await fsp.writeFile(
      configPath,
      JSON.stringify({
        vaultDir,
        glossary: {
          confusionPairsPath: path.join(tmpDir, 'confusion-pairs.json'),
          sources: [
            {
              type: 'inline',
              terms: [
                { canonical: 'ACME', definition: 'ACME Telemetry Engine' },
                { canonical: 'FastReq', definition: 'Traceability system' },
              ],
            },
          ],
        },
        link: {
          acpCommand: `${process.execPath} ${mockAcpPath}`,
          timeoutMs: 15000,
        },
      }),
      'utf8',
    );

    const progressHistory = [];
    const activeModelsSeen = [];
    // 1. Full pipeline run
    const run1 = await runSessionEnrich({
      sessionId,
      vaultDir,
      eventsFile,
      configPath,
      model,
      onProgress: (ev) => {
        progressHistory.push(`${ev.status}:${ev.stage}`);
        if (ev.activeModel) {
          activeModelsSeen.push(`${ev.stage}:${ev.activeModel}`);
        }
      },
    });

    assert.equal(run1.status, 'done');
    assert.equal(minuteCalls.length, 1);
    assert.equal(summarizeCalls.length, 1);
    assert.equal(run1.stages.calendar.matched, true);
    assert.ok(run1.stages.glossary.matchCount >= 2);
    assert.equal(run1.stages.link.verifiedCount, 2);
    assert.ok(progressHistory.some((p) => p.startsWith('running:minutes')));
    assert.ok(progressHistory.some((p) => p.startsWith('running:link')));
    assert.ok(progressHistory.some((p) => p.startsWith('done:done')));
    assert.ok(activeModelsSeen.some((m) => m.startsWith('minutes:')));
    assert.ok(activeModelsSeen.some((m) => m.startsWith('summarize:')));

    const enrichStateAfterRun1 = JSON.parse(
      await fsp.readFile(path.join(artifactsDir, '.enrich', `${sessionId}.json`), 'utf8'),
    );
    assert.equal(enrichStateAfterRun1.activeModel, null);

    // Single-writer invariant: .state.json MUST NOT be created by meeting-enrich!
    await assert.rejects(() => fsp.access(path.join(artifactsDir, '.state.json')));

    const summaryAfterRun1 = await fsp.readFile(summaryPath, 'utf8');
    assert.match(summaryAfterRun1, /Contradicts Prior Decision: RFC-007/);
    assert.match(summaryAfterRun1, /PROJ-10/);

    // 2. Cached Stage-2 Re-summarize (Fast) with --preset standup skips Stage 1
    const t0 = Date.now();
    const run2 = await runSessionEnrich({
      sessionId,
      vaultDir,
      stages: ['summarize'],
      preset: 'standup',
      configPath,
      model,
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(run2.status, 'done');
    assert.equal(run2.widenedFrom, null);
    assert.equal(minuteCalls.length, 1); // Stage 1 NOT re-run!
    assert.equal(summarizeCalls.length, 2);
    assert.ok(elapsedMs < 2000, `Expected fast Stage 2 re-summarize, took ${elapsedMs}ms`);

    // 3. Editing ## Notes invalidates link + summarize ONLY while keeping minutes cached
    await fsp.writeFile(
      notePath,
      buildParentNote({ sessionId, notesBody: '- Check **ACME** rollout\n- Added manual question on latency' }),
      'utf8',
    );
    const run3 = await runSessionEnrich({
      sessionId,
      vaultDir,
      eventsFile,
      preset: 'standup',
      configPath,
      model,
    });
    assert.equal(run3.status, 'done');
    assert.equal(run3.stages.calendar.status, 'cached');
    assert.equal(run3.stages.glossary.status, 'cached');
    assert.equal(run3.stages.minutes.status, 'cached');
    assert.equal(run3.stages.link.status, 'done');
    assert.equal(run3.stages.summarize.status, 'done');
    assert.equal(minuteCalls.length, 1); // Still cached!
    assert.equal(summarizeCalls.length, 3);

    // 4. Call rejoin: append new utterance -> stages=summarize auto-widens to glossary,minutes,summarize!
    const rejoined = {
      ...transcript,
      utterances: [
        ...transcript.utterances,
        {
          speaker: 'Alex Rivera',
          timestamp: '15:02:00',
          text: 'Rejoining quickly: let us also schedule the dry run for Tuesday morning.',
        },
      ],
    };
    await fsp.writeFile(transcriptJsonPath, JSON.stringify(rejoined, null, 2), 'utf8');

    const run4 = await runSessionEnrich({
      sessionId,
      vaultDir,
      stages: ['summarize'],
      preset: 'standup',
      configPath,
      model,
    });
    assert.equal(run4.status, 'done');
    assert.deepEqual(run4.widenedFrom, ['summarize']);
    assert.equal(run4.widenedReason, 'transcript_changed');
    assert.deepEqual(run4.activeStages, ['glossary', 'minutes', 'summarize']);
    assert.equal(minuteCalls.length, 2); // Auto-rerun Stage 1!
    assert.equal(summarizeCalls.length, 4);

    // Also verify planSessionStages directly for minutes_missing widening
    const missingPlan = planSessionStages({
      requestedStages: ['summarize'],
      cachedMinutes: null,
      currentTranscriptSha: 'abc',
    });
    assert.deepEqual(missingPlan.activeStages, ['glossary', 'minutes', 'summarize']);
    assert.equal(missingPlan.widenedReason, 'minutes_missing');
  });
});

test('meeting-enrich CLI --from-env bridges MEET_* and MEET_ENRICH_* and batch supports --missing-only, --dry-run, --limit, --concurrency', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = tmpDir;
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const s1 = 'call-one_1794330100000';
    const s2 = 'call-two_1794330200000';
    const s3 = 'call-three_1794330300000';

    for (const [sid, startTime] of [
      [s1, 1794330100000],
      [s2, 1794330200000],
      [s3, 1794330300000],
    ]) {
      const t = { ...makeSubstantialTranscript(sid), startTime };
      await fsp.writeFile(
        path.join(artifactsDir, `${sid}-transcript.json`),
        JSON.stringify(t, null, 2),
        'utf8',
      );
      await fsp.writeFile(
        path.join(meetingsDir, `2026-11-10 ${sid}.md`),
        buildParentNote({ sessionId: sid, notesBody: '- ' }),
        'utf8',
      );
    }

    // s1 already has a real summary; s2 has SUMMARY_NO_HOOK placeholder; s3 has no summary file
    await fsp.writeFile(path.join(artifactsDir, `${s1}-summary.md`), '### Summary\nAlready done.\n', 'utf8');
    await fsp.writeFile(path.join(artifactsDir, `${s2}-summary.md`), SUMMARY_NO_HOOK, 'utf8');

    const configPath = path.join(tmpDir, 'config.json');
    await fsp.writeFile(configPath, JSON.stringify({ vaultDir }), 'utf8');

    // 1. --from-env test on s3 via meeting-enrich CLI
    const { model, minuteCalls, summarizeCalls } = makeDualModeLanguageModel();
    const out1 = makeCaptureStream();
    const err1 = makeCaptureStream();
    const code1 = await runMeetingEnrichCli(['run', '--from-env', '--json'], {
      stdout: out1.stream,
      stderr: err1.stream,
      model,
      env: {
        ...process.env,
        MEETING_ENRICH_CONFIG: configPath,
        MEET_SESSION_ID: s3,
        MEET_VAULT_DIR: vaultDir,
        MEET_OBSIDIAN_ROOT: vaultDir,
        MEET_NOTE_PATH: path.join(meetingsDir, `2026-11-10 ${s3}.md`),
        MEET_TRANSCRIPT_JSON_PATH: path.join(artifactsDir, `${s3}-transcript.json`),
        MEET_SUMMARY_PATH: path.join(artifactsDir, `${s3}-summary.md`),
        MEET_ENRICH_STAGES: 'glossary,minutes,summarize',
        MEET_ENRICH_PRESET: '1on1',
        MEET_ENRICH_INSTRUCTIONS: 'Emphasize alignment',
        MEET_ENRICH_CHATTER: 'omit',
        MEET_ENRICH_NO_LINK: '1',
      },
    });
    assert.equal(code1, 0);
    const res1 = JSON.parse(out1.read());
    assert.equal(res1.sessionId, s3);
    assert.equal(res1.status, 'done');
    assert.equal(minuteCalls.length, 1);
    assert.equal(summarizeCalls.length, 1);
    assert.match(JSON.stringify(summarizeCalls[0].prompt), /Preset \(1on1\)/);
    assert.match(JSON.stringify(summarizeCalls[0].prompt), /Emphasize alignment/);

    // 2. batch --missing-only --dry-run (should select only s2 now, since s1 & s3 have real summaries!)
    const dryOut = makeCaptureStream();
    const dryErr = makeCaptureStream();
    const dryCode = await runMeetingEnrichCli(
      [
        'batch',
        '--vault-dir',
        vaultDir,
        '--missing-only',
        '--no-link',
        '--dry-run',
        '--json',
        '--config',
        configPath,
      ],
      { stdout: dryOut.stream, stderr: dryErr.stream, model },
    );
    assert.equal(dryCode, 0);
    const dryReport = JSON.parse(dryOut.read());
    assert.equal(dryReport.totalDiscovered, 3);
    assert.equal(dryReport.selected, 1);
    assert.equal(dryReport.results[0].sessionId, s2);
    assert.equal(dryReport.results[0].status, 'dry_run');

    // 3. batch --missing-only --concurrency 2 --limit 1 (runs s2)
    const batchRes = await runBatchEnrich({
      vaultDir,
      missingOnly: true,
      stages: ['glossary', 'minutes', 'summarize'],
      noLink: true,
      limit: 1,
      concurrency: 2,
      configPath,
      model,
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.processed, 1);
    assert.equal(batchRes.counts.done, 1);
    assert.equal(batchRes.results[0].sessionId, s2);

    // Ensure .state.json was NEVER created by batch
    await assert.rejects(() => fsp.access(path.join(artifactsDir, '.state.json')));

    // 4. Verify real CLI subprocess --help works cleanly
    const helpRes = await runSubprocess(ENRICH_BIN, ['--help']);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /meeting-enrich/);
  });
});

test('meeting-enrich batch and run --session inherit vaultDir from sinkConfigPath when config.vaultDir is empty, and --vault-dir overrides it', async () => {
  await withTempDir(async (tmpDir) => {
    const fakeHome = path.join(tmpDir, 'home');
    const enrichCfgDir = path.join(fakeHome, '.config', 'meeting-enrich');
    const sinkCfgDir = path.join(fakeHome, '.config', 'meet-sink');
    await fsp.mkdir(enrichCfgDir, { recursive: true });
    await fsp.mkdir(sinkCfgDir, { recursive: true });

    const sinkVaultRel = '~/SinkVault';
    const sinkVaultAbs = path.join(fakeHome, 'SinkVault');
    const sinkMeetingsDir = path.join(sinkVaultAbs, 'Work', 'Meetings');
    const sinkArtifactsDir = path.join(sinkMeetingsDir, '_artifacts');
    await fsp.mkdir(path.join(sinkVaultAbs, '.obsidian'), { recursive: true });
    await fsp.mkdir(sinkArtifactsDir, { recursive: true });

    const overrideVaultAbs = path.join(tmpDir, 'OverrideVault');
    const overrideMeetingsDir = path.join(overrideVaultAbs, 'Meetings');
    const overrideArtifactsDir = path.join(overrideMeetingsDir, '_artifacts');
    await fsp.mkdir(path.join(overrideVaultAbs, '.obsidian'), { recursive: true });
    await fsp.mkdir(overrideArtifactsDir, { recursive: true });

    const sSink = 'sink-call_1794330400000';
    const sOverride = 'override-call_1794330500000';

    await fsp.writeFile(
      path.join(sinkArtifactsDir, `${sSink}-transcript.json`),
      JSON.stringify(makeSubstantialTranscript(sSink), null, 2),
      'utf8',
    );
    await fsp.writeFile(
      path.join(sinkMeetingsDir, `2026-11-10 ${sSink}.md`),
      buildParentNote({ sessionId: sSink, notesBody: '- ' }),
      'utf8',
    );

    await fsp.writeFile(
      path.join(overrideArtifactsDir, `${sOverride}-transcript.json`),
      JSON.stringify(makeSubstantialTranscript(sOverride), null, 2),
      'utf8',
    );
    await fsp.writeFile(
      path.join(overrideMeetingsDir, `2026-11-10 ${sOverride}.md`),
      buildParentNote({ sessionId: sOverride, notesBody: '- ' }),
      'utf8',
    );

    const sinkConfigPath = path.join(sinkCfgDir, 'config.json');
    await fsp.writeFile(
      sinkConfigPath,
      JSON.stringify({
        vaultDir: sinkVaultRel,
        meetingsSubdir: 'Work/Meetings',
        artifactsSubdir: 'Work/Meetings/_artifacts',
      }),
      'utf8',
    );
    const enrichConfigPath = path.join(enrichCfgDir, 'config.json');
    await fsp.writeFile(
      enrichConfigPath,
      JSON.stringify({
        vaultDir: '',
        sinkConfigPath,
      }),
      'utf8',
    );

    // 1. Subprocess CLI `batch --missing-only --dry-run --json` without --vault-dir inherits from sinkConfigPath
    const batchSubRes = await runSubprocess(
      ENRICH_BIN,
      ['batch', '--missing-only', '--dry-run', '--json'],
      { env: { HOME: fakeHome } },
    );
    assert.equal(batchSubRes.code, 0, batchSubRes.stderr);
    const batchSubJson = JSON.parse(batchSubRes.stdout);
    assert.equal(batchSubJson.vaultDir, sinkVaultAbs);
    assert.equal(batchSubJson.artifactsDir, sinkArtifactsDir);
    assert.equal(batchSubJson.totalDiscovered, 1);
    assert.equal(batchSubJson.selected, 1);
    assert.equal(batchSubJson.results[0].sessionId, sSink);
    assert.equal(batchSubJson.results[0].status, 'dry_run');

    // 2. Subprocess CLI `run --session <id> --dry-run --json` without --vault-dir inherits from sinkConfigPath
    const runSubRes = await runSubprocess(
      ENRICH_BIN,
      ['run', '--session', sSink, '--dry-run', '--json'],
      { env: { HOME: fakeHome } },
    );
    assert.equal(runSubRes.code, 0, runSubRes.stderr);
    const runSubJson = JSON.parse(runSubRes.stdout);
    assert.equal(runSubJson.sessionId, sSink);
    assert.equal(runSubJson.status, 'dry_run');
    assert.equal(runSubJson.paths.vaultDir, sinkVaultAbs);
    assert.equal(runSubJson.paths.artifactsDir, sinkArtifactsDir);
    assert.equal(runSubJson.paths.meetingsDir, sinkMeetingsDir);

    // 3. Explicit --vault-dir CLI flag takes precedence over sinkConfigPath
    const overrideOut = makeCaptureStream();
    const overrideErr = makeCaptureStream();
    const { model } = makeDualModeLanguageModel();
    const overrideCode = await runMeetingEnrichCli(
      [
        'batch',
        '--vault-dir',
        overrideVaultAbs,
        '--missing-only',
        '--dry-run',
        '--json',
        '--config',
        enrichConfigPath,
      ],
      { stdout: overrideOut.stream, stderr: overrideErr.stream, model },
    );
    assert.equal(overrideCode, 0);
    const overrideJson = JSON.parse(overrideOut.read());
    assert.equal(overrideJson.vaultDir, overrideVaultAbs);
    assert.equal(overrideJson.artifactsDir, overrideArtifactsDir);
    assert.equal(overrideJson.totalDiscovered, 1);
    assert.equal(overrideJson.results[0].sessionId, sOverride);
  });
});

test('apple:system Stage 2 prompt caps total <= 8500 chars, userNotes <= 1500 chars, and omits Transcript Utterances when verified minutes exist', async () => {
  const { buildSummarizeSystemPrompt, buildSummarizeUserPrompt, parseNoteEmphasis } = await import(
    '../src/summarize/index.mjs'
  );
  const longNotes = 'Note detail line.\n'.repeat(250);
  const noteEmphasis = parseNoteEmphasis(longNotes);
  const systemPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    instructions: 'Follow this instruction.\n'.repeat(150),
    noteEmphasis,
    modelSpec: 'apple:system',
  });
  const minutes = {
    schemaVersion: 'minutes.v1',
    sessionId: 'abc-defg-hij_1794330240000',
    title: 'Apple Budget Test',
    transcriptUtterancesSha256: 'a'.repeat(64),
    model: 'apple:system',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera'],
    sections: [
      {
        heading: 'Decisions',
        items: [
          {
            id: 'm1',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Use strict prompt budgets.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
        ],
      },
    ],
    unclearSpans: [],
  };
  const transcript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1794330240000',
    utterances: Array.from({ length: 40 }, (_, i) => ({
      speaker: 'Alex Rivera',
      timestamp: '10:00:00',
      text: `Utterance ${i + 1} with lots of detailed context words to pad transcript length.`,
    })),
  });

  const userPrompt = buildSummarizeUserPrompt({
    transcript,
    minutes,
    noteEmphasis,
    modelSpec: 'apple:system',
    systemPromptLength: systemPrompt.length,
  });

  assert.ok(
    systemPrompt.length + userPrompt.length <= 8500,
    `Expected total <= 8500, got ${systemPrompt.length + userPrompt.length}`,
  );
  assert.equal(userPrompt.includes('## Transcript Utterances'), false);
  const notesSection = userPrompt.split('## Structured Minutes')[0];
  assert.ok(notesSection.length <= 1850, `Expected capped userNotes section, got ${notesSection.length}`);
});

test('APICallError from LM Studio surfaces statusCode, url, and error detail in minutes, summarize, runner, .enrich state, and CLI stderr', async () => {
  await withTempDir(async (tmpDir) => {
    const vaultDir = tmpDir;
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const sessionId = 'lm-err_1794330240000';
    const transcript = makeSubstantialTranscript(sessionId);
    const transcriptJsonPath = path.join(artifactsDir, `${sessionId}-transcript.json`);
    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    await fsp.writeFile(transcriptJsonPath, JSON.stringify(transcript, null, 2), 'utf8');
    await fsp.writeFile(summaryPath, SUMMARY_IN_PROGRESS, 'utf8');

    const registry = createMeetingProviderRegistry(
      {
        providers: {
          local: {
            baseURL: 'http://127.0.0.1:1234/v1',
            apiKey: 'secret-api-key-999',
            defaultModel: 'qwen-local',
          },
        },
      },
      {
        fetch: async () =>
          new Response(
            JSON.stringify({ error: "'response_format.json_schema' must be an object" }),
            {
              status: 400,
              statusText: 'Bad Request',
              headers: { 'content-type': 'application/json' },
            },
          ),
      },
    );

    const normalized = normalizeTranscriptInput(transcript);

    // 1. generateMeetingMinutes surfaces detailed HTTP 400 error instead of bare "Bad Request"
    await assert.rejects(
      () =>
        generateMeetingMinutes({
          transcript: normalized,
          registry,
          modelSpec: 'local:default',
        }),
      (err) => {
        assert.match(
          err.message,
          /HTTP 400 \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): 'response_format\.json_schema' must be an object/,
        );
        assert.ok(!err.message.includes('secret-api-key-999'));
        assert.equal(
          formatEnrichError(err),
          err.message,
          'formatEnrichError should be idempotent on wrapped errors',
        );
        return true;
      },
    );

    // 2. generateMeetingSummary surfaces detailed HTTP 400 error instead of bare "Bad Request"
    await assert.rejects(
      () =>
        generateMeetingSummary({
          transcript: normalized,
          registry,
          modelSpec: 'local:default',
        }),
      (err) => {
        assert.match(
          err.message,
          /HTTP 400 \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): 'response_format\.json_schema' must be an object/,
        );
        assert.ok(!err.message.includes('secret-api-key-999'));
        return true;
      },
    );

    // 3. runMeetingEnrichCli / runSessionEnrich records detailed error in .enrich/<sessionId>.json & stderr
    const configPath = path.join(tmpDir, 'config.json');
    await fsp.writeFile(configPath, JSON.stringify({ vaultDir }), 'utf8');

    const cliOut = makeCaptureStream();
    const cliErr = makeCaptureStream();
    await assert.rejects(
      () =>
        runMeetingEnrichCli(
          [
            'run',
            '--session',
            sessionId,
            '--vault-dir',
            vaultDir,
            '--stages',
            'minutes,summarize',
            '--no-link',
            '--config',
            configPath,
          ],
          { stdout: cliOut.stream, stderr: cliErr.stream, registry },
        ),
      (err) => {
        assert.match(
          err.message,
          /HTTP 400 \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): 'response_format\.json_schema' must be an object/,
        );
        return true;
      },
    );

    assert.match(
      cliErr.read(),
      /Stage "minutes" failed:.*HTTP 400 \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): 'response_format\.json_schema' must be an object/,
    );

    const stateOnDisk = JSON.parse(
      await fsp.readFile(path.join(artifactsDir, '.enrich', `${sessionId}.json`), 'utf8'),
    );
    assert.equal(stateOnDisk.status, 'error');
    assert.equal(stateOnDisk.stage, 'minutes');
    assert.match(
      stateOnDisk.error,
      /HTTP 400 \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): 'response_format\.json_schema' must be an object/,
    );
    assert.match(
      stateOnDisk.message,
      /Stage "minutes" failed:.*HTTP 400 \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): 'response_format\.json_schema' must be an object/,
    );
  });
});

test('apple:system Stage 2 prompt scales budget to 17000 at contextSize=8192 and runner surfaces minutes warnings to state and CLI stderr', async () => {
  const { buildSummarizeSystemPrompt, buildSummarizeUserPrompt, resolveAppleMaxPromptChars } = await import(
    '../src/summarize/index.mjs'
  );
  assert.equal(resolveAppleMaxPromptChars(), 8500);
  assert.equal(resolveAppleMaxPromptChars(4096), 8500);
  assert.equal(resolveAppleMaxPromptChars(8192), 17000);

  const systemPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    modelSpec: 'apple:system',
  });
  const bigTranscript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1794330240000',
    utterances: Array.from({ length: 120 }, (_, i) => ({
      speaker: i % 2 === 0 ? 'Alex Rivera' : 'Sam Lee',
      timestamp: `10:${String(i % 60).padStart(2, '0')}:00`,
      text: `Detailed engineering point number ${i + 1} with sufficient context words to exceed 8500 characters easily across utterances.`,
    })),
  });

  const user4096 = buildSummarizeUserPrompt({
    transcript: bigTranscript,
    modelSpec: 'apple:system',
    systemPromptLength: systemPrompt.length,
    contextSize: 4096,
  });
  const user8192 = buildSummarizeUserPrompt({
    transcript: bigTranscript,
    modelSpec: 'apple:system',
    systemPromptLength: systemPrompt.length,
    contextSize: 8192,
  });
  assert.ok(systemPrompt.length + user4096.length <= 8500);
  assert.ok(systemPrompt.length + user8192.length <= 17000);
  assert.ok(
    user8192.length > user4096.length + 1000,
    `Expected larger prompt at 8192 (${user8192.length}) than 4096 (${user4096.length})`,
  );

  // End-to-end runner + CLI stderr warning propagation from minutes single-turn guardrail skip
  await withTempDir(async (tmpDir) => {
    const vaultDir = tmpDir;
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const sessionId = 'warn-call_1794330240000';
    const transcript = {
      sessionId,
      meetingCode: 'warn-call',
      title: 'Warning Propagation Call',
      startTime: 1794330240000,
      utterances: [
        { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'First substantive engineering update on telemetry pipeline.' },
        { speaker: 'Sam Lee', timestamp: '10:01:00', text: 'GUARDRAIL_SINGLE_TURN sensitive line.' },
        { speaker: 'Alex Rivera', timestamp: '10:02:00', text: 'Final action item: Sam Lee will verify deployment by Friday.' },
      ],
    };
    const transcriptJsonPath = path.join(artifactsDir, `${sessionId}-transcript.json`);
    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    const configPath = path.join(tmpDir, 'config.json');
    await fsp.writeFile(transcriptJsonPath, JSON.stringify(transcript, null, 2), 'utf8');
    await fsp.writeFile(summaryPath, SUMMARY_IN_PROGRESS, 'utf8');
    await fsp.writeFile(configPath, JSON.stringify({ vaultDir }), 'utf8');

    const { model } = makeDualModeLanguageModel({
      provider: 'apple',
      modelId: 'system',
      onMinutes: async (callOptions) => {
        const userText = callOptions.prompt
          .filter((m) => m.role !== 'system')
          .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text || '').join('')))
          .join('\n');
        if (userText.includes('GUARDRAIL_SINGLE_TURN')) {
          const err = new Error('apple-fm bridge error (GUARDRAIL_VIOLATION): Guardrail triggered');
          err.code = 'GUARDRAIL_VIOLATION';
          err.finishReason = 'content-filter';
          throw err;
        }
        const primary = userText.split('### PRIMARY TRANSCRIPT TURNS')[1] || '';
        const items = [];
        if (primary.includes('[u001]')) {
          items.push({
            id: 'm1',
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: 'Telemetry pipeline update shared.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: null,
            utteranceIds: ['u001'],
          });
        }
        if (primary.includes('[u003]')) {
          items.push({
            id: 'm2',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Verify deployment by Friday.',
            context: null,
            owner: 'Sam Lee',
            dueText: 'Friday',
            explicitCommitment: false,
            evidenceQuote: null,
            utteranceIds: ['u003'],
          });
        }
        return {
          sections: items.length > 0 ? [{ heading: 'Topics', items }] : [],
          unclearSpans: [],
        };
      },
    });

    const cliOut = makeCaptureStream();
    const cliErr = makeCaptureStream();
    const code = await runMeetingEnrichCli(
      [
        'run',
        '--session',
        sessionId,
        '--vault-dir',
        vaultDir,
        '--stages',
        'minutes,summarize',
        '--minutes-model',
        'apple:system',
        '--summarize-model',
        'apple:system',
        '--no-link',
        '--config',
        configPath,
        '--json',
      ],
      { stdout: cliOut.stream, stderr: cliErr.stream, model },
    );
    assert.equal(code, 0);

    const parsedOut = JSON.parse(cliOut.read());
    assert.equal(parsedOut.status, 'done');
    assert.equal(parsedOut.warnings.length, 1);
    assert.match(parsedOut.warnings[0], /u002/);
    assert.match(parsedOut.warnings[0], /GUARDRAIL_VIOLATION/);
    assert.match(cliErr.read(), /\[minutes\].*Skipped turn u002.*GUARDRAIL_VIOLATION/);

    const stateOnDisk = JSON.parse(
      await fsp.readFile(path.join(artifactsDir, '.enrich', `${sessionId}.json`), 'utf8'),
    );
    assert.equal(stateOnDisk.status, 'done');
    assert.deepEqual(stateOnDisk.warnings, parsedOut.warnings);
  });
});

test('buildSummarizeSystemPrompt uses short [^u001] tags and conditions link weaving rules on links.verified', async () => {
  const { buildSummarizeSystemPrompt, buildSummarizeUserPrompt } = await import(
    '../src/summarize/index.mjs'
  );

  const basePrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    citationStyle: 'obsidian',
    relTranscriptTarget: 'Meetings/_artifacts/abc-defg-hij_1794330240000-transcript',
    hasLinks: false,
    links: null,
  });
  assert.match(basePrompt, /\[\^u001\]/);
  assert.match(basePrompt, /NEVER emit full `\[\[Meetings\/\.\.\.\]\]` wikilinks/);
  assert.doesNotMatch(basePrompt, /contradicts_prior|supersedes_prior|duplicate_issue|blocks|PROJ-10|\(url\)/);

  const backgroundOnlyPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    hasLinks: true,
    links: {
      schemaVersion: 'links.v1',
      sessionId: 'abc-defg-hij_1794330240000',
      agent: 'mock',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'background_spec',
          target: {
            source: 'vault',
            id: 'Meetings/2026-11-01 Architecture Note.md',
            title: 'Architecture Note',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Architecture review',
          rationale: 'Background context.',
          utteranceIds: ['u001'],
        },
      ],
      possibleRelated: [],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
  });
  assert.match(backgroundOnlyPrompt, /Verified Links Weaving Rules/);
  assert.match(backgroundOnlyPrompt, /### Related Context/);
  assert.doesNotMatch(
    backgroundOnlyPrompt,
    /contradicts_prior|supersedes_prior|duplicate_issue|\bblocks\b|PROJ-10|\(url\)/,
  );

  const conflictOnlyPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    hasLinks: true,
    links: {
      schemaVersion: 'links.v1',
      sessionId: 'abc-defg-hij_1794330240000',
      agent: 'mock',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'contradicts_prior',
          target: {
            source: 'vault',
            id: 'Meetings/2026-11-01 Old Decision.md',
            title: 'Old Decision',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Keep legacy path',
          rationale: 'Contradicts prior plan.',
          utteranceIds: ['u001'],
        },
      ],
      possibleRelated: [],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
  });
  assert.match(conflictOnlyPrompt, /contradicts_prior/);
  assert.match(conflictOnlyPrompt, /Contradicts Prior Decision/);
  assert.doesNotMatch(conflictOnlyPrompt, /supersedes_prior|duplicate_issue|\bblocks\b|PROJ-10/);

  const ticketOnlyPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    hasLinks: true,
    links: {
      schemaVersion: 'links.v1',
      sessionId: 'abc-defg-hij_1794330240000',
      agent: 'mock',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'duplicate_issue',
          target: {
            source: 'jira',
            id: 'ENG-42',
            title: 'Follow-up task',
            url: 'https://tracker.example.com/browse/ENG-42',
            status: 'Open',
            updatedAt: null,
          },
          evidenceQuote: 'Track follow-up',
          rationale: 'Matches ticket',
          utteranceIds: ['u001'],
        },
      ],
      possibleRelated: [],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
  });
  assert.match(ticketOnlyPrompt, /duplicate_issue/);
  assert.doesNotMatch(ticketOnlyPrompt, /contradicts_prior|supersedes_prior|PROJ-10|\(url\)/);

  const userPrompt = buildSummarizeUserPrompt({
    transcript: normalizeTranscriptInput(makeSubstantialTranscript()),
    glossary: {
      matches: [
        {
          canonical: 'Standard Terminal Arrival Route',
          abbreviation: 'STAR',
          matchedSpan: 'star',
          definition: 'Arrival procedure',
        },
      ],
    },
    links: {
      schemaVersion: 'links.v1',
      sessionId: 'abc-defg-hij_1794330240000',
      agent: 'mock',
      cues: [
        {
          id: 'cue-term',
          kind: 'unclear_term',
          text: 'fast wreck',
          utteranceIds: ['u003'],
        },
      ],
      verified: [
        {
          cueId: 'cue-term',
          relation: 'resolves_reference',
          target: {
            source: 'glossary',
            id: 'FastReq',
            title: 'FastReq Traceability',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'fast wreck requirements traceability',
          rationale: 'ASR phonetic match for FastReq',
          utteranceIds: ['u003'],
        },
      ],
      possibleRelated: [],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
  });
  assert.match(userPrompt, /Keep compound product and proper names intact/);
  assert.match(userPrompt, /resolves_reference/);
  assert.match(userPrompt, /ASR clarification: "fast wreck" -> \*\*FastReq \(FastReq Traceability\)\*\*/);
});

test('postprocessSummaryMarkdown repairs duplicate checkboxes, nested/multi-ID citations, hallucinated artifacts, and vault .md wikilinks', () => {
  const sessionId = 'abc-defg-hij_1794330240000';
  const transcript = normalizeTranscriptInput(makeSubstantialTranscript(sessionId));
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const rawLlmMarkdown = [
    '### Summary',
    '> [!warning] Contradicts Prior Decision: Fake Prior RFC',
    '> This callout was hallucinated with no contradicts_prior link.',
    '',
    'Nested cite [[wrong#[[wrong#^u001|14:50:00]]] and mangled [[wrong#^^u002, ^u^u003, ^u002, ^u999]].',
    'Multi-bracket [^u001, ^u002, ^u001], bare bracket [u003, u004], and parens (^u001, ^u004, ^u999).',
    'Preserved section wikilink [[Docs/Architecture#Action Items]].',
    '',
    '### Action Items',
    '- [ ] - [ ] Alex Rivera: Review telemetry schema [^u001], [^u001]',
    '- [ ] - [ ] - [ ] Sam Lee: Confirm FastReq sync *(duplicate of [PROJ-10](url))* [^u003]',
    '',
    '### Related Context',
    '- **duplicate_issue** [PROJ-10](url): Hallucinated example leak',
    '- **contradicts_prior** Fake RFC: Hallucinated relation bullet',
  ].join('\n');

  const linksWithVaultMd = {
    schemaVersion: 'links.v1',
    sessionId,
    agent: 'mock',
    cues: [],
    verified: [
      {
        cueId: null,
        relation: 'prior_decision',
        target: {
          source: 'vault',
          id: 'Meetings/2026-11-03 Architecture Sync.md',
          title: '2026-11-03 Architecture Sync',
          url: null,
          status: null,
          updatedAt: null,
        },
        evidenceQuote: 'Telemetry schema agreed earlier',
        rationale: 'Continues prior architecture decision.',
        utteranceIds: ['u001'],
      },
      {
        cueId: null,
        relation: 'background_spec',
        target: {
          source: 'vault',
          id: 'Meetings/_artifacts/prev-call_1794000000000-transcript.md',
          title: '',
          url: null,
          status: null,
          updatedAt: null,
        },
        evidenceQuote: 'Prior call transcript reference',
        rationale: 'Previous transcript context.',
        utteranceIds: ['u002'],
      },
    ],
    possibleRelated: [
      {
        target: {
          source: 'vault',
          id: 'Meetings/2026-10-28 Planning',
          title: 'October Planning',
          url: null,
        },
        rationale: 'Related Q4 planning thread.',
      },
    ],
    trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
  };

  const result = postprocessSummaryMarkdown(rawLlmMarkdown, {
    transcript,
    links: linksWithVaultMd,
    relTranscriptTarget: relTarget,
    sessionId,
  });

  // Duplicate checkboxes collapsed
  assert.doesNotMatch(result.markdown, /-\s+\[\s?\]\s+-\s+\[\s?\]/);
  assert.match(result.markdown, /^- \[ \] Alex Rivera: Review telemetry schema/m);
  assert.match(result.markdown, /^- \[ \] Sam Lee: Confirm FastReq sync/m);

  // Nested/mangled/multi-ID citations cleanly converted, deduplicated, and u999 dropped
  assert.ok(!result.markdown.includes('[[wrong#'));
  assert.ok(!result.markdown.includes('^^u'));
  assert.ok(!result.markdown.includes('^u^u'));
  assert.ok(!result.markdown.includes('u999'));
  assert.deepEqual(result.droppedCitations, ['u999']);
  assert.ok(result.markdown.includes(`Nested cite [[${relTarget}#^u001|14:50]]`));
  assert.ok(
    result.markdown.includes(
      `mangled [[${relTarget}#^u002|14:50:30]], [[${relTarget}#^u003|14:51]].`,
    ),
  );
  assert.ok(
    result.markdown.includes(
      `Multi-bracket [[${relTarget}#^u001|14:50]], [[${relTarget}#^u002|14:50:30]]`,
    ),
  );
  assert.ok(
    result.markdown.includes(
      `bare bracket [[${relTarget}#^u003|14:51]], [[${relTarget}#^u004|14:51:45]]`,
    ),
  );
  assert.ok(
    result.markdown.includes(
      `parens ([[${relTarget}#^u001|14:50]], [[${relTarget}#^u004|14:51:45]]).`,
    ),
  );
  // Adjacent duplicate citation deduped
  assert.ok(
    result.markdown.includes(
      `- [ ] Alex Rivera: Review telemetry schema [[${relTarget}#^u001|14:50]]`,
    ),
  );
  // Normal section wikilink preserved
  assert.ok(result.markdown.includes('[[Docs/Architecture#Action Items]]'));

  // Hallucinated PROJ-10 & unbacked Contradicts Prior Decision stripped
  assert.ok(!result.markdown.includes('PROJ-10'));
  assert.ok(!result.markdown.includes('Contradicts Prior Decision'));
  assert.ok(!result.markdown.includes('Fake Prior RFC'));
  assert.ok(!result.markdown.includes('Fake RFC'));

  // Vault .md / Meetings/ link targets in ### Related Context rendered as clickable wikilinks
  assert.ok(
    result.markdown.includes(
      '- **prior_decision** [[Meetings/2026-11-03 Architecture Sync|2026-11-03 Architecture Sync]]: Continues prior architecture decision.',
    ),
  );
  assert.ok(
    result.markdown.includes(
      '- **background_spec** [[Meetings/_artifacts/prev-call_1794000000000-transcript|Meetings/_artifacts/prev-call_1794000000000-transcript.md]]: Previous transcript context.',
    ),
  );
  assert.ok(
    result.markdown.includes(
      '- *possible* [[Meetings/2026-10-28 Planning|October Planning]]: Related Q4 planning thread.',
    ),
  );

  // Also verify standalone citation mode does not double-wrap [HH:MM ^u###]
  const standaloneResult = postprocessSummaryMarkdown('### Summary\nDone [^u001, ^u002, ^u001].', {
    transcript,
    citationStyle: 'standalone',
    sessionId,
  });
  assert.equal(standaloneResult.markdown, '### Summary\nDone [14:50 ^u001], [14:50:30 ^u002].\n');
});

test('postprocessSummaryMarkdown prevents short-word acronym collisions, normalizes phonetic mishearings concisely, and converts bare citation: u### references', async () => {
  const {
    buildSummarizeSystemPrompt,
    buildSummarizeUserPrompt,
    normalizeSummaryTerminology,
  } = await import('../src/summarize/index.mjs');

  const sessionId = 'abc-defg-hij_1794330240000';
  const transcript = normalizeTranscriptInput(makeSubstantialTranscript(sessionId));
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const glossary = {
    schemaVersion: 'glossary.v1',
    totalIndexed: 5,
    matches: [
      {
        canonical: 'Minimum Allocation Policy',
        abbreviation: 'MAP',
        definition: 'Allocation limit',
        matchedSpan: 'map',
        utteranceIds: ['u001'],
        score: 1,
        matchSource: 'phonetic',
      },
      {
        canonical: 'Static Token Allocation Rule',
        abbreviation: 'STAR',
        definition: 'Token rule',
        matchedSpan: 'star',
        utteranceIds: ['u001'],
        score: 1,
        matchSource: 'phonetic',
      },
      {
        canonical: 'Fast Request Framework',
        abbreviation: 'FastReq',
        definition: 'Request tool',
        matchedSpan: 'fast wreck',
        utteranceIds: ['u002'],
        score: 0.85,
        matchSource: 'phonetic',
      },
      {
        canonical: 'Software Development Kit',
        abbreviation: 'SDK',
        definition: 'Developer toolkit',
        matchedSpan: 'ess dee kay',
        utteranceIds: ['u003'],
        score: 1,
        matchSource: 'initialism',
      },
      {
        canonical: 'ACME',
        abbreviation: 'ACME',
        definition: 'ACME system',
        matchedSpan: 'ACME',
        utteranceIds: ['u001'],
        score: 1,
        matchSource: 'exact',
      },
    ],
  };

  const sysPrompt = buildSummarizeSystemPrompt({ preset: 'auto' });
  assert.match(sysPrompt, /NEVER create `### <file path>` headings/);

  const userPrompt = buildSummarizeUserPrompt({
    transcript,
    glossary,
  });
  assert.ok(!userPrompt.includes('"map" ->'));
  assert.ok(!userPrompt.includes('"star" ->'));
  assert.ok(!userPrompt.includes('"ACME" ->'));
  assert.ok(userPrompt.includes('"fast wreck" -> **Fast Request Framework** (FastReq)'));
  assert.ok(userPrompt.includes('"ess dee kay" -> **Software Development Kit** (SDK)'));

  const normText = normalizeSummaryTerminology(
    'Unable to map Northbridge or North star, check MAP, and inspect fast wreck and ess dee kay (are a / see if / start).',
    {
      glossary: {
        matches: [
          ...glossary.matches,
          { canonical: 'ARRA', matchedSpan: 'are a', matchSource: 'phonetic', utteranceIds: ['u001'], score: 0.9 },
          { canonical: 'CF', matchedSpan: 'see if', matchSource: 'phonetic', utteranceIds: ['u001'], score: 0.9 },
          { canonical: 'STARC', matchedSpan: 'start', matchSource: 'phonetic', utteranceIds: ['u001'], score: 0.9 },
        ],
      },
      confusionPairs: [{ heard: 'MAP', canonical: 'Minimum Allocation Policy' }],
    },
  );
  // Only explicit confusionPairs are regex-replaced; glossary.matches stay prompt-level hints so prose is never corrupted
  assert.equal(
    normText,
    'Unable to map Northbridge or North star, check Minimum Allocation Policy, and inspect fast wreck and ess dee kay (are a / see if / start).',
  );

  const rawBareCitations = [
    '### Summary',
    'Unable to map Northbridge with fast wreck and ess dee kay (citation: u001).',
    'Follow-up agreed (citations: u002, u003) and extra context (u001, u004).',
    'Hallucinated ref (citation: u999) and model u888 and code `citation: u001` and https://example.com/u001.',
  ].join('\n');

  const post = postprocessSummaryMarkdown(rawBareCitations, {
    transcript,
    glossary,
    confusionPairs: [{ heard: 'fast wreck', canonical: 'FastReq' }],
    relTranscriptTarget: relTarget,
    sessionId,
  });

  assert.ok(post.markdown.includes('Unable to map Northbridge with FastReq and ess dee kay'));
  assert.ok(!post.markdown.includes('Minimum Allocation Policy'));
  assert.ok(!post.markdown.includes('Static Token Allocation Rule'));
  assert.ok(post.markdown.includes(`([[${relTarget}#^u001|14:50]])`));
  assert.ok(
    post.markdown.includes(
      `([[${relTarget}#^u002|14:50:30]], [[${relTarget}#^u003|14:51]])`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `([[${relTarget}#^u001|14:50]], [[${relTarget}#^u004|14:51:45]])`,
    ),
  );
  assert.ok(!post.markdown.includes('u999'));
  assert.deepEqual(post.droppedCitations, ['u999']);
  assert.ok(post.markdown.includes('model u888'));
  assert.ok(post.markdown.includes('`citation: u001`'));
  assert.ok(post.markdown.includes('https://example.com/u001'));
});

test('Stage 2 prompt and postprocessor enforce decisionCount===0 gate, banter suppression, - [ ] - [Owner] checkboxes, Related Context vault wikilinks, and chronological citation sorting', async () => {
  const { buildSummarizeSystemPrompt } = await import('../src/summarize/index.mjs');

  const sessionId = 'k-sync_1794330240000';
  const transcript = normalizeTranscriptInput({
    sessionId,
    meetingCode: 'k-sync',
    title: 'K-Sync Planning',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Good morning everyone, nice weekend!' },
      { speaker: 'Sam Lee', timestamp: '10:01:00', text: 'Let us propose migrating ACME batching next week.' },
      { speaker: 'Alex Rivera', timestamp: '10:02:00', text: 'I will test the FastReq adapter before Thursday.' },
      { speaker: 'Sam Lee', timestamp: '10:03:00', text: 'Agreed to revisit ACME batching once metrics arrive.' },
    ],
  });
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const zeroDecisionMinutes = {
    schemaVersion: 'minutes.v1',
    sessionId,
    title: 'K-Sync Planning',
    transcriptUtterancesSha256: 'b'.repeat(64),
    model: 'local:default',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera', 'Sam Lee'],
    sections: [
      {
        heading: 'Asides',
        items: [
          {
            id: 'm0',
            speaker: 'Alex Rivera',
            modality: 'aside',
            text: 'Participants exchanged brief weekend greetings at start.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
        ],
      },
      {
        heading: 'ACME Batching',
        items: [
          {
            id: 'm1',
            speaker: 'Sam Lee',
            modality: 'proposal',
            text: 'Migrate ACME batching next week pending metrics.',
            context: null,
            owner: 'Sam Lee',
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u002', 'u004'],
          },
          {
            id: 'm2',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Test the FastReq adapter before Thursday.',
            context: null,
            owner: 'Alex Rivera',
            dueText: 'Thursday',
            explicitCommitment: true,
            utteranceIds: ['u003'],
          },
        ],
      },
    ],
    unclearSpans: [],
  };

  // 1. Prompt gate checks when minutes has 0 decisions
  const zeroDecPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    minutes: zeroDecisionMinutes,
  });
  assert.match(
    zeroDecPrompt,
    /There are NO confirmed decisions in the structured minutes—do NOT emit a `### Decisions` heading; summarize proposals\/directions inside `### Key Topics`\./,
  );
  assert.match(zeroDecPrompt, /Banter suppression:/);

  const withDecPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    minutes: {
      ...zeroDecisionMinutes,
      sections: [
        ...zeroDecisionMinutes.sections,
        {
          heading: 'Decisions',
          items: [
            {
              id: 'm3',
              speaker: 'Sam Lee',
              modality: 'decision',
              text: 'Ship K-Sync v2 this week.',
              context: null,
              owner: 'Sam Lee',
              dueText: null,
              explicitCommitment: true,
              utteranceIds: ['u004'],
            },
          ],
        },
      ],
    },
  });
  assert.doesNotMatch(withDecPrompt, /There are NO confirmed decisions/);

  // 2. Postprocessor checks: hedging Decisions stripped + emptied heading removed,
  //    - [ ] - [Owner] fixed, Related Context single-bracket links converted, citations sorted ascending
  const rawSummary = [
    '### Summary',
    'The team discussed ACME batching and FastReq adapter testing ([^u004], [^u002], [^u001]).',
    '',
    '### Decisions',
    '- No formal consensus was reached on ACME batching.',
    '- Pending decision on production cutover (not a hard commitment).',
    '',
    '### Action Items',
    '- [ ] - [Alex Rivera] Test the FastReq adapter before Thursday [^u004, ^u003]',
    '- [ ] - [Sam Lee]: Share ACME metrics after benchmarking [^u002]',
    '- [ ] [PROJ-42](https://tracker.example.com/browse/PROJ-42) Track rollout [^u003]',
    '',
    '### Key Topics',
    '#### ACME Batching',
    '- Proposed migrating batching once metrics arrive ([u004, u002]).',
    '',
    '### Related Context',
    `- **background_spec** [Meetings/_artifacts/${sessionId}-transcript.md (K-Sync Prior Call)]: Baseline metrics context.`,
    '- **prior_decision** [Meetings/_artifacts/prev_1794000000000-transcript.md]',
    '- **external** [Ticket PROJ-42](https://tracker.example.com/browse/PROJ-42): Open tracker item.',
  ].join('\n');

  const postObsidian = postprocessSummaryMarkdown(rawSummary, {
    transcript,
    minutes: zeroDecisionMinutes,
    links: {
      schemaVersion: 'links.v1',
      sessionId,
      agent: 'mock',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'background_spec',
          target: {
            source: 'vault',
            id: `Meetings/_artifacts/${sessionId}-transcript.md`,
            title: 'K-Sync Prior Call',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Baseline metrics context',
          rationale: 'Baseline metrics context.',
          utteranceIds: ['u001'],
        },
        {
          cueId: null,
          relation: 'prior_decision',
          target: {
            source: 'vault',
            id: 'Meetings/_artifacts/prev_1794000000000-transcript.md',
            title: '',
            url: null,
            status: null,
            updatedAt: null,
          },
          evidenceQuote: 'Prior decision',
          rationale: 'Prior decision context.',
          utteranceIds: ['u002'],
        },
        {
          cueId: null,
          relation: 'external',
          target: {
            source: 'jira',
            id: 'PROJ-42',
            title: 'Ticket PROJ-42',
            url: 'https://tracker.example.com/browse/PROJ-42',
            status: 'Open',
            updatedAt: null,
          },
          evidenceQuote: 'Track rollout',
          rationale: 'Open tracker item.',
          utteranceIds: ['u003'],
        },
      ],
      possibleRelated: [],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
    relTranscriptTarget: relTarget,
    sessionId,
  });

  // Emptied hedging ### Decisions heading completely removed
  assert.equal(postObsidian.markdown.includes('### Decisions'), false);
  assert.equal(postObsidian.markdown.includes('No formal consensus'), false);
  assert.equal(postObsidian.markdown.includes('Pending decision'), false);

  // - [ ] - [Owner] normalized cleanly while preserving [PROJ-42](https://...)
  assert.match(
    postObsidian.markdown,
    /^- \[ \] \*\*Alex Rivera\*\*: Test the FastReq adapter before Thursday/m,
  );
  assert.match(
    postObsidian.markdown,
    /^- \[ \] \*\*Sam Lee\*\*: Share ACME metrics after benchmarking/m,
  );
  assert.match(
    postObsidian.markdown,
    /^- \[ \] \[PROJ-42\]\(https:\/\/tracker\.example\.com\/browse\/PROJ-42\) Track rollout/m,
  );

  // Related Context single-bracket vault links converted to Obsidian wikilinks
  assert.ok(
    postObsidian.markdown.includes(
      `[[Meetings/_artifacts/${sessionId}-transcript|K-Sync Prior Call]]`,
    ),
  );
  assert.ok(
    postObsidian.markdown.includes(
      '[[Meetings/_artifacts/prev_1794000000000-transcript|Meetings/_artifacts/prev_1794000000000-transcript.md]]',
    ),
  );
  assert.ok(
    postObsidian.markdown.includes(
      '[Ticket PROJ-42](https://tracker.example.com/browse/PROJ-42)',
    ),
  );

  // Multi-citation groups sorted ascending by numeric u### index
  assert.ok(
    postObsidian.markdown.includes(
      `([[${relTarget}#^u001|10:00]], [[${relTarget}#^u002|10:01]], [[${relTarget}#^u004|10:03]])`,
    ),
  );
  assert.ok(
    postObsidian.markdown.includes(
      `[[${relTarget}#^u003|10:02]], [[${relTarget}#^u004|10:03]]`,
    ),
  );
  assert.ok(
    postObsidian.markdown.includes(
      `([[${relTarget}#^u002|10:01]], [[${relTarget}#^u004|10:03]])`,
    ),
  );

  // Standalone mode also sorts adjacent citations chronologically
  const postStandalone = postprocessSummaryMarkdown(
    '### Summary\nReviewed items ([10:03 ^u004], [10:00 ^u001]).',
    {
      transcript,
      citationStyle: 'standalone',
      sessionId,
    },
  );
  assert.equal(
    postStandalone.markdown,
    '### Summary\nReviewed items ([10:00 ^u001], [10:03 ^u004]).\n',
  );

  // End-to-end generateMeetingSummary passes minutes into buildSummarizeSystemPrompt
  const { model, summarizeCalls } = makeDualModeLanguageModel();
  await generateMeetingSummary({
    transcript,
    minutes: zeroDecisionMinutes,
    model,
  });
  assert.equal(summarizeCalls.length, 1);
  const sysText = summarizeCalls[0].prompt.find((m) => m.role === 'system')?.content || '';
  assert.match(sysText, /There are NO confirmed decisions in the structured minutes/);
});

test('postprocessSummaryMarkdown expands double-bracket/hybrid/range citations, repairs malformed links & leaked metadata, strips unbacked Related Context, fabricated ISO dates, hedge decisions, and : — punctuation', () => {
  const sessionId = 'truth-fix_1794330240000';
  const transcript = normalizeTranscriptInput({
    sessionId,
    meetingCode: 'truth-fix',
    title: 'Truth Audit Verification',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Utterance one about TICKET-1 rollout.' }, // u001
      { speaker: 'Sam Lee', timestamp: '10:01:00', text: 'Utterance two proposal for telemetry.' }, // u002
      { speaker: 'Alex Rivera', timestamp: '10:02:00', text: 'Utterance three proposal detail.' }, // u003
      { speaker: 'Sam Lee', timestamp: '10:03:00', text: 'Utterance four due by 2026-12-20.' }, // u004
      { speaker: 'Alex Rivera', timestamp: '10:04:00', text: 'Utterance five intermediate discussion.' }, // u005
      { speaker: 'Sam Lee', timestamp: '10:05:00', text: 'Utterance six final confirmation.' }, // u006
    ],
  });
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;
  const zeroDecisionMinutes = {
    schemaVersion: 'minutes.v1',
    sessionId,
    title: 'Truth Audit Verification',
    transcriptUtterancesSha256: 'c'.repeat(64),
    model: 'apple:system',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera', 'Sam Lee'],
    sections: [
      {
        heading: 'Telemetry',
        items: [
          {
            id: 'm1',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Ship parser by 2026-12-20.',
            context: null,
            owner: 'Alex Rivera',
            dueText: '2026-12-20',
            explicitCommitment: true,
            utteranceIds: ['u004'],
          },
        ],
      },
    ],
    unclearSpans: [],
  };

  const rawMarkdown = [
    '### Summary',
    'Double bracket [[^u001, ^u002]] and hybrid [[^u001], [^u003]].',
    'Short range [^u001-u004] and double-bracket range [[^u001-u004]] and en-dash long range [^u001–u006].',
    'Malformed links [TICKET-1](u001) and [proposal](u002, u003).',
    '',
    '### Decisions',
    '- No confirmed engineering decisions were made during the call.',
    '- No formal decisions were made.',
    '- None made.',
    '',
    '### Action Items',
    '- [ ] **Alex Rivera**: — Follow up on [TICKET-1](u001) (due 2025-06-15) [^u001]',
    '- [ ] **Sam Lee**: — Confirm parser rollout by 2026-12-20 [^u004]',
    '- [ ] **Sam Lee**: Review [[Meetings/2025-06-15 Prior Note|Prior Note]] before Friday [^u002]',
    '- [ ] [action | owner=Alex Rivera | refs=u001] Leaked prefix item with refs=[[Meetings/_artifacts/truth-fix_1794330240000-transcript#^u002|10:01]].',
    '',
    '### Key Topics',
    '#### Leaked Metadata',
    '- [decision | owner=Sam Lee | refs=u003] Adopted telemetry schema (refs=u002).',
    '',
    '### Related Context',
    '- **background_spec** [[Meetings/Fake-Note|Fake Note]]: Hallucinated context when links is null.',
  ].join('\n');

  // 1. When links is null
  const resNullLinks = postprocessSummaryMarkdown(rawMarkdown, {
    transcript,
    minutes: zeroDecisionMinutes,
    links: null,
    relTranscriptTarget: relTarget,
    sessionId,
  });

  // Double-bracket & hybrid citations formatted cleanly
  assert.ok(
    resNullLinks.markdown.includes(
      `Double bracket [[${relTarget}#^u001|10:00]], [[${relTarget}#^u002|10:01]]`,
    ),
  );
  assert.ok(
    resNullLinks.markdown.includes(
      `hybrid [[${relTarget}#^u001|10:00]], [[${relTarget}#^u003|10:02]]`,
    ),
  );

  // Range <= 4 turns expanded; range > 4 turns -> sorted [startId, endId] endpoints
  assert.ok(
    resNullLinks.markdown.includes(
      `Short range [[${relTarget}#^u001|10:00]], [[${relTarget}#^u002|10:01]], [[${relTarget}#^u003|10:02]], [[${relTarget}#^u004|10:03]]`,
    ),
  );
  assert.ok(
    resNullLinks.markdown.includes(
      `double-bracket range [[${relTarget}#^u001|10:00]], [[${relTarget}#^u002|10:01]], [[${relTarget}#^u003|10:02]], [[${relTarget}#^u004|10:03]]`,
    ),
  );
  assert.ok(
    resNullLinks.markdown.includes(
      `en-dash long range [[${relTarget}#^u001|10:00]], [[${relTarget}#^u006|10:05]]`,
    ),
  );
  assert.doesNotMatch(resNullLinks.markdown, /u001[-–]u00[46]/);

  // Malformed citation links converted cleanly keeping label
  assert.ok(
    resNullLinks.markdown.includes(`Malformed links TICKET-1 ([[${relTarget}#^u001|10:00]])`),
  );
  assert.ok(
    resNullLinks.markdown.includes(
      `proposal ([[${relTarget}#^u002|10:01]], [[${relTarget}#^u003|10:02]])`,
    ),
  );

  // Leaked metadata stripped cleanly
  assert.equal(resNullLinks.markdown.includes('[decision |'), false);
  assert.equal(resNullLinks.markdown.includes('[action |'), false);
  assert.equal(resNullLinks.markdown.includes('refs='), false);
  assert.match(resNullLinks.markdown, /^- \[ \] Leaked prefix item with \[\[Meetings\/_artifacts/m);
  assert.ok(
    resNullLinks.markdown.includes(`- Adopted telemetry schema ([[${relTarget}#^u002|10:01]]).`),
  );

  // Hedge decisions stripped & emptied ### Decisions removed
  assert.equal(resNullLinks.markdown.includes('### Decisions'), false);
  assert.equal(resNullLinks.markdown.includes('No confirmed'), false);
  assert.equal(resNullLinks.markdown.includes('No formal decisions'), false);
  assert.equal(resNullLinks.markdown.includes('None made'), false);

  // Fabricated 2025-06-15 due date stripped, grounded 2026-12-20 kept, wikilink date kept, `: —` collapsed
  assert.doesNotMatch(resNullLinks.markdown, /due 2025-06-15/);
  assert.match(
    resNullLinks.markdown,
    /^- \[ \] \*\*Alex Rivera\*\*: Follow up on TICKET-1 \(\[\[[^\]]+#\^u001\|10:00\]\]\) \[\[[^\]]+#\^u001\|10:00\]\]$/m,
  );
  assert.match(resNullLinks.markdown, /^- \[ \] \*\*Sam Lee\*\*: Confirm parser rollout by 2026-12-20/m);
  assert.ok(resNullLinks.markdown.includes('[[Meetings/2025-06-15 Prior Note|Prior Note]]'));

  // Hallucinated ### Related Context stripped completely when links is null
  assert.equal(resNullLinks.markdown.includes('### Related Context'), false);
  assert.equal(resNullLinks.markdown.includes('Fake-Note'), false);

  // 2. Also stripped when links has empty verified & possibleRelated arrays
  const resEmptyLinks = postprocessSummaryMarkdown(rawMarkdown, {
    transcript,
    minutes: zeroDecisionMinutes,
    links: {
      schemaVersion: 'links.v1',
      sessionId,
      agent: 'mock',
      cues: [],
      verified: [],
      possibleRelated: [],
      trace: { steps: 0, toolCalls: 0, rejectedCount: 0, durationMs: 0 },
    },
    relTranscriptTarget: relTarget,
    sessionId,
  });
  assert.equal(resEmptyLinks.markdown.includes('### Related Context'), false);
});

test('Stage 2 prompts reframe glossary hints, enforce user notes non-attribution, and sample all 24 sections evenly on apple:system', async () => {
  const {
    buildSummarizeSystemPrompt,
    buildSummarizeUserPrompt,
    parseNoteEmphasis,
  } = await import('../src/summarize/index.mjs');

  const noteEmphasis = parseNoteEmphasis('- Follow up with **Jordan** on **Option B**');
  const sysPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    noteEmphasis,
    modelSpec: 'apple:system',
  });
  assert.match(
    sysPrompt,
    /NEVER attribute names, options, or details appearing ONLY in `## Notes` to a transcript speaker or utterance citation; if a note-only point is included, label it `\(from user notes\)` with no utterance citation\./,
  );

  // Build 24 sections spanning u001..u402, with late-meeting decisions & actions in sections 22-24
  const sections = [];
  for (let s = 0; s < 24; s += 1) {
    const baseU = s * 16 + 1;
    const uA = `u${String(baseU).padStart(3, '0')}`;
    const uB = `u${String(baseU + 5).padStart(3, '0')}`;
    const uC = s === 23 ? 'u402' : `u${String(baseU + 10).padStart(3, '0')}`;
    const items = [
      {
        id: `aside-${s}`,
        speaker: 'Alex Rivera',
        modality: 'aside',
        text: `Casual aside banter in section ${s + 1} that should be omitted first.`,
        context: null,
        owner: null,
        dueText: null,
        explicitCommitment: null,
        utteranceIds: [uA],
      },
      {
        id: `stmt-${s}`,
        speaker: 'Alex Rivera',
        modality: 'statement',
        text:
          `Section ${s + 1} long technical statement covering architecture details, telemetry throughput, and subsystem constraints ` +
          'with extra narrative context to exceed 180 characters easily across all twenty-four sections of the meeting.',
        context: 'Verbose context that should be omitted when compacting for apple:system budget',
        owner: null,
        dueText: null,
        explicitCommitment: null,
        utteranceIds: [uB],
      },
    ];
    if (s === 23) {
      items.push({
        id: 'late-dec-24',
        speaker: 'Sam Lee',
        modality: 'decision',
        text: 'Final section 24 decision: freeze the Q4 telemetry release branch tonight.',
        context: null,
        owner: 'Sam Lee',
        dueText: null,
        explicitCommitment: true,
        utteranceIds: ['u400'],
      });
      items.push({
        id: 'late-act-24',
        speaker: 'Alex Rivera',
        modality: 'action',
        text: 'Final section 24 action: tag release candidate and notify QA.',
        context: null,
        owner: 'Alex Rivera',
        dueText: 'tonight',
        explicitCommitment: true,
        utteranceIds: [uC],
      });
    }
    sections.push({
      heading: `Section ${s + 1} Topic`,
      items,
    });
  }

  const hugeMinutes = {
    schemaVersion: 'minutes.v1',
    sessionId: 'long-call_1794330240000',
    title: 'Long 24-Section Sync',
    transcriptUtterancesSha256: 'd'.repeat(64),
    model: 'apple:system',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera', 'Sam Lee'],
    sections,
    unclearSpans: [],
  };

  const userPrompt = buildSummarizeUserPrompt({
    minutes: hugeMinutes,
    glossary: {
      matches: [
        { canonical: 'Tactical Event Network', abbreviation: 'TEN', matchedSpan: '10', matchSource: 'phonetic' },
        { canonical: 'Tools Suite', abbreviation: 'TS', matchedSpan: 'tools', matchSource: 'phonetic' },
        { canonical: 'Port Service', abbreviation: 'PS', matchedSpan: 'ports', matchSource: 'phonetic' },
        { canonical: 'Spaces Platform', abbreviation: 'SP', matchedSpan: 'spaces', matchSource: 'phonetic' },
        { canonical: 'Latching Relay', abbreviation: 'LR', matchedSpan: 'latching', matchSource: 'phonetic' },
        { canonical: 'FastReq Engine', abbreviation: 'FastReq', matchedSpan: 'fast wreck', matchSource: 'phonetic' },
      ],
    },
    noteEmphasis,
    modelSpec: 'apple:system',
    systemPromptLength: sysPrompt.length,
    contextSize: 4096,
  });

  // 1. Glossary header & common-word/number filtering
  assert.match(
    userPrompt,
    /## Candidate Glossary Hints \(Use ONLY when contextually confirmed — NEVER replace ordinary English words or numbers like '10', 'tools', 'ports', 'spaces', 'latching'\)/,
  );
  assert.equal(userPrompt.includes('Tactical Event Network'), false);
  assert.equal(userPrompt.includes('Tools Suite'), false);
  assert.equal(userPrompt.includes('Port Service'), false);
  assert.equal(userPrompt.includes('Spaces Platform'), false);
  assert.equal(userPrompt.includes('Latching Relay'), false);
  assert.match(userPrompt, /FastReq Engine/);

  // 2. Total prompt fits within 8500 budget without head-truncating the tail
  assert.ok(
    sysPrompt.length + userPrompt.length <= 8500,
    `Expected total <= 8500, got ${sysPrompt.length + userPrompt.length}`,
  );
  assert.equal(userPrompt.includes('... (truncated for context budget)'), false);

  // 3. Asides omitted first, context omitted when tight, late-meeting u400/u402 preserved!
  assert.equal(userPrompt.includes('Casual aside banter'), false);
  assert.equal(userPrompt.includes('Verbose context that should be omitted'), false);
  assert.match(userPrompt, /### Section 1 Topic/);
  assert.match(userPrompt, /### Section 24 Topic/);
  assert.match(userPrompt, /refs=u400/);
  assert.match(userPrompt, /refs=u402/);
});

test('Stage 2 prompts keep non-English acronyms (Avds/xfd/avcc/avdc), skip US->United States, disambiguate polysemous CI, enforce Key Topics & live-completed rules, and strip Related Context scaffolding', async () => {
  const { buildSummarizeSystemPrompt, buildSummarizeUserPrompt } = await import(
    '../src/summarize/index.mjs'
  );

  const sessionId = 'round2-truth_1794330240000';
  const transcript = normalizeTranscriptInput(makeSubstantialTranscript(sessionId));

  // 1. System prompt checks
  const sysPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    hasLinks: true,
    modelSpec: 'apple:system',
    links: {
      schemaVersion: 'links.v1',
      sessionId,
      agent: 'mock',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'resolves_reference',
          target: { source: 'vault', id: 'Meetings/Spec.md', title: 'Spec', url: null },
          evidenceQuote: 'spec note',
          rationale: 'Clarifies term',
          utteranceIds: ['u001'],
        },
      ],
      possibleRelated: [
        {
          target: { source: 'vault', id: 'Meetings/Old.md', title: 'Old', url: null },
          rationale: 'Possible context',
        },
      ],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
  });
  assert.match(sysPrompt, /Every bullet under `#### Key Topics` MUST include at least one `\[\^u###\]` citation/);
  assert.match(sysPrompt, /Cross-check later minutes items before emitting any `- \[ \]` task/);
  assert.match(sysPrompt, /`possibleRelated` items have no transcript utterances — NEVER invent `\[\^u###\]` citations/);
  assert.match(sysPrompt, /NEVER echo raw `\[resolves_reference\]`, `\[background_spec\]`/);

  // 2. User prompt glossary filtering + US skip + polysemous CI grouping
  const userPrompt = buildSummarizeUserPrompt({
    transcript,
    glossary: {
      matches: [
        {
          canonical: 'Avionics Data Subsystem',
          abbreviation: 'AVDS',
          definition: 'Data display subsystem',
          matchedSpan: 'Avds',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'External Field Display',
          abbreviation: 'XFD',
          definition: 'Field display',
          matchedSpan: 'xfd',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Automated Control Computer',
          abbreviation: 'AVCC',
          definition: 'Control compute unit',
          matchedSpan: 'avcc',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Avionics Data Controller',
          abbreviation: 'AVDC',
          definition: 'Controller unit',
          matchedSpan: 'avdc',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Minimum Allocation Policy',
          abbreviation: 'MAP',
          matchedSpan: 'map',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Point of Presence',
          abbreviation: 'POP',
          matchedSpan: 'pop',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Minimum Interval Node',
          abbreviation: 'MIN',
          matchedSpan: 'min',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Unmanned System',
          abbreviation: 'US',
          matchedSpan: 'us',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'United States',
          abbreviation: 'US',
          definition: 'Country in North America',
          matchedSpan: 'US',
          matchSource: 'exact',
          utteranceIds: ['u002'],
        },
        {
          canonical: 'Continuous Integration',
          abbreviation: 'CI',
          definition: 'Automated build pipeline',
          matchedSpan: 'CI',
          matchSource: 'exact',
          utteranceIds: ['u003'],
        },
        {
          canonical: 'Configuration Index',
          abbreviation: 'CI',
          definition: 'Configuration release manifest',
          matchedSpan: 'CI',
          matchSource: 'exact',
          utteranceIds: ['u003'],
        },
        {
          canonical: 'Configuration Item',
          abbreviation: 'CI',
          definition: 'Tracked hardware/software item',
          matchedSpan: 'CI',
          matchSource: 'exact',
          utteranceIds: ['u003'],
        },
      ],
    },
  });

  // Non-English technical acronyms survive
  assert.match(userPrompt, /"Avds" -> \*\*Avionics Data Subsystem\*\* \(AVDS\)/);
  assert.match(userPrompt, /"xfd" -> \*\*External Field Display\*\* \(XFD\)/);
  assert.match(userPrompt, /"avcc" -> \*\*Automated Control Computer\*\* \(AVCC\)/);
  assert.match(userPrompt, /"avdc" -> \*\*Avionics Data Controller\*\* \(AVDC\)/);

  // Common English lowercase words and 2-letter exact country token stay filtered
  assert.equal(userPrompt.includes('Minimum Allocation Policy'), false);
  assert.equal(userPrompt.includes('Point of Presence'), false);
  assert.equal(userPrompt.includes('Minimum Interval Node'), false);
  assert.equal(userPrompt.includes('Unmanned System'), false);
  assert.equal(userPrompt.includes('United States'), false);

  // Polysemous CI grouped into ONE disambiguation bullet
  assert.ok(
    userPrompt.includes(
      '- "CI" -> pick ONLY the meaning matching this meeting\'s context: **Continuous Integration** | **Configuration Index** | **Configuration Item**',
    ),
  );
  assert.equal(userPrompt.includes('"CI" -> **Continuous Integration**'), false);

  // 3. Postprocessor strips [resolves_reference], [background_spec], | evidence: scaffolding in Related Context
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;
  const rawWithScaffolding = [
    '### Summary',
    'Reviewed parser and CI pipeline ([^u001]).',
    '',
    '### Key Topics',
    '#### CI Pipeline',
    '- Discussed Continuous Integration checks ([^u003]).',
    '',
    '### Related Context',
    '- [resolves_reference] [[Meetings/2026-11-01 Spec|Spec]] | rationale: Clarifies AVDS acronym | evidence: "avds spec quote"',
    '- [background_spec] [ENG-99](https://tracker.example.com/browse/ENG-99) — "Tracker" | evidence: "background check"',
    '- [possible_related] [[Meetings/2026-10-20 Old|Old]]: Related discussion. Evidence: "old quote"',
  ].join('\n');

  const post = postprocessSummaryMarkdown(rawWithScaffolding, {
    transcript,
    relTranscriptTarget: relTarget,
    sessionId,
    links: {
      schemaVersion: 'links.v1',
      sessionId,
      agent: 'mock',
      cues: [],
      verified: [
        {
          cueId: null,
          relation: 'resolves_reference',
          target: { source: 'vault', id: 'Meetings/2026-11-01 Spec.md', title: 'Spec', url: null },
          evidenceQuote: 'avds spec quote',
          rationale: 'Clarifies AVDS acronym',
          utteranceIds: ['u001'],
        },
        {
          cueId: null,
          relation: 'background_spec',
          target: {
            source: 'jira',
            id: 'ENG-99',
            title: 'Tracker',
            url: 'https://tracker.example.com/browse/ENG-99',
          },
          evidenceQuote: 'background check',
          rationale: 'Background tracker item',
          utteranceIds: ['u002'],
        },
      ],
      possibleRelated: [
        {
          target: { source: 'vault', id: 'Meetings/2026-10-20 Old', title: 'Old', url: null },
          rationale: 'Related discussion.',
        },
      ],
      trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
    },
  });

  assert.equal(post.markdown.includes('[resolves_reference]'), false);
  assert.equal(post.markdown.includes('[background_spec]'), false);
  assert.equal(post.markdown.includes('[possible_related]'), false);
  assert.equal(post.markdown.includes('| evidence:'), false);
  assert.equal(post.markdown.includes('Evidence:'), false);
  assert.equal(post.markdown.includes('| rationale:'), false);
  assert.ok(
    post.markdown.includes('- [[Meetings/2026-11-01 Spec|Spec]]: Clarifies AVDS acronym'),
  );
  assert.ok(
    post.markdown.includes('- [ENG-99](https://tracker.example.com/browse/ENG-99) — "Tracker"'),
  );
  assert.ok(
    post.markdown.includes('- [[Meetings/2026-10-20 Old|Old]]: Related discussion.'),
  );
});

test('postprocessSummaryMarkdown unwraps - [- [ ] ... ] checkboxes, prevents [u310](u310) doubling, strips Evidence with backticks, and rewrites fake URLs for null-url targets', () => {
  const sessionId = 'round3-truth_1794330240000';
  const utterances = Array.from({ length: 312 }, (_, i) => ({
    speaker: i % 2 === 0 ? 'Alex Rivera' : 'Sam Lee',
    timestamp: `10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
    text: `Utterance ${i + 1} covering TICKET-1 and parser state.`,
  }));
  const transcript = normalizeTranscriptInput({
    sessionId,
    meetingCode: 'round3-truth',
    title: 'Round 3 Postprocess Verification',
    utterances,
  });
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const rawMarkdown = [
    '### Summary',
    'Confirmed parser rollout [u310](u310) and follow-up telemetry check [^u310](u310).',
    'Combined range check [u311](u310) and invalid [u999](u999).',
    '',
    '### Action Items',
    '- [- [ ] Alex Rivera — Verify TICKET-1 status [u310](u310)]',
    '- [- [ ] [Sam Lee] — Review [TICKET-1](https://jira.example.com/browse/TICKET-1) before deploy]',
    '- [ ] Alex Rivera: Inspect `config[0]` array bounds [^u311]',
    '',
    '### Related Context',
    '- [background_spec] [TICKET-1](https://jira.example.com/browse/TICKET-1) | rationale: Referenced during parser sync | evidence: "check `parseConfig()` return value"',
    '- [prior_decision] [[Meetings/2026-11-01 Spec|Spec]]: Keep schema strict. Evidence: "quoted `code` snippet"',
    '- [possible_related] [[Meetings/2026-10-20 Old|Old]]: Related discussion (Evidence: "inline `fn()` check")',
    '- **related** [INVENTED-9](https://jira.example.com/browse/INVENTED-9): Hallucinated placeholder host link',
  ].join('\n');

  const links = {
    schemaVersion: 'links.v1',
    sessionId,
    agent: 'mock',
    cues: [],
    verified: [
      {
        cueId: null,
        relation: 'background_spec',
        target: {
          source: 'jira',
          id: 'TICKET-1',
          title: 'Parser rollout ticket',
          url: null,
          status: 'Open',
          updatedAt: null,
        },
        evidenceQuote: 'check `parseConfig()` return value',
        rationale: 'Referenced during parser sync',
        utteranceIds: ['u310'],
      },
      {
        cueId: null,
        relation: 'prior_decision',
        target: {
          source: 'vault',
          id: 'Meetings/2026-11-01 Spec.md',
          title: 'Spec',
          url: null,
          status: null,
          updatedAt: null,
        },
        evidenceQuote: 'quoted `code` snippet',
        rationale: 'Keep schema strict.',
        utteranceIds: ['u311'],
      },
    ],
    possibleRelated: [
      {
        target: {
          source: 'vault',
          id: 'Meetings/2026-10-20 Old',
          title: 'Old',
          url: null,
        },
        rationale: 'Related discussion.',
      },
    ],
    trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
  };

  const post = postprocessSummaryMarkdown(rawMarkdown, {
    transcript,
    links,
    relTranscriptTarget: relTarget,
    sessionId,
  });

  // (b) - [- [ ] ... ] unwrapped cleanly including stray trailing `]`, while legitimate `[0]` preserved
  assert.doesNotMatch(post.markdown, /-\s+\[[^\]]*-\s+\[/);
  assert.ok(
    post.markdown.includes(
      `- [ ] Alex Rivera — Verify TICKET-1 status [[${relTarget}#^u310|10:05:09]]`,
    ),
  );
  assert.ok(post.markdown.includes('- [ ] **Sam Lee**: Review TICKET-1 before deploy'));
  assert.ok(
    post.markdown.includes(
      `- [ ] Alex Rivera: Inspect \`config[0]\` array bounds [[${relTarget}#^u311|10:05:10]]`,
    ),
  );

  // (c) [u310](u310) & [^u310](u310) emit single wikilink without doubling
  assert.ok(
    post.markdown.includes(
      `Confirmed parser rollout [[${relTarget}#^u310|10:05:09]] and follow-up telemetry check [[${relTarget}#^u310|10:05:09]].`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `Combined range check [[${relTarget}#^u310|10:05:09]], [[${relTarget}#^u311|10:05:10]] and invalid.`,
    ),
  );
  assert.deepEqual(post.droppedCitations, ['u999']);

  // (d1) Evidence: "..." & | evidence: "..." with embedded backticks stripped cleanly with zero dangling fragments
  assert.equal(post.markdown.includes('Evidence:'), false);
  assert.equal(post.markdown.includes('evidence:'), false);
  assert.equal(post.markdown.includes('parseConfig()'), false);
  assert.equal(post.markdown.includes('quoted `code` snippet'), false);
  assert.equal(post.markdown.includes('snippet"'), false);
  assert.equal(post.markdown.includes('fn()'), false);
  assert.ok(post.markdown.includes('- TICKET-1: Referenced during parser sync'));
  assert.ok(post.markdown.includes('- [[Meetings/2026-11-01 Spec|Spec]]: Keep schema strict.'));
  assert.ok(post.markdown.includes('- [[Meetings/2026-10-20 Old|Old]]: Related discussion'));

  // (d2) Fake/hallucinated *.example.com URLs rewritten cleanly
  assert.equal(post.markdown.includes('jira.example.com'), false);
  assert.ok(post.markdown.includes('- **related** INVENTED-9: Hallucinated placeholder host link'));
});

test('Stage 2 prompts emit owner=unassigned, isolate aside items when chatter!==keep, omit unverified unclearSpans.candidates, and enforce polarity/ownership/glossary rules', async () => {
  const { buildSummarizeSystemPrompt, buildSummarizeUserPrompt } = await import(
    '../src/summarize/index.mjs'
  );

  const sessionId = 'iter5b_1794330240000';
  const transcript = normalizeTranscriptInput({
    sessionId,
    meetingCode: 'iter5b',
    title: 'Design & Calibration Review',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Good morning everyone, coffee is ready.' }, // u001
      { speaker: 'Sam Lee', timestamp: '10:01:00', text: 'Someone should audit the retry queue before deploy.' }, // u002
      { speaker: 'Alex Rivera', timestamp: '10:02:00', text: 'I will update the telemetry schema docs by Friday.' }, // u003
      { speaker: 'Sam Lee', timestamp: '10:03:00', text: 'Keep ZQX module validation enabled on error paths.' }, // u004
    ],
  });

  const minutesAside = {
    schemaVersion: 'minutes.v1',
    sessionId,
    title: 'Design & Calibration Review',
    transcriptUtterancesSha256: 'e'.repeat(64),
    model: 'local:default',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera', 'Sam Lee'],
    sections: [
      {
        heading: 'Asides',
        items: [
          {
            id: 'm0',
            speaker: 'Alex Rivera',
            modality: 'aside',
            text: 'Alex Rivera mentioned coffee was ready at the start of the call.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
        ],
      },
      {
        heading: 'Retry Queue & Schema',
        items: [
          {
            id: 'm1',
            speaker: 'Sam Lee',
            modality: 'action',
            text: 'Audit the retry queue before deploy.',
            context: null,
            owner: null, // unassigned!
            dueText: null,
            explicitCommitment: false,
            utteranceIds: ['u002'],
          },
          {
            id: 'm2',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Update the telemetry schema docs.',
            context: null,
            owner: 'Alex Rivera',
            dueText: 'Friday',
            explicitCommitment: true,
            utteranceIds: ['u003'],
          },
          {
            id: 'm3',
            speaker: 'Sam Lee',
            modality: 'decision',
            text: 'Keep ZQX module validation enabled on error paths.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: true,
            utteranceIds: ['u004'],
          },
        ],
      },
    ],
    unclearSpans: [
      {
        raw: 'ZQX module',
        utteranceId: 'u004',
        candidates: ['SpeculativeVendorX', 'UnverifiedRadarChip'],
      },
    ],
  };

  // 1. System prompt enforces aside ban, unassigned owner rules, polarity preservation, heading dedup, glossary restraint
  const sysPrompt = buildSummarizeSystemPrompt({ preset: 'review', minutes: minutesAside });
  assert.match(sysPrompt, /NEVER emit `aside` items in `### Action Items` or `### Decisions`/);
  assert.match(sysPrompt, /NEVER invent or promote `speaker=` into a bold Action Item owner when `owner=unassigned`/);
  assert.match(sysPrompt, /Do NOT emit `suggested` items or third-party\/non-attendee `owner=unassigned` items without commitment as firm `- \[ \]` checkboxes/);
  assert.match(sysPrompt, /NEVER emit an action item that contradicts a `decision` on the same utterance/);
  assert.match(sysPrompt, /merge near-duplicate chunk topic headings/i);
  assert.match(sysPrompt, /preserve conditional polarity \(`error` vs `allow`\)/i);
  assert.match(sysPrompt, /temporal before\/after ordering/i);
  assert.match(sysPrompt, /never force an unrelated hardware\/radar expansion onto a mismatched acronym or person's name/i);

  // 2. User prompt (non-Apple and Apple under budget) emits owner=unassigned, strips asides when chatter !== keep, and omits unverified unclearSpans.candidates
  const linksWithVerifiedRef = {
    schemaVersion: 'links.v1',
    sessionId,
    agent: 'mock',
    cues: [{ id: 'cue-1', kind: 'unclear_term', text: 'ZQX module', utteranceIds: ['u004'] }],
    verified: [
      {
        cueId: 'cue-1',
        relation: 'resolves_reference',
        target: { source: 'vault', id: 'ZQX-Service', title: 'ZQX Queue Service', url: null },
        evidenceQuote: 'Keep ZQX module validation enabled',
        rationale: 'Verified internal service name',
        utteranceIds: ['u004'],
      },
    ],
    possibleRelated: [],
    trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
  };

  for (const modelSpec of ['local:default', 'apple:system']) {
    const userPrompt = buildSummarizeUserPrompt({
      transcript,
      minutes: minutesAside,
      links: linksWithVerifiedRef,
      modelSpec,
      systemPromptLength: sysPrompt.length,
    });
    assert.match(userPrompt, /\[action \| speaker=Sam Lee \| owner=unassigned \| suggested \| refs=u002\]/);
    assert.match(userPrompt, /\[action \| speaker=Alex Rivera \| owner=Alex Rivera \| due=Friday \| refs=u003\]/);
    assert.equal(userPrompt.includes('owner=unassigned | refs=u004'), false);
    assert.equal(userPrompt.includes('coffee was ready'), false);
    assert.equal(userPrompt.includes('### Asides'), false);
    assert.equal(userPrompt.includes('## Unclear ASR Spans'), false);
    assert.equal(userPrompt.includes('candidates='), false);
    assert.equal(userPrompt.includes('SpeculativeVendorX'), false);
    assert.equal(userPrompt.includes('UnverifiedRadarChip'), false);
    assert.match(userPrompt, /ASR clarification: "ZQX module" -> \*\*ZQX-Service \(ZQX Queue Service\)\*\*/);
  }

  // 3. When chatterMode === 'keep', aside items are preserved
  const keepPrompt = buildSummarizeUserPrompt({
    transcript,
    minutes: { ...minutesAside, chatterMode: 'keep' },
    modelSpec: 'local:default',
  });
  assert.match(keepPrompt, /### Asides/);
  assert.match(keepPrompt, /coffee was ready/);

  // 4. Orchestrator (runSessionEnrich) passes resolvedPreset to Stage 1 generateMeetingMinutes
  await withTempDir(async (tmpDir) => {
    const vaultDir = tmpDir;
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const sid = 'preset-stage1_1794330240000';
    await fsp.writeFile(
      path.join(artifactsDir, `${sid}-transcript.json`),
      JSON.stringify(makeSubstantialTranscript(sid), null, 2),
      'utf8',
    );
    const { model, minuteCalls } = makeDualModeLanguageModel();
    const res = await runSessionEnrich({
      sessionId: sid,
      vaultDir,
      stages: ['minutes', 'summarize'],
      preset: 'interview',
      noLink: true,
      model,
    });
    assert.equal(res.status, 'done');
    assert.equal(minuteCalls.length, 1);
    const stage1Sys = minuteCalls[0].prompt.find((m) => m.role === 'system')?.content || '';
    assert.match(stage1Sys, /Preset \(interview\):/);
  });
});

test('postprocessSummaryMarkdown unwraps - [- [ ] ] Owner: task and strips [rationale: ...] suffixes in Related Context', () => {
  const sessionId = 'iter5b-post_1794330240000';
  const transcript = normalizeTranscriptInput(makeSubstantialTranscript(sessionId));
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const rawMarkdown = [
    '### Summary',
    'Reviewed config bounds and related tickets ([^u001]).',
    '',
    '### Action Items',
    '- [- [ ] ] Alex Rivera: Check `config[0]` bounds [^u001]',
    '- [- [ ] ] [Sam Lee]: Confirm FastReq rollout [^u003]',
    '',
    '### Related Context',
    '- [background_spec] [[Meetings/2026-11-01 Spec|Spec]]: Clarifies schema rules [rationale: user\'s "check `fn()`" note]',
    '- [prior_decision] [ENG-77](https://tracker.example.com/browse/ENG-77) | rationale: Prior rollout ticket [rationale: duplicated bracket suffix]',
  ].join('\n');

  const links = {
    schemaVersion: 'links.v1',
    sessionId,
    agent: 'mock',
    cues: [],
    verified: [
      {
        cueId: null,
        relation: 'background_spec',
        target: { source: 'vault', id: 'Meetings/2026-11-01 Spec.md', title: 'Spec', url: null },
        evidenceQuote: 'schema rules',
        rationale: 'Clarifies schema rules',
        utteranceIds: ['u001'],
      },
      {
        cueId: null,
        relation: 'prior_decision',
        target: {
          source: 'jira',
          id: 'ENG-77',
          title: 'ENG-77',
          url: 'https://tracker.example.com/browse/ENG-77',
        },
        evidenceQuote: 'rollout ticket',
        rationale: 'Prior rollout ticket',
        utteranceIds: ['u003'],
      },
    ],
    possibleRelated: [],
    trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
  };

  const post = postprocessSummaryMarkdown(rawMarkdown, {
    transcript,
    links,
    relTranscriptTarget: relTarget,
    sessionId,
  });

  assert.doesNotMatch(post.markdown, /-\s+\[\s*-\s+\[/);
  assert.doesNotMatch(post.markdown, /-\s+\[\s?\]\s+\]/);
  assert.ok(
    post.markdown.includes(
      `- [ ] Alex Rivera: Check \`config[0]\` bounds [[${relTarget}#^u001|14:50]]`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `- [ ] **Sam Lee**: Confirm FastReq rollout [[${relTarget}#^u003|14:51]]`,
    ),
  );

  assert.equal(post.markdown.includes('[rationale:'), false);
  assert.equal(post.markdown.includes('fn()'), false);
  assert.equal(post.markdown.includes('duplicated bracket suffix'), false);
  assert.ok(post.markdown.includes('- [[Meetings/2026-11-01 Spec|Spec]]: Clarifies schema rules'));
  assert.ok(
    post.markdown.includes(
      '- [ENG-77](https://tracker.example.com/browse/ENG-77): Prior rollout ticket',
    ),
  );
});

test('Iteration 6B: postprocessSummaryMarkdown repairs mismatched [[^u087] / [^u087]] brackets and .: "quote" Related Context artifacts, and Stage 2 prompts enforce non-fabrication & restraint', async () => {
  const { buildSummarizeSystemPrompt, buildSummarizeUserPrompt } = await import(
    '../src/summarize/index.mjs'
  );

  const sessionId = 'iter6b_1794330240000';
  const utterances = Array.from({ length: 90 }, (_, i) => ({
    speaker: i % 2 === 0 ? 'Alex Rivera' : 'Sam Lee',
    timestamp: `10:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}`,
    text: `Utterance ${i + 1} covering parser rollout and telemetry checks.`,
  }));
  const transcript = normalizeTranscriptInput({
    sessionId,
    meetingCode: 'iter6b',
    title: 'Iteration 6B Verification',
    utterances,
  });
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const rawMarkdown = [
    '### Summary',
    'Missing closing bracket [[^u087] and extra closing bracket [^u088]] resolved cleanly.',
    'Multi-ID mismatched [[^u085, ^u086] and [^u089, ^u090]] also resolve, while valid [^u001] and `[^u087]]` stay intact.',
    `Already valid wikilink [[${relTarget}#^u002|10:00:01]] and page link [[Meetings/Spec|Spec]] stay intact.`,
    '',
    '### Action Items',
    '- [ ] **Alex Rivera**: Verify parser edge cases [[^u087]',
    '- [ ] **Sam Lee**: Confirm telemetry rollout [^u088]]',
    '',
    '### Related Context',
    '- [background_spec] [[Meetings/2026-11-01 Spec|Spec]]: Prior architecture note.: "quoted artifact"',
    '- [prior_decision] [[Meetings/2026-11-02 Plan|Plan]]: Keep checks strict? : "embedded `code()` quote"',
    '- [possible_related] [[Meetings/2026-10-20 Old|Old]]: Historical thread. Evidence: "trailing quote"',
  ].join('\n');

  const links = {
    schemaVersion: 'links.v1',
    sessionId,
    agent: 'mock',
    cues: [],
    verified: [
      {
        cueId: null,
        relation: 'background_spec',
        target: { source: 'vault', id: 'Meetings/2026-11-01 Spec.md', title: 'Spec', url: null },
        evidenceQuote: 'quoted artifact',
        rationale: 'Prior architecture note.',
        utteranceIds: ['u087'],
      },
      {
        cueId: null,
        relation: 'prior_decision',
        target: { source: 'vault', id: 'Meetings/2026-11-02 Plan.md', title: 'Plan', url: null },
        evidenceQuote: 'embedded `code()` quote',
        rationale: 'Keep checks strict?',
        utteranceIds: ['u088'],
      },
    ],
    possibleRelated: [
      {
        target: { source: 'vault', id: 'Meetings/2026-10-20 Old', title: 'Old', url: null },
        rationale: 'Historical thread.',
      },
    ],
    trace: { steps: 1, toolCalls: 0, rejectedCount: 0, durationMs: 1 },
  };

  const post = postprocessSummaryMarkdown(rawMarkdown, {
    transcript,
    links,
    relTranscriptTarget: relTarget,
    sessionId,
  });

  // Mismatched [[^u087] and [^u088]] resolved cleanly without stray brackets
  assert.ok(!post.markdown.includes('[[^u087]'));
  assert.ok(!post.markdown.includes('[^u088]]'));
  assert.ok(!post.markdown.includes('[[[['));
  assert.ok(!post.markdown.includes(']]]'));
  assert.ok(
    post.markdown.includes(
      `Missing closing bracket [[${relTarget}#^u087|10:01:26]] and extra closing bracket [[${relTarget}#^u088|10:01:27]] resolved cleanly.`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `Multi-ID mismatched [[${relTarget}#^u085|10:01:24]], [[${relTarget}#^u086|10:01:25]] and [[${relTarget}#^u089|10:01:28]], [[${relTarget}#^u090|10:01:29]] also resolve, while valid [[${relTarget}#^u001|10:00]] and \`[^u087]]\` stay intact.`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `Already valid wikilink [[${relTarget}#^u002|10:00:01]] and page link [[Meetings/Spec|Spec]] stay intact.`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `- [ ] **Alex Rivera**: Verify parser edge cases [[${relTarget}#^u087|10:01:26]]`,
    ),
  );
  assert.ok(
    post.markdown.includes(
      `- [ ] **Sam Lee**: Confirm telemetry rollout [[${relTarget}#^u088|10:01:27]]`,
    ),
  );

  // Trailing .: "quote" / ?: "quote" / . Evidence: "quote" artifacts stripped cleanly in Related Context
  assert.equal(post.markdown.includes('quoted artifact'), false);
  assert.equal(post.markdown.includes('code()'), false);
  assert.equal(post.markdown.includes('trailing quote'), false);
  assert.equal(post.markdown.includes('.:'), false);
  assert.equal(post.markdown.includes('?:'), false);
  assert.ok(post.markdown.includes('- [[Meetings/2026-11-01 Spec|Spec]]: Prior architecture note.'));
  assert.ok(post.markdown.includes('- [[Meetings/2026-11-02 Plan|Plan]]: Keep checks strict?'));
  assert.ok(post.markdown.includes('- [[Meetings/2026-10-20 Old|Old]]: Historical thread.'));

  // Stage 2 prompt checks: acronym non-fabrication, sense-collision, polarity, deferred tasks, citation restraint
  const sysPrompt = buildSummarizeSystemPrompt({ preset: 'review' });
  assert.match(sysPrompt, /1–3 most representative `\[\^u###\]` turns per claim/i);
  assert.match(sysPrompt, /NEVER invent or guess parenthetical acronym expansions not defined in the transcript or `glossary\.v1`/i);
  assert.match(sysPrompt, /do NOT invent expansions that contradict `glossary\.v1`/i);
  assert.match(sysPrompt, /software\/API "servers" vs hardware panels, or readiness reviews vs radar/i);
  assert.match(sysPrompt, /adjective vs\. verb phrasing/i);
  assert.match(sysPrompt, /"slow X"` != `"slow down X"/);
  assert.match(sysPrompt, /keep deferred\/tentative \(`non-MVP` \/ `post-MVP` \/ `suggested`\) items out of committed `- \[ \]` tasks/i);

  const userPrompt = buildSummarizeUserPrompt({
    transcript,
    glossary: {
      matches: [
        {
          canonical: 'Fast Request Framework',
          abbreviation: 'FastReq',
          matchedSpan: 'fast wreck',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
      ],
    },
  });
  assert.match(userPrompt, /NEVER invent parenthetical acronym expansions not defined in the transcript or `glossary\.v1`/i);
  assert.match(userPrompt, /software\/API "servers" vs hardware panels, or readiness reviews vs radar/i);
});

test('Wave 7B: postprocessSummaryMarkdown enforces max 4 citations per bullet and Stage 2 prompts prevent unclearSpans garble leaks', async () => {
  const { buildSummarizeSystemPrompt } = await import('../src/summarize/index.mjs');
  const sysPrompt = buildSummarizeSystemPrompt({ preset: 'auto' });
  assert.match(sysPrompt, /Never copy raw nonsensical ASR garbles flagged as unclear verbatim/i);

  const sessionId = 'cite-cap_1794330240000';
  const utterances = Array.from({ length: 16 }, (_, i) => ({
    speaker: i % 2 === 0 ? 'Alex Rivera' : 'Sam Lee',
    timestamp: `10:${String(i).padStart(2, '0')}:00`,
    text: `Utterance ${i + 1} discussing remote design details.`,
  }));
  const transcript = normalizeTranscriptInput({
    sessionId,
    meetingCode: 'cite-cap',
    title: 'Citation Cap Sync',
    utterances,
  });
  const relTarget = `Meetings/_artifacts/${sessionId}-transcript`;

  const spamMarkdown = [
    '### Summary',
    'Overview of long discussion [^u001, ^u002, ^u003, ^u004, ^u005, ^u006, ^u007, ^u008, ^u009, ^u010].',
    '',
    '### Decisions',
    '- Adopted final remote layout [^u001, ^u002, ^u003, ^u004, ^u005, ^u006, ^u007, ^u008, ^u009, ^u010, ^u011, ^u012].',
    '- [ ] **Alex Rivera**: Draft spec [^u001, ^u002] and verify prototype [^u005, ^u006, ^u007, ^u008, ^u009].',
  ].join('\n');

  const post = postprocessSummaryMarkdown(spamMarkdown, {
    transcript,
    relTranscriptTarget: relTarget,
    sessionId,
  });

  const lines = post.markdown.split('\n');
  const sumLine = lines.find((l) => l.startsWith('Overview of long discussion'));
  const decLine = lines.find((l) => l.startsWith('- Adopted final remote layout'));
  const actLine = lines.find((l) => l.startsWith('- [ ] **Alex Rivera**'));

  assert.equal((sumLine.match(/#\^u\d+\|/g) || []).length, 4);
  assert.equal((decLine.match(/#\^u\d+\|/g) || []).length, 4);
  assert.equal((actLine.match(/#\^u\d+\|/g) || []).length, 4);

  // Preserves first and last citations in span
  assert.ok(decLine.includes('#^u001|'));
  assert.ok(decLine.includes('#^u012|'));
  assert.equal(post.validCitations.length <= 8, true);
  assert.ok(post.validCitations.includes('u001'));
  assert.ok(post.validCitations.includes('u012'));
});

test('Wave 7B: per-section SHA-256 splicing updates unedited sections while preserving user-edited sections, and triggers USER_EDITED_SUMMARY only when an edited section is targeted', async () => {
  const {
    applySummaryWithRevisionGuard,
    parseMarkedSummarySections,
    wrapSummarySectionsWithMarkers,
  } = await import('../src/summarize/index.mjs');

  await withTempDir(async (tmpDir) => {
    const artifactsDir = path.join(tmpDir, 'Meetings', '_artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    const sessionId = 'splice-call_1794330240000';
    const summaryPath = path.join(artifactsDir, `${sessionId}-summary.md`);
    const enrichStatePath = path.join(artifactsDir, '.enrich', `${sessionId}.json`);

    // 1. Initial write wraps sections with %% mt:begin/end %% markers (hidden in Obsidian Reading View)
    const v1 = [
      '### Summary',
      'Team aligned on Q4 schema rollout.',
      '',
      '### Decisions',
      '- Adopt ACME v2 schema.',
      '',
      '### Action Items',
      '- [ ] **Sam Lee**: Write migration runbook.',
      '- [ ] **Alex Rivera**: Review schema PR.',
      '',
      '---',
      '',
      `See [[Meetings/_artifacts/${sessionId}-minutes|Detailed Minutes]].`,
      '',
    ].join('\n');

    const res1 = await applySummaryWithRevisionGuard({
      sessionId,
      summaryPath,
      markdown: v1,
      artifactsDir,
      enrichStatePath,
    });
    assert.equal(res1.written, true);
    assert.equal(res1.spliced, false);
    assert.ok(res1.markdown.startsWith('### Summary'));
    assert.match(res1.markdown, /%% mt:begin summary %%/);
    assert.match(res1.markdown, /%% mt:end action-items %%/);
    assert.ok(res1.markdown.endsWith('Detailed Minutes]].\n'));

    const parsed1 = parseMarkedSummarySections(res1.markdown);
    assert.equal(parsed1.ok, true);
    assert.deepEqual(
      parsed1.sectionOrder.map((s) => s.id),
      ['summary', 'decisions', 'action-items'],
    );
    const state1 = JSON.parse(await fsp.readFile(enrichStatePath, 'utf8'));
    assert.equal(typeof state1.lastGeneratedSectionSha256s.summary, 'string');
    assert.equal(typeof state1.lastGeneratedSectionSha256s['action-items'], 'string');

    // Verify wrapSummarySectionsWithMarkers is idempotent
    assert.equal(wrapSummarySectionsWithMarkers(res1.markdown), res1.markdown);

    // 2. User edits ONLY Action Items (ticks checkbox) -> rerun updates Summary & adds Related Context without USER_EDITED_SUMMARY
    const onDisk1 = await fsp.readFile(summaryPath, 'utf8');
    const userTicked = onDisk1.replace(
      '- [ ] **Sam Lee**: Write migration runbook.',
      '- [x] **Sam Lee**: Write migration runbook.',
    );
    await fsp.writeFile(summaryPath, userTicked, 'utf8');

    const v2 = [
      '### Summary',
      'Team aligned on Q4 schema rollout and linked RFC-007.',
      '',
      '### Decisions',
      '- Adopt ACME v2 schema.',
      '',
      '### Action Items',
      '- [ ] **Sam Lee**: Write migration runbook.',
      '- [ ] **Alex Rivera**: Review schema PR.',
      '',
      '### Related Context',
      '- [[Meetings/2026-11-01 RFC-007|RFC-007]]: Prior schema specification.',
      '',
      '---',
      '',
      `See [[Meetings/_artifacts/${sessionId}-minutes|Detailed Minutes]].`,
      '',
    ].join('\n');

    const res2 = await applySummaryWithRevisionGuard({
      sessionId,
      summaryPath,
      markdown: v2,
      artifactsDir,
      enrichStatePath,
    });
    assert.equal(res2.written, true);
    assert.equal(res2.spliced, true);
    assert.equal(res2.needsConfirmation, false);
    assert.equal(res2.errorCode, null);
    assert.deepEqual(res2.preservedEditedSections, ['action-items']);
    assert.ok(res2.updatedSections.includes('summary'));
    assert.ok(res2.updatedSections.includes('related-context'));

    const onDisk2 = await fsp.readFile(summaryPath, 'utf8');
    assert.match(onDisk2, /Team aligned on Q4 schema rollout and linked RFC-007\./);
    assert.match(onDisk2, /- \[x\] \*\*Sam Lee\*\*: Write migration runbook\./);
    assert.match(onDisk2, /### Related Context/);
    assert.match(onDisk2, /RFC-007/);
    // Footer stays at the very bottom after Related Context
    assert.ok(onDisk2.indexOf('### Related Context') < onDisk2.indexOf('Detailed Minutes'));

    // 3. Subsequent rerun where Action Items STILL did not change preserves [x] again!
    const v3 = [
      '### Summary',
      'Team aligned on Q4 schema rollout (v3 update).',
      '',
      '### Decisions',
      '- Adopt ACME v2 schema.',
      '',
      '### Action Items',
      '- [ ] **Sam Lee**: Write migration runbook.',
      '- [ ] **Alex Rivera**: Review schema PR.',
      '',
      '### Related Context',
      '- [[Meetings/2026-11-01 RFC-007|RFC-007]]: Prior schema specification.',
      '',
      '---',
      '',
      `See [[Meetings/_artifacts/${sessionId}-minutes|Detailed Minutes]].`,
      '',
    ].join('\n');

    const res3 = await applySummaryWithRevisionGuard({
      sessionId,
      summaryPath,
      markdown: v3,
      artifactsDir,
      enrichStatePath,
    });
    assert.equal(res3.written, true);
    assert.equal(res3.spliced, true);
    const onDisk3 = await fsp.readFile(summaryPath, 'utf8');
    assert.match(onDisk3, /\(v3 update\)/);
    assert.match(onDisk3, /- \[x\] \*\*Sam Lee\*\*: Write migration runbook\./);

    // 4. Rerun where Action Items ITSELF changes -> edited section is targeted -> triggers USER_EDITED_SUMMARY!
    const v4 = v3.replace(
      '- [ ] **Alex Rivera**: Review schema PR.',
      '- [ ] **Alex Rivera**: Review schema PR and deploy hotfix.',
    );
    const res4 = await applySummaryWithRevisionGuard({
      sessionId,
      summaryPath,
      markdown: v4,
      artifactsDir,
      enrichStatePath,
    });
    assert.equal(res4.written, false);
    assert.equal(res4.spliced, false);
    assert.equal(res4.needsConfirmation, true);
    assert.equal(res4.errorCode, 'USER_EDITED_SUMMARY');
    assert.equal(await fsp.readFile(summaryPath, 'utf8'), onDisk3);

    // 5. --allow-overwrite-edited archives current file and resets section hashes
    const res5 = await applySummaryWithRevisionGuard({
      sessionId,
      summaryPath,
      markdown: v4,
      artifactsDir,
      enrichStatePath,
      allowOverwriteEdited: true,
    });
    assert.equal(res5.written, true);
    assert.ok(res5.archivedRevisionPath);
    assert.equal(await fsp.readFile(res5.archivedRevisionPath, 'utf8'), onDisk3);
    const state5 = JSON.parse(await fsp.readFile(enrichStatePath, 'utf8'));
    assert.equal(state5.lastGeneratedSummarySha256, sha256Hex(res5.markdown));
  });
});

test('Wave 8: Stage 2 system prompt forbids promoting statement/proposal items into ### Decisions', async () => {
  const { buildSummarizeSystemPrompt } = await import('../src/summarize/index.mjs');

  const minutesWithDecisionAndStatement = {
    schemaVersion: 'minutes.v1',
    sessionId: 'dec-gate_1794330240000',
    title: 'Release Planning',
    transcriptUtterancesSha256: 'f'.repeat(64),
    model: 'local:default',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera', 'Sam Lee'],
    sections: [
      {
        heading: 'Schedule',
        items: [
          {
            id: 'm1',
            speaker: 'Sam Lee',
            modality: 'statement',
            text: 'Launching on Monday is off the table due to QA backlog.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
          {
            id: 'm2',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Hold Thursday release readiness check before picking launch date.',
            context: null,
            owner: 'Alex Rivera',
            dueText: null,
            explicitCommitment: true,
            utteranceIds: ['u002'],
          },
        ],
      },
    ],
    unclearSpans: [],
  };

  const sysPrompt = buildSummarizeSystemPrompt({
    preset: 'auto',
    minutes: minutesWithDecisionAndStatement,
  });

  assert.match(
    sysPrompt,
    /`### Decisions` — optional; include ONLY items marked `decision` in the structured minutes \(never promote `statement` or `proposal` items into `### Decisions`\)\./,
  );
  assert.match(
    sysPrompt,
    /`### Decisions` rule: Include ONLY items marked `decision` in `## Structured Minutes`\. NEVER promote a `statement`, `proposal`, or `open_question`/,
  );
});
