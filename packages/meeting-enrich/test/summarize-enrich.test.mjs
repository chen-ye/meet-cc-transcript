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
        definition: 'Telemetry platform',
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
    'Unable to map Northbridge or North star, check MAP, and inspect fast wreck and ess dee kay.',
    {
      glossary,
      confusionPairs: [{ heard: 'MAP', canonical: 'Minimum Allocation Policy' }],
    },
  );
  assert.equal(
    normText,
    'Unable to map Northbridge or North star, check Minimum Allocation Policy, and inspect FastReq and SDK.',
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
    relTranscriptTarget: relTarget,
    sessionId,
  });

  assert.ok(post.markdown.includes('Unable to map Northbridge with FastReq and SDK'));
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
