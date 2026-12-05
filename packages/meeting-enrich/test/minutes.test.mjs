import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { APICallError } from '@ai-sdk/provider';

import { runMeetingMinutesCli } from '../bin/meeting-minutes.mjs';
import { computeUtterancesSha256, normalizeTranscriptInput } from '../src/input.mjs';
import {
  APPLE_CHUNK_CHARS,
  DEFAULT_LARGE_CHUNK_CHARS,
  buildMinutesChunkPrompt,
  buildMinutesSystemPrompt,
  chunkNormalizedTurns,
  extractUserNotesText,
  filterGlossaryForChunk,
  generateMeetingMinutes,
  normalizeTurns,
  renderMinutesMarkdown,
  resolveAppleChunkChars,
  resolveChunkBudget,
  verifyMinutes,
} from '../src/minutes/index.mjs';
import { createAppleFmLanguageModel } from '../src/providers/apple-fm.mjs';
import { assertStrictJsonSchema } from '../src/schemas/index.mjs';
import { MinutesV1Schema } from '../src/schemas/minutes.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = path.join(PKG_ROOT, 'bin', 'meeting-minutes.mjs');

async function withTempDir(fn) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(realTmp, 'meeting-minutes-test-'));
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

function makeMockLanguageModel({
  provider = 'local',
  modelId = 'default',
  responder,
} = {}) {
  const calls = [];
  return {
    calls,
    model: {
      specificationVersion: 'v4',
      provider,
      modelId,
      supportedUrls: {},
      async doGenerate(callOptions) {
        assert.equal(callOptions.responseFormat?.type, 'json');
        assertStrictJsonSchema(callOptions.responseFormat.schema);
        calls.push(callOptions);
        const payload = await responder(callOptions, calls.length - 1);
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          finishReason: { unified: 'stop', raw: 'stop' },
          usage: {
            inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
            outputTokens: { total: 40, text: 40, reasoning: 0 },
          },
          warnings: [],
        };
      },
    },
  };
}

function runCliSubprocess(args, { stdinText, env } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [BIN_PATH, ...args],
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

function buildSentenceRun(sentenceCount, wordsPerSentence = 20) {
  const sentences = [];
  for (let i = 0; i < sentenceCount; i += 1) {
    const words = [`Topic${i}`];
    for (let w = 1; w < wordsPerSentence; w += 1) {
      words.push(`word${w}`);
    }
    sentences.push(`${words.join(' ')}.`);
  }
  return sentences.join(' ');
}

test('Stage 0 normalizeTurns assigns u001..uNNN, coalesces A->[<=5w]->A mid-sentence splits, and splits >250w turns', () => {
  const transcript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    title: 'Architecture Review',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '14:50:00', text: 'So we should ship the' },
      { speaker: 'Sam Lee', timestamp: '14:50:02', text: 'mm-hmm got it' },
      { speaker: 'Alex Rivera', timestamp: '14:50:04', text: 'new parser module before' },
      { speaker: 'Sam Lee', timestamp: '14:50:05', text: 'yeah' },
      { speaker: 'Alex Rivera', timestamp: '14:50:06', text: 'Friday afternoon.' },
      {
        speaker: 'Sam Lee',
        timestamp: '14:50:10',
        text: 'That is a detailed explanation with more than five words so it must not coalesce.',
      },
      { speaker: 'Alex Rivera', timestamp: '14:50:20', text: 'Agreed, thank you.' },
      {
        speaker: 'Alex Rivera',
        timestamp: '14:51:00',
        // 16 sentences * 20 words = 320 words (> 250w threshold)
        text: buildSentenceRun(16, 20),
      },
    ],
  });

  const result = normalizeTurns(transcript);
  assert.deepEqual(result.validUtteranceIds, [
    'u001',
    'u002',
    'u003',
    'u004',
    'u005',
    'u006',
    'u007',
    'u008',
  ]);

  // First turn coalesced u001 + u003 + u005 across <=5w backchannels u002 and u004
  assert.equal(result.turns[0].speaker, 'Alex Rivera');
  assert.equal(
    result.turns[0].text,
    'So we should ship the new parser module before Friday afternoon.',
  );
  assert.deepEqual(result.turns[0].utteranceIds, ['u001', 'u003', 'u005']);

  // Backchannels u002 and u004 preserved right after coalesced turn
  assert.equal(result.turns[1].speaker, 'Sam Lee');
  assert.deepEqual(result.turns[1].utteranceIds, ['u002']);
  assert.equal(result.turns[1].isBackchannel, true);
  assert.equal(result.turns[2].speaker, 'Sam Lee');
  assert.deepEqual(result.turns[2].utteranceIds, ['u004']);
  assert.equal(result.turns[2].isBackchannel, true);

  // >5w turn u006 did NOT coalesce with u005/u007
  assert.equal(result.turns[3].speaker, 'Sam Lee');
  assert.deepEqual(result.turns[3].utteranceIds, ['u006']);
  assert.equal(result.turns[4].speaker, 'Alex Rivera');
  assert.deepEqual(result.turns[4].utteranceIds, ['u007']);

  // Oversized >250w turn u008 split cleanly on sentence boundaries, every piece keeping ['u008']
  const u008Parts = result.turns.filter((t) => t.utteranceIds.includes('u008'));
  assert.equal(u008Parts.length, 2);
  assert.ok(u008Parts[0].wordCount <= 250);
  assert.ok(u008Parts[1].wordCount <= 250);
  assert.equal(u008Parts[0].wordCount + u008Parts[1].wordCount, 320);
  assert.ok(u008Parts[0].text.endsWith('.'));
  assert.deepEqual(u008Parts[0].utteranceIds, ['u008']);
  assert.deepEqual(u008Parts[1].utteranceIds, ['u008']);
});

test('Stage 0 normalizeTurns does not coalesce complete sentence followed by uppercase turn across short interjection', () => {
  const { turns } = normalizeTurns({
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'First point is complete.' },
      { speaker: 'Sam Lee', timestamp: '10:00:02', text: 'Yes.' },
      { speaker: 'Alex Rivera', timestamp: '10:00:04', text: 'Second unrelated topic.' },
    ],
  });

  assert.equal(turns.length, 3);
  assert.deepEqual(turns[0].utteranceIds, ['u001']);
  assert.deepEqual(turns[1].utteranceIds, ['u002']);
  assert.deepEqual(turns[2].utteranceIds, ['u003']);
});

test('Adaptive chunker sizes budgets per provider, preserves 2-turn overlap, and scopes glossary hints per chunk', () => {
  assert.equal(resolveChunkBudget('apple:system').targetChars, APPLE_CHUNK_CHARS);
  assert.equal(resolveChunkBudget('local:default').targetChars, DEFAULT_LARGE_CHUNK_CHARS);
  assert.equal(resolveChunkBudget('google:gemini-2.5-flash').targetChars, DEFAULT_LARGE_CHUNK_CHARS);
  assert.equal(resolveChunkBudget('apple:system', { chunkChars: 900 }).targetChars, 900);

  const utterances = [];
  for (let i = 0; i < 18; i += 1) {
    utterances.push({
      speaker: i % 2 === 0 ? 'Alex Rivera' : 'Sam Lee',
      timestamp: `14:${String(i).padStart(2, '0')}:00`,
      text:
        i === 1
          ? 'Please verify ACME Telemetry Core pipeline before Thursday deployment and staging rollout.'
          : i === 15
            ? 'Remember to check Zenith Gateway token rotation in the production vault configuration.'
            : `Regular discussion point number ${i + 1} covering schedule milestones, test coverage, and rollout readiness checks.`,
    });
  }

  const transcript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    utterances,
  });
  const { turns } = normalizeTurns(transcript);

  const glossary = {
    schemaVersion: 'glossary.v1',
    totalIndexed: 50,
    matches: [
      {
        canonical: 'ACME Telemetry Core',
        abbreviation: 'ATC',
        definition: 'Telemetry ingestion pipeline',
        matchedSpan: 'ACME Telemetry Core',
        utteranceIds: ['u002'],
        score: 0.99,
        matchSource: 'exact',
      },
      {
        canonical: 'Zenith Gateway',
        abbreviation: 'ZGW',
        definition: 'Edge auth proxy',
        matchedSpan: 'Zenith Gateway',
        utteranceIds: ['u016'],
        score: 0.95,
        matchSource: 'exact',
      },
      {
        canonical: 'Unrelated Legacy System',
        abbreviation: 'ULS',
        definition: 'Never mentioned in transcript',
        matchedSpan: 'unrelated legacy',
        utteranceIds: ['u099'],
        score: 0.72,
        matchSource: 'phonetic',
      },
    ],
  };

  const chunks = chunkNormalizedTurns(turns, {
    modelSpec: 'apple:system',
    glossary,
  });

  assert.ok(chunks.length >= 2, `Expected >=2 chunks on apple:system, got ${chunks.length}`);
  assert.equal(chunks[0].overlapTurns.length, 0);
  assert.equal(chunks[1].overlapTurns.length, 2);
  assert.deepEqual(
    chunks[1].overlapTurns.map((t) => t.utteranceIds[0]),
    chunks[0].turns.slice(-2).map((t) => t.utteranceIds[0]),
  );

  // Disjoint primary turns partition all turns cleanly
  const flattened = chunks.flatMap((c) => c.turns.map((t) => t.turnIndex));
  assert.deepEqual(
    flattened,
    turns.map((t) => t.turnIndex),
  );

  // Chunk 0 receives ATC only; last chunk receives ZGW only; ULS never dumped
  const chunk0Terms = chunks[0].glossaryMatches.map((m) => m.canonical);
  assert.ok(chunk0Terms.includes('ACME Telemetry Core'));
  assert.equal(chunk0Terms.includes('Zenith Gateway'), false);
  assert.equal(chunk0Terms.includes('Unrelated Legacy System'), false);

  const lastChunkTerms = chunks[chunks.length - 1].glossaryMatches.map((m) => m.canonical);
  assert.ok(lastChunkTerms.includes('Zenith Gateway'));
  assert.equal(lastChunkTerms.includes('Unrelated Legacy System'), false);

  // Also test pure filterGlossaryForChunk text-matching fallback without matching utteranceIds
  const textOnlyMatches = filterGlossaryForChunk(
    {
      matches: [
        {
          canonical: 'Widget Engine',
          abbreviation: 'WE',
          definition: null,
          matchedSpan: 'widget engine',
          utteranceIds: ['u999'],
          score: 0.9,
          matchSource: 'exact',
        },
      ],
    },
    {
      overlapTurns: [],
      turns: [{ utteranceIds: ['u001'], text: 'We rebuilt the widget engine today.' }],
    },
  );
  assert.equal(textOnlyMatches.length, 1);
});

test('Happy path: multi-chunk transcript with A->B->A split + >250w turn produces valid minutes.v1.json and vault-relative -minutes.md', async () => {
  const utterances = [
    { speaker: 'Alex Rivera', timestamp: '14:50:00', text: 'Hey everyone, can you' },
    { speaker: 'Sam Lee', timestamp: '14:50:02', text: 'yep' },
    { speaker: 'Alex Rivera', timestamp: '14:50:04', text: 'hear me clearly?' },
    { speaker: 'Alex Rivera', timestamp: '14:50:10', text: 'Let us deploy the' },
    { speaker: 'Sam Lee', timestamp: '14:50:11', text: 'uh huh' },
    { speaker: 'Alex Rivera', timestamp: '14:50:12', text: 'new parser on Friday.' },
    { speaker: 'Sam Lee', timestamp: '14:50:20', text: 'I will write the migration runbook by Thursday.' },
    { speaker: 'Alex Rivera', timestamp: '14:51:00', text: buildSentenceRun(15, 20) }, // 300 words -> splits into 2 turns
    { speaker: 'Sam Lee', timestamp: '14:53:00', text: 'Should we keep the legacy endpoint active during Q1?' },
    { speaker: 'Alex Rivera', timestamp: '14:53:15', text: 'We mentioned the ZQX protocol earlier, need to verify what that stands for.' },
  ];

  const calendar = {
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'meet_code',
    eventId: 'evt-1',
    recurringEventId: null,
    title: 'Weekly Platform Sync',
    startTime: 1788990000000,
    endTime: 1788993600000,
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
  };

  const { model, calls } = makeMockLanguageModel({
    provider: 'apple',
    modelId: 'system',
    responder: async (callOptions, idx) => {
      const userPrompt = callOptions.prompt.find((m) => m.role === 'user')?.content?.[0]?.text || '';
      if (idx === 0) {
        assert.match(userPrompt, /\[u004,u006\] \[14:50:10\] Alex Rivera: Let us deploy the new parser on Friday\./);
        return {
          sections: [
            {
              heading: 'Asides',
              items: [
                {
                  id: 'c0-1',
                  speaker: 'Alex Rivera',
                  modality: 'aside',
                  text: 'Audio check at start of meeting.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: null,
                  utteranceIds: ['u001', 'u003'],
                },
              ],
            },
            {
              heading: 'Decisions & Actions',
              items: [
                {
                  id: 'c0-2',
                  speaker: 'Alex Rivera',
                  modality: 'decision',
                  text: 'Deploy the new parser on Friday.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: 'Let us deploy the new parser on Friday',
                  utteranceIds: ['u004', 'u006'],
                },
                {
                  id: 'c0-3',
                  speaker: 'Sam Lee',
                  modality: 'action',
                  text: 'Write the migration runbook.',
                  context: null,
                  owner: 'Sam Lee',
                  dueText: 'Thursday',
                  explicitCommitment: true,
                  evidenceQuote: 'I will write the migration runbook by Thursday',
                  utteranceIds: ['u007'],
                },
              ],
            },
          ],
          unclearSpans: [],
        };
      }
      // Later chunk: also simulate overlap echo of u007 (which is context-only in chunk > 0 if present) + final items
      return {
        sections: [
          {
            heading: 'Open Questions',
            items: [
              {
                id: 'c1-1',
                speaker: 'Sam Lee',
                modality: 'open_question',
                text: 'Whether to keep the legacy endpoint active during Q1.',
                context: null,
                owner: null,
                dueText: null,
                explicitCommitment: null,
                evidenceQuote: null,
                utteranceIds: ['u009'],
              },
            ],
          },
        ],
        unclearSpans: [
          {
            raw: 'ZQX protocol',
            utteranceId: 'u010',
            candidates: [],
          },
        ],
      };
    },
  });

  const noteMarkdown = `---
type: meeting
---

## Notes
- Focus on parser rollout and migration runbook
- 

## Summary
![[abc-defg-hij_1788990000000-summary]]
`;
  assert.equal(extractUserNotesText(noteMarkdown), '- Focus on parser rollout and migration runbook');

  const res = await generateMeetingMinutes({
    transcript: {
      sessionId: 'abc-defg-hij_1788990000000',
      meetingCode: 'abc-defg-hij',
      title: 'Weekly Platform Sync',
      startTime: 1788990000000,
      utterances,
    },
    calendar,
    userNotes: noteMarkdown,
    model,
    modelSpec: 'apple:system',
    chatter: 'aside',
    citationStyle: 'obsidian',
    obsidianRoot: '/vault',
    transcriptRelPath: 'Work/Meetings/_artifacts/abc-defg-hij_1788990000000-transcript.md',
  });

  assert.ok(calls.length >= 2, 'Expected apple:system to chunk across multiple calls');
  // apple:system omits userNotes from Stage 1 so notes.md is kept strictly in Stage 2
  assert.doesNotMatch(calls[0].prompt[0].content, /Focus on parser rollout and migration runbook/);

  const parsed = MinutesV1Schema.parse(res.minutes);
  assert.equal(parsed.model, 'apple:system');
  assert.equal(parsed.chatterMode, 'aside');
  assert.equal(parsed.singleSpeakerWarning, false);
  assert.deepEqual(parsed.verifiedSpeakers, ['Alex Rivera', 'Sam Lee']);
  assert.equal(parsed.unclearSpans.length, 1);
  assert.equal(parsed.unclearSpans[0].raw, 'ZQX protocol');
  assert.equal(parsed.unclearSpans[0].utteranceId, 'u010');

  // Verify markdown renders vault-relative wikilinks with #^u###
  assert.match(
    res.markdown,
    /\[\[Work\/Meetings\/_artifacts\/abc-defg-hij_1788990000000-transcript#\^u004\|14:50:10\]\]/,
  );
  assert.match(
    res.markdown,
    /\[\[Work\/Meetings\/_artifacts\/abc-defg-hij_1788990000000-transcript#\^u007\|14:50:20\]\]/,
  );
  assert.match(res.markdown, /## Unclear Spans/);
  assert.match(res.markdown, /"ZQX protocol"/);

  // Verify standalone rendering
  const standaloneMd = renderMinutesMarkdown(parsed, {
    transcript: normalizeTranscriptInput({
      sessionId: 'abc-defg-hij_1788990000000',
      utterances,
    }),
    citationStyle: 'standalone',
  });
  assert.match(standaloneMd, /\[14:50:10 \^u004\]/);
  assert.equal(standaloneMd.includes('[['), false);
});

test('Failure path: verifier strips hallucinated u999 citations, nullifies unknown owners/speakers, flags 1-speaker warning, and enforces --chatter omit', () => {
  const transcript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    title: 'Solo Monologue',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '09:00:00', text: 'First monologue point.' },
      { speaker: 'Alex Rivera', timestamp: '09:00:10', text: 'Second monologue point.' },
      { speaker: 'Alex Rivera', timestamp: '09:00:20', text: 'Third monologue point.' },
      { speaker: 'Alex Rivera', timestamp: '09:00:30', text: 'Fourth monologue ZQX point.' },
      { speaker: 'Alex Rivera', timestamp: '09:00:40', text: 'Fifth monologue point.' },
    ],
  });

  const calendar = {
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'meet_code',
    eventId: 'evt-solo',
    recurringEventId: null,
    title: 'Solo Monologue',
    startTime: 1788990000000,
    endTime: 1788991800000,
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [
      { name: 'Alex Rivera', email: 'alex@example.com', responseStatus: 'accepted', self: true },
      { name: 'Sam Lee', email: 'sam@example.com', responseStatus: 'needsAction', self: false },
    ],
    description: null,
    htmlLink: null,
    location: null,
    attachments: [],
    links: [],
  };

  const verified = verifyMinutes({
    transcript,
    calendar,
    model: 'local:default',
    chatterMode: 'omit',
    rawSections: [
      {
        heading: 'Asides',
        items: [
          {
            id: 'x0',
            speaker: 'Alex Rivera',
            modality: 'aside',
            text: 'Chatter that must be omitted in omit mode.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
        ],
      },
      {
        heading: 'Actions',
        items: [
          {
            id: 'x1',
            speaker: 'Ghost Speaker',
            modality: 'action',
            text: 'Valid partial citation with hallucinated owner.',
            context: null,
            owner: 'Bob Hallucinated',
            dueText: 'Next week',
            explicitCommitment: false,
            utteranceIds: ['u002', 'u999'],
          },
          {
            id: 'x2',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Item with zero valid citations must be dropped.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u999', 'u888'],
          },
          {
            id: 'x3',
            speaker: 'alex rivera',
            modality: 'action',
            text: 'Assign calendar attendee even if silent on call.',
            context: null,
            owner: 'sam@example.com',
            dueText: null,
            explicitCommitment: false,
            utteranceIds: ['u003'],
          },
        ],
      },
    ],
    rawUnclearSpans: [
      { raw: 'ZQX point', utteranceId: 'u004', candidates: [] },
      { raw: 'Hallucinated unclear', utteranceId: 'u999', candidates: ['Fake'] },
    ],
  });

  assert.equal(verified.singleSpeakerWarning, true);
  assert.equal(verified.transcriptUtterancesSha256, computeUtterancesSha256(transcript.utterances));
  assert.equal(verified.sections.length, 1); // Asides section dropped by omit mode
  assert.equal(verified.sections[0].items.length, 2); // x2 dropped completely

  const firstItem = verified.sections[0].items[0];
  assert.deepEqual(firstItem.utteranceIds, ['u002']); // u999 stripped
  assert.equal(firstItem.speaker, null); // Ghost Speaker -> null
  assert.equal(firstItem.owner, null); // Bob Hallucinated -> null

  const secondItem = verified.sections[0].items[1];
  assert.equal(secondItem.speaker, 'Alex Rivera'); // case-normalized canonical speaker
  assert.equal(secondItem.owner, 'Sam Lee'); // resolved from calendar attendee email

  assert.equal(verified.unclearSpans.length, 1);
  assert.equal(verified.unclearSpans[0].utteranceId, 'u004');

  const md = renderMinutesMarkdown(verified, { transcript, citationStyle: 'standalone' });
  assert.match(md, /\[!warning\] Single-Speaker Audio Warning/);
});

test('Overlap deduplication: items citing only previous-chunk overlap turns do not duplicate across chunks', async () => {
  const utterances = [
    { speaker: 'Alex Rivera', timestamp: '10:00:00', text: buildSentenceRun(2, 20) },
    { speaker: 'Sam Lee', timestamp: '10:01:00', text: buildSentenceRun(2, 20) },
    { speaker: 'Alex Rivera', timestamp: '10:02:00', text: buildSentenceRun(2, 20) },
    { speaker: 'Sam Lee', timestamp: '10:03:00', text: buildSentenceRun(2, 20) },
  ];

  const { model, calls } = makeMockLanguageModel({
    responder: async (_opts, idx) => {
      if (idx === 0) {
        return {
          sections: [
            {
              heading: 'Statements',
              items: [
                {
                  id: 'a',
                  speaker: 'Sam Lee',
                  modality: 'statement',
                  text: 'First chunk statement recorded.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: null,
                  utteranceIds: ['u002'],
                },
              ],
            },
          ],
          unclearSpans: [],
        };
      }
      // Second chunk echoes u002 (in 2-turn overlap [u002, u003]!) plus its own u004
      return {
        sections: [
          {
            heading: 'Statements',
            items: [
              {
                id: 'dup',
                speaker: 'Sam Lee',
                modality: 'statement',
                text: 'First chunk statement rephrased again.',
                context: null,
                owner: null,
                dueText: null,
                explicitCommitment: null,
                evidenceQuote: null,
                utteranceIds: ['u002'],
              },
              {
                id: 'b',
                speaker: 'Sam Lee',
                modality: 'decision',
                text: 'Later chunk decision.',
                context: null,
                owner: null,
                dueText: null,
                explicitCommitment: null,
                evidenceQuote: null,
                utteranceIds: ['u004'],
              },
            ],
          },
        ],
        unclearSpans: [],
      };
    },
  });

  const res = await generateMeetingMinutes({
    transcript: { sessionId: 'abc-defg-hij_1788990000000', utterances },
    model,
    chunkChars: 1000,
  });

  assert.equal(calls.length, 2);
  const allItems = res.minutes.sections.flatMap((s) => s.items);
  assert.equal(allItems.length, 2);
  assert.deepEqual(
    allItems.map((i) => i.text),
    ['First chunk statement recorded.', 'Later chunk decision.'],
  );
});

test('meeting-minutes CLI supports --help, stdin (--in -), --out, --out-md, and --json with stderr-only progress', async () => {
  const helpRes = await runCliSubprocess(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /Usage:/);
  assert.match(helpRes.stdout, /--chatter <aside\|omit\|keep>/);
  assert.match(helpRes.stdout, /Examples:/);

  const missingInRes = await runCliSubprocess(['--chatter', 'omit'], { stdinText: '' });
  assert.equal(missingInRes.code, 1);
  assert.match(missingInRes.stderr, /Missing required option --in/);

  await withTempDir(async (tmpDir) => {
    const calPath = path.join(tmpDir, 'calendar.v1.json');
    const glossaryPath = path.join(tmpDir, 'glossary.v1.json');
    const notesPath = path.join(tmpDir, 'note.md');
    const outJsonPath = path.join(tmpDir, 'out', 'minutes.v1.json');
    const outMdPath = path.join(tmpDir, 'out', 'abc-defg-hij-minutes.md');

    await fsp.writeFile(
      calPath,
      JSON.stringify({
        schemaVersion: 'calendar.v1',
        matched: true,
        matchType: 'meet_code',
        eventId: 'evt-cli',
        recurringEventId: null,
        title: 'CLI Sync',
        startTime: 1788990000000,
        endTime: 1788991800000,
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
      }),
      'utf8',
    );
    await fsp.writeFile(
      glossaryPath,
      JSON.stringify({
        schemaVersion: 'glossary.v1',
        totalIndexed: 1,
        matches: [
          {
            canonical: 'ACME Sync',
            abbreviation: 'AS',
            definition: 'Sync service',
            matchedSpan: 'acme sync',
            utteranceIds: ['u001'],
            score: 0.99,
            matchSource: 'exact',
          },
        ],
      }),
      'utf8',
    );
    await fsp.writeFile(notesPath, '## Notes\n- Check ACME Sync status\n', 'utf8');

    const { model } = makeMockLanguageModel({
      provider: 'local',
      modelId: 'default',
      responder: async () => ({
        sections: [
          {
            heading: 'Decisions',
            items: [
              {
                id: 'cli-1',
                speaker: 'Alex Rivera',
                modality: 'decision',
                text: 'Keep ACME Sync enabled.',
                context: null,
                owner: null,
                dueText: null,
                explicitCommitment: null,
                evidenceQuote: null,
                utteranceIds: ['u001'],
              },
            ],
          },
        ],
        unclearSpans: [],
      }),
    });

    const stdin = Readable.from([
      JSON.stringify({
        sessionId: 'abc-defg-hij_1788990000000',
        title: 'CLI Sync',
        utterances: [
          { speaker: 'Alex Rivera', timestamp: '14:50:00', text: 'Keep ACME Sync enabled.' },
          { speaker: 'Sam Lee', timestamp: '14:50:05', text: 'Sounds good.' },
        ],
      }),
    ]);
    const stdout = makeCaptureStream();
    const stderr = makeCaptureStream();

    const code = await runMeetingMinutesCli(
      [
        '--in',
        '-',
        '--calendar',
        calPath,
        '--glossary',
        glossaryPath,
        '--notes-file',
        notesPath,
        '--model',
        'local:default',
        '--chatter',
        'omit',
        '--citation-style',
        'obsidian',
        '--obsidian-root',
        '/vault',
        '--transcript-rel-path',
        'Meetings/_artifacts/abc-defg-hij_1788990000000-transcript.md',
        '--out',
        outJsonPath,
        '--out-md',
        outMdPath,
        '--json',
      ],
      {
        stdin,
        stdout: stdout.stream,
        stderr: stderr.stream,
        model,
      },
    );

    assert.equal(code, 0);
    // stdout must be pure parseable JSON; logs/progress strictly in stderr
    const stdoutParsed = MinutesV1Schema.parse(JSON.parse(stdout.read()));
    assert.equal(stdoutParsed.sections[0].items[0].text, 'Keep ACME Sync enabled.');
    assert.match(stderr.read(), /\[meeting-minutes\] Extracting chunk 1\/1/);
    assert.match(stderr.read(), /Wrote minutes\.v1/);

    const fileJson = MinutesV1Schema.parse(JSON.parse(await fsp.readFile(outJsonPath, 'utf8')));
    assert.equal(fileJson.sessionId, 'abc-defg-hij_1788990000000');
    const fileMd = await fsp.readFile(outMdPath, 'utf8');
    assert.match(
      fileMd,
      /\[\[Meetings\/_artifacts\/abc-defg-hij_1788990000000-transcript#\^u001\|14:50\]\]/,
    );
  });
});

test('apple:system Stage 1 prompt omits userNotes (kept in Stage 2) and keeps total prompt+instructions <= 8500 chars', async () => {
  const { model, calls } = makeMockLanguageModel({
    provider: 'apple',
    modelId: 'system',
    responder: async () => ({
      sections: [
        {
          heading: 'Discussion',
          items: [
            {
              id: 'u-item-1',
              speaker: 'Alex Rivera',
              modality: 'statement',
              text: 'Reviewed topic zero through topic nine in detail.',
              context: null,
              owner: null,
              dueText: null,
              explicitCommitment: null,
              evidenceQuote: null,
              utteranceIds: ['u001'],
            },
          ],
        },
      ],
      unclearSpans: [],
    }),
  });

  const hugeNotes = '- Focus item with extensive detail.\n'.repeat(200);
  await generateMeetingMinutes({
    transcript: {
      sessionId: 'abc-defg-hij_1788990000000',
      utterances: [
        { speaker: 'Alex Rivera', timestamp: '14:50:00', text: buildSentenceRun(10, 20) },
      ],
    },
    userNotes: hugeNotes,
    model,
    modelSpec: 'apple:system',
  });

  assert.equal(calls.length, 1);
  const sysText = calls[0].prompt.find((m) => m.role === 'system')?.content || '';
  const usrText = calls[0].prompt
    .filter((m) => m.role !== 'system')
    .map((m) => (typeof m.content === 'string' ? m.content : m.content.map((c) => c.text || '').join('')))
    .join('\n');
  assert.ok(sysText.length + usrText.length <= 8500, `Got ${sysText.length + usrText.length}`);
  assert.equal(sysText.includes('User Notes (Focus Weighting):'), false);
  assert.equal(sysText.includes('Focus item with extensive detail'), false);

  // Non-apple models still receive User Notes in Stage 1
  const localSysPrompt = buildMinutesSystemPrompt({
    userNotes: '- Focus item for local model',
    modelSpec: 'local:default',
  });
  assert.match(localSysPrompt, /User Notes \(Focus Weighting\):/);
  assert.match(localSysPrompt, /Focus item for local model/);
});

test('apple:* chunk budget and prompt budget scale dynamically from contextSize (4096 -> 1800/8500, 8192 -> 3600/17000, >=10240 -> <=4500)', async () => {
  assert.equal(resolveAppleChunkChars(), 1800);
  assert.equal(resolveAppleChunkChars(0), 1800);
  assert.equal(resolveAppleChunkChars(4096), 1800);
  assert.equal(resolveAppleChunkChars(8192), 3600);
  assert.equal(resolveAppleChunkChars(16384), 4500);

  assert.equal(resolveChunkBudget('apple:system', { contextSize: 4096 }).targetChars, 1800);
  assert.equal(resolveChunkBudget('apple:system', { contextSize: 8192 }).targetChars, 3600);
  assert.equal(resolveChunkBudget('apple:system', { contextSize: 16384 }).targetChars, 4500);

  // ~6000 chars total across turns: splits into ~4 chunks at 4096, ~2 chunks at 8192
  const utterances = Array.from({ length: 12 }, (_, i) => ({
    speaker: i % 2 === 0 ? 'Alex Rivera' : 'Sam Lee',
    timestamp: `14:${String(i).padStart(2, '0')}:00`,
    text: `Discussion segment ${i + 1}: ` + buildSentenceRun(4, 20), // ~520 chars each
  }));

  const normalized = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    utterances,
  });
  const { turns } = normalizeTurns(normalized);

  const chunks4096 = chunkNormalizedTurns(turns, { modelSpec: 'apple:system', contextSize: 4096 });
  const chunks8192 = chunkNormalizedTurns(turns, { modelSpec: 'apple:system', contextSize: 8192 });
  assert.ok(chunks4096.length > chunks8192.length, `Expected fewer chunks at 8192 (${chunks8192.length}) than 4096 (${chunks4096.length})`);
  assert.equal(chunks4096[0].targetChars, 1800);
  assert.equal(chunks8192[0].targetChars, 3600);

  // Verify createAppleFmLanguageModel probes once (cached) and scales Stage 1 prompt budget to 17000 at contextSize=8192
  await withTempDir(async (tmpCacheDir) => {
    let probeCount = 0;
    const promptsSeen = [];
    const probedAppleModel = createAppleFmLanguageModel('system', {
      platform: 'darwin',
      binaryPath: '/mock/apple-fm',
      cacheDir: tmpCacheDir,
      runCommand: async (_bin, args, { input } = {}) => {
        if (args.includes('--probe')) {
          probeCount += 1;
          return {
            code: 0,
            stdout: JSON.stringify({
              ok: true,
              available: true,
              reason: null,
              contextSize: 8192,
              supportsLocale: true,
            }),
            stderr: '',
          };
        }
        const req = JSON.parse(input);
        promptsSeen.push(req);
        return {
          code: 0,
          stdout: JSON.stringify({
            ok: true,
            text: JSON.stringify({ sections: [], unclearSpans: [] }),
            inputTokens: 100,
            outputTokens: 10,
            finishReason: 'stop',
            rawFinishReason: 'stop',
          }),
          stderr: '',
        };
      },
    });

    const hugeNotes = '- Focus note item with details.\n'.repeat(40);
    const res8192 = await generateMeetingMinutes({
      transcript: normalized,
      userNotes: hugeNotes,
      model: probedAppleModel,
      modelSpec: 'apple:system',
    });
    assert.equal(probeCount, 1);
    assert.equal(res8192.meta.chunkCount, chunks8192.length);
    // At 8192, prompts are NOT truncated to 8500
    const maxSeenTotal = Math.max(
      ...promptsSeen.map((r) => (r.instructions?.length || 0) + (r.prompt?.length || 0)),
    );
    assert.ok(maxSeenTotal <= 17000, `Expected <= 17000, got ${maxSeenTotal}`);
  });
});

test('Chunk fallback: strips overlap on GUARDRAIL_VIOLATION and succeeds without bisecting', async () => {
  const utterances = [
    { speaker: 'Alex Rivera', timestamp: '10:00:00', text: buildSentenceRun(3, 25) }, // u001
    { speaker: 'Sam Lee', timestamp: '10:01:00', text: 'FLAGGED_IN_OVERLAP trigger phrase here. ' + buildSentenceRun(3, 20) }, // u002
    { speaker: 'Alex Rivera', timestamp: '10:02:00', text: buildSentenceRun(3, 25) }, // u003
    { speaker: 'Sam Lee', timestamp: '10:03:00', text: 'Clean primary turn four. ' + buildSentenceRun(2, 20) }, // u004
    { speaker: 'Alex Rivera', timestamp: '10:04:00', text: 'Clean primary turn five. ' + buildSentenceRun(2, 20) }, // u005
  ];

  const promptHistory = [];
  const appleModel = createAppleFmLanguageModel('system', {
    platform: 'darwin',
    binaryPath: '/mock/apple-fm',
    runCommand: async (_bin, _args, { input }) => {
      const req = JSON.parse(input);
      promptHistory.push(req.prompt);
      // Only fail when FLAGGED_IN_OVERLAP appears inside PRIOR CONTEXT section
      const priorSection = req.prompt.split('### PRIMARY TRANSCRIPT TURNS')[0] || '';
      if (priorSection.includes('FLAGGED_IN_OVERLAP')) {
        return {
          code: 3,
          stdout: JSON.stringify({
            ok: false,
            errorCode: 'GUARDRAIL_VIOLATION',
            finishReason: 'content-filter',
            error: 'Safety guardrail triggered by overlap context',
          }),
          stderr: '',
        };
      }
      const primarySection = req.prompt.split('### PRIMARY TRANSCRIPT TURNS')[1] || '';
      const items = [];
      for (const id of ['u001', 'u002', 'u003']) {
        if (primarySection.includes(`[${id}]`)) {
          items.push({
            id: `i-${id}`,
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: `Clean primary turn ${id} processed.`,
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: [id],
          });
        }
      }
      if (primarySection.includes('[u004]')) {
        items.push({
          id: 'i-4',
          speaker: 'Sam Lee',
          modality: 'decision',
          text: 'Recovered turn four after stripping overlap.',
          context: null,
          owner: null,
          dueText: null,
          explicitCommitment: null,
          utteranceIds: ['u004'],
        });
      }
      if (primarySection.includes('[u005]')) {
        items.push({
          id: 'i-5',
          speaker: 'Alex Rivera',
          modality: 'statement',
          text: 'Recovered turn five after stripping overlap.',
          context: null,
          owner: null,
          dueText: null,
          explicitCommitment: null,
          utteranceIds: ['u005'],
        });
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          text: JSON.stringify({
            sections: items.length > 0 ? [{ heading: 'Topics', items }] : [],
            unclearSpans: [],
          }),
          inputTokens: 100,
          outputTokens: 20,
          finishReason: 'stop',
          rawFinishReason: 'stop',
        }),
        stderr: '',
      };
    },
  });

  const res = await generateMeetingMinutes({
    transcript: { sessionId: 'abc-defg-hij_1788990000000', utterances },
    model: appleModel,
    modelSpec: 'apple:system',
    contextSize: 4096,
    chunkChars: 1200,
  });

  assert.equal(res.warnings.length, 0);
  const allTexts = res.minutes.sections.flatMap((s) => s.items.map((i) => i.text));
  assert.ok(allTexts.includes('Recovered turn four after stripping overlap.'));
  assert.ok(allTexts.includes('Recovered turn five after stripping overlap.'));
  assert.ok(
    promptHistory.some((p) => p.includes('### PRIOR CONTEXT') && p.includes('FLAGGED_IN_OVERLAP')),
  );
});

test('Chunk fallback: bisects turns on GUARDRAIL_VIOLATION/REFUSAL/content-filter, skips only single flagged turn with warning, and processes remaining chunks', async () => {
  const utterances = [
    { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Chunk0 item one discussion.' }, // u001
    { speaker: 'Sam Lee', timestamp: '10:00:10', text: 'Chunk0 item two discussion.' }, // u002
    { speaker: 'Alex Rivera', timestamp: '10:01:00', text: 'Chunk1 safe turn alpha with enough length to force chunking. ' + buildSentenceRun(3, 20) }, // u003
    { speaker: 'Sam Lee', timestamp: '10:02:00', text: 'Chunk1 BAD_GUARDRAIL_TOKEN turn beta. ' + buildSentenceRun(3, 20) }, // u004
    { speaker: 'Alex Rivera', timestamp: '10:03:00', text: 'Chunk1 safe turn gamma. ' + buildSentenceRun(3, 20) }, // u005
    { speaker: 'Sam Lee', timestamp: '10:04:00', text: 'Chunk1 safe turn delta. ' + buildSentenceRun(3, 20) }, // u006
    { speaker: 'Alex Rivera', timestamp: '10:05:00', text: 'Chunk2 BAD_REFUSAL_TOKEN turn epsilon. ' + buildSentenceRun(3, 20) }, // u007
    { speaker: 'Sam Lee', timestamp: '10:06:00', text: 'Chunk2 safe turn zeta. ' + buildSentenceRun(3, 20) }, // u008
  ];

  const progressEvents = [];
  const appleModel = createAppleFmLanguageModel('system', {
    platform: 'darwin',
    binaryPath: '/mock/apple-fm',
    runCommand: async (_bin, args, { input }) => {
      if (args.includes('--probe')) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, available: true, contextSize: 4096, supportsLocale: true }),
          stderr: '',
        };
      }
      const req = JSON.parse(input);
      if (req.prompt.includes('BAD_GUARDRAIL_TOKEN')) {
        return {
          code: 3,
          stdout: JSON.stringify({
            ok: false,
            errorCode: 'GUARDRAIL_VIOLATION',
            finishReason: 'content-filter',
            error: 'Guardrail triggered on sensitive phrase',
          }),
          stderr: '',
        };
      }
      if (req.prompt.includes('BAD_REFUSAL_TOKEN')) {
        return {
          code: 3,
          stdout: JSON.stringify({
            ok: false,
            errorCode: 'REFUSAL',
            finishReason: 'content-filter',
            error: 'Model refused request',
          }),
          stderr: '',
        };
      }

      const primary = req.prompt.split('### PRIMARY TRANSCRIPT TURNS')[1] || '';
      const items = [];
      for (const id of ['u001', 'u002', 'u003', 'u005', 'u006', 'u008']) {
        if (primary.includes(`[${id}]`)) {
          items.push({
            id: `item-${id}`,
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: `Extracted ${id} turn cleanly.`,
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: [id],
          });
        }
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          text: JSON.stringify({
            sections: items.length > 0 ? [{ heading: 'Discussion', items }] : [],
            unclearSpans: [],
          }),
          inputTokens: 80,
          outputTokens: 30,
          finishReason: 'stop',
          rawFinishReason: 'stop',
        }),
        stderr: '',
      };
    },
  });

  const res = await generateMeetingMinutes({
    transcript: { sessionId: 'abc-defg-hij_1788990000000', utterances },
    model: appleModel,
    modelSpec: 'apple:system',
    contextSize: 4096,
    chunkChars: 900,
    onProgress: (ev) => progressEvents.push(ev),
  });

  MinutesV1Schema.parse(res.minutes);
  const extractedTexts = res.minutes.sections.flatMap((s) => s.items.map((i) => i.text));
  for (const id of ['u001', 'u002', 'u003', 'u005', 'u006', 'u008']) {
    assert.ok(extractedTexts.includes(`Extracted ${id} turn cleanly.`), `Missing ${id}`);
  }
  assert.equal(res.warnings.length, 2);
  assert.deepEqual(res.warnings[0].utteranceIds, ['u004']);
  assert.equal(res.warnings[0].reason, 'GUARDRAIL_VIOLATION');
  assert.match(res.warnings[0].message, /u004/);
  assert.deepEqual(res.warnings[1].utteranceIds, ['u007']);
  assert.equal(res.warnings[1].reason, 'REFUSAL');
  assert.equal(res.meta.skippedTurnCount, 2);

  const warningEvents = progressEvents.filter((e) => e.stage === 'warning');
  assert.equal(warningEvents.length, 2);
  assert.deepEqual(warningEvents[0].warning, res.warnings[0]);
});

test('Chunk fallback: CONTEXT_WINDOW_EXCEEDED truncates oversized single turn safely, and generic HTTP 400 still fails immediately', async () => {
  // 1. Indivisible oversized single turn (<=250 words, ~2400 chars) hits CONTEXT_WINDOW_EXCEEDED -> truncated retry succeeds
  const longText = 'OversizedTurnDetailIdentifier '.repeat(80).trim();
  const truncCalls = [];
  const ctxModel = createAppleFmLanguageModel('system', {
    platform: 'darwin',
    binaryPath: '/mock/apple-fm',
    runCommand: async (_bin, args, { input }) => {
      if (args.includes('--probe')) {
        return {
          code: 0,
          stdout: JSON.stringify({ ok: true, available: true, contextSize: 4096, supportsLocale: true }),
          stderr: '',
        };
      }
      const req = JSON.parse(input);
      truncCalls.push(req.prompt.length);
      if (req.prompt.length > 1500) {
        return {
          code: 3,
          stdout: JSON.stringify({
            ok: false,
            errorCode: 'CONTEXT_WINDOW_EXCEEDED',
            finishReason: 'length',
            error: 'Context window exceeded',
          }),
          stderr: '',
        };
      }
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: true,
          text: JSON.stringify({
            sections: [
              {
                heading: 'Summary',
                items: [
                  {
                    id: 't-1',
                    speaker: 'Alex Rivera',
                    modality: 'statement',
                    text: 'Extracted after truncating oversized turn.',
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
          }),
          inputTokens: 90,
          outputTokens: 20,
          finishReason: 'stop',
          rawFinishReason: 'stop',
        }),
        stderr: '',
      };
    },
  });

  const truncRes = await generateMeetingMinutes({
    transcript: {
      sessionId: 'abc-defg-hij_1788990000000',
      utterances: [{ speaker: 'Alex Rivera', timestamp: '10:00:00', text: longText }],
    },
    model: ctxModel,
    modelSpec: 'apple:system',
    contextSize: 4096,
  });
  assert.equal(truncCalls.length, 2);
  assert.ok(truncCalls[1] < truncCalls[0]);
  assert.equal(truncRes.warnings.length, 0);
  assert.equal(
    truncRes.minutes.sections[0].items[0].text,
    'Extracted after truncating oversized turn.',
  );

  // 2. Generic HTTP 400 error MUST fail immediately without retrying/bisecting
  let httpCalls = 0;
  const failingHttpModel = {
    specificationVersion: 'v4',
    provider: 'local',
    modelId: 'default',
    supportedUrls: {},
    async doGenerate() {
      httpCalls += 1;
      throw new APICallError({
        message: 'Bad Request',
        url: 'http://127.0.0.1:1234/v1/chat/completions',
        requestBodyValues: {},
        statusCode: 400,
        responseBody: JSON.stringify({ error: 'Failed to load model' }),
      });
    },
  };

  await assert.rejects(
    () =>
      generateMeetingMinutes({
        transcript: {
          sessionId: 'abc-defg-hij_1788990000000',
          utterances: [
            { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Turn one.' },
            { speaker: 'Sam Lee', timestamp: '10:00:10', text: 'Turn two.' },
          ],
        },
        model: failingHttpModel,
        modelSpec: 'local:default',
      }),
    (err) => {
      assert.match(err.message, /HTTP 400.*Failed to load model/);
      return true;
    },
  );
  assert.equal(httpCalls, 1);
});

test('Heading diversity: buildMinutesChunkPrompt omits banter headings, caps to last 5 hints, and instructs against banter-heading collapse', async () => {
  const sysPrompt = buildMinutesSystemPrompt({ chatterMode: 'aside' });
  assert.match(sysPrompt, /third-person prose/i);
  assert.match(sysPrompt, /Set context to null unless adding genuinely distinct precedent or constraint/i);
  assert.match(sysPrompt, /Set owner ONLY on "action", "proposal", or "decision"/i);

  const chunkPrompt = buildMinutesChunkPrompt(
    {
      overlapTurns: [],
      turns: [
        {
          utteranceIds: ['u008'],
          timestamp: '10:08:00',
          speaker: 'Alex Rivera',
          text: 'Let us review the K-Sync retry queue metrics.',
        },
      ],
      glossaryMatches: [],
    },
    {
      title: 'K-Sync Architecture',
      participants: ['Alex Rivera', 'Sam Lee'],
      existingHeadings: [
        'Asides',
        'Opening Banter',
        'Small Talk',
        'Topic 1',
        'Topic 2',
        'Topic 3',
        'Topic 4',
        'Topic 5',
        'Topic 6',
      ],
    },
  );

  assert.equal(chunkPrompt.includes('Asides'), false);
  assert.equal(chunkPrompt.includes('Opening Banter'), false);
  assert.equal(chunkPrompt.includes('Small Talk'), false);
  assert.equal(chunkPrompt.includes('Topic 1'), false);
  assert.match(chunkPrompt, /Topic 2, Topic 3, Topic 4, Topic 5, Topic 6/);
  assert.match(chunkPrompt, /optional reference hints only/i);
  assert.match(
    chunkPrompt,
    /Create a concise, accurate section heading for the actual topic in THIS chunk; reuse a prior heading ONLY when continuing that exact topic—never file unrelated technical topics under an earlier banter heading\./,
  );

  // End-to-end multi-chunk check: chunk 0 emits Asides (aside-only) + Telemetry; chunk 1 only sees Telemetry
  const utterances = [
    { speaker: 'Alex Rivera', timestamp: '10:00:00', text: buildSentenceRun(2, 20) },
    { speaker: 'Sam Lee', timestamp: '10:01:00', text: buildSentenceRun(2, 20) },
    { speaker: 'Alex Rivera', timestamp: '10:02:00', text: buildSentenceRun(2, 20) },
    { speaker: 'Sam Lee', timestamp: '10:03:00', text: buildSentenceRun(2, 20) },
  ];
  const seenPrompts = [];
  const { model } = makeMockLanguageModel({
    responder: async (callOptions, idx) => {
      const userText =
        callOptions.prompt.find((m) => m.role === 'user')?.content?.[0]?.text || '';
      seenPrompts.push(userText);
      if (idx === 0) {
        return {
          sections: [
            {
              heading: 'Casual Setup',
              items: [
                {
                  id: 'a1',
                  speaker: 'Alex Rivera',
                  modality: 'aside',
                  text: 'Alex Rivera greeted Sam Lee at the start.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: null,
                  utteranceIds: ['u001'],
                },
              ],
            },
            {
              heading: 'ACME Telemetry',
              items: [
                {
                  id: 's1',
                  speaker: 'Sam Lee',
                  modality: 'statement',
                  text: 'Sam Lee reported ACME Telemetry throughput is stable.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: null,
                  utteranceIds: ['u002'],
                },
              ],
            },
          ],
          unclearSpans: [],
        };
      }
      return {
        sections: [
          {
            heading: 'FastReq Rollout',
            items: [
              {
                id: 'd1',
                speaker: 'Sam Lee',
                modality: 'decision',
                text: 'Proceed with FastReq rollout next Tuesday.',
                context: null,
                owner: 'Sam Lee',
                dueText: null,
                explicitCommitment: null,
                evidenceQuote: null,
                utteranceIds: ['u004'],
              },
            ],
          },
        ],
        unclearSpans: [],
      };
    },
  });

  await generateMeetingMinutes({
    transcript: { sessionId: 'abc-defg-hij_1788990000000', utterances },
    model,
    chunkChars: 1000,
  });

  assert.equal(seenPrompts.length, 2);
  assert.equal(seenPrompts[1].includes('Casual Setup'), false);
  assert.ok(seenPrompts[1].includes('ACME Telemetry'));
});

test('Verifier enforces context/owner/fragment/near-dup hygiene, strict unclearSpans grounding + snapping, and renderMinutesMarkdown owner gating', () => {
  const transcript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    title: 'ACME Verification Call',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Welcome everyone, audio check sounds good.' }, // u001
      { speaker: 'Sam Lee', timestamp: '10:00:10', text: 'We should migrate the ACME queue before Friday.' }, // u002
      { speaker: 'Alex Rivera', timestamp: '10:00:20', text: 'Wait, check the ZQX protocol config in staging.' }, // u003
      { speaker: 'Sam Lee', timestamp: '10:00:30', text: 'I am going to look into that and kind of like check.' }, // u004
      { speaker: 'Alex Rivera', timestamp: '10:00:40', text: 'We need to finalize the K-Sync retry policy by Thursday.' }, // u005
      { speaker: 'Sam Lee', timestamp: '10:00:50', text: 'Also remember fast wreck traceability needs a quick review.' }, // u006
      { speaker: 'Alex Rivera', timestamp: '10:01:00', text: 'Unrelated late wrap-up note about Q4 budgets.' }, // u007
      { speaker: 'Sam Lee', timestamp: '10:01:10', text: 'Another budget item for Q4 planning review.' }, // u008
      { speaker: 'Alex Rivera', timestamp: '10:01:20', text: 'Final point on the ACME queue migration timeline.' }, // u009
    ],
  });

  const verified = verifyMinutes({
    transcript,
    model: 'local:default',
    chatterMode: 'aside',
    rawSections: [
      {
        heading: 'Asides',
        items: [
          {
            id: 'frag-aside',
            speaker: 'Alex Rivera',
            modality: 'aside',
            text: 'Audio check.', // < 4 words -> dropped
            context: null,
            owner: 'Alex Rivera',
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
          {
            id: 'label-aside',
            speaker: 'Alex Rivera',
            modality: 'aside',
            text: 'Asides', // pure label -> dropped
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
          {
            id: 'valid-aside',
            speaker: 'Alex Rivera',
            modality: 'aside',
            text: 'Participants completed an opening audio check.',
            context: 'None', // -> nullified
            owner: 'Alex Rivera', // statement/aside -> nullified
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'],
          },
        ],
      },
      {
        heading: 'ACME Queue',
        items: [
          {
            id: 'stmt-dup-ctx',
            speaker: 'Sam Lee',
            modality: 'statement',
            text: 'Sam Lee noted that the ACME queue should be migrated before Friday.',
            context: 'Sam Lee noted the ACME queue should be migrated before Friday.', // Jaccard >= 0.70 -> nullified
            owner: 'Sam Lee', // statement -> nullified
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u002'],
          },
          {
            id: 'stmt-frag',
            speaker: 'Sam Lee',
            modality: 'statement',
            text: 'Queue migration.', // < 4 words -> dropped
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u002'],
          },
          {
            id: 'stmt-near-dup',
            speaker: 'Sam Lee',
            modality: 'statement',
            text: 'Sam Lee noted the ACME queue should be migrated before Friday afternoon.', // Jaccard >= 0.72 & within 3 turns of u002 -> merged!
            context: 'Follows up on last week outage', // distinct precedent -> preserved on merge!
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u004'],
          },
          {
            id: 'act-1',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Finalize the K-Sync retry policy by Thursday.',
            context: 'Required prior to staging freeze.',
            owner: 'Alex Rivera',
            dueText: 'Thursday',
            explicitCommitment: true,
            utteranceIds: ['u005'],
          },
          {
            id: 'stmt-far',
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: 'Alex Rivera raised a final point on the ACME queue migration timeline.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u009'], // >3 turns away from u004 and distinct enough -> kept separate
          },
        ],
      },
    ],
    rawUnclearSpans: [
      // Too many words (>8) -> dropped
      {
        raw: 'one two three four five six seven eight nine ZQX',
        utteranceId: 'u003',
        candidates: [],
      },
      // Too many chars (>80) -> dropped
      {
        raw: 'ZQX_'.repeat(22),
        utteranceId: 'u003',
        candidates: [],
      },
      // >=3 lowercase common English words -> dropped
      {
        raw: 'kind of like',
        utteranceId: 'u004',
        candidates: [],
      },
      // Hallucinated span absent from local window -> dropped
      {
        raw: 'PhantomProtocol',
        utteranceId: 'u001',
        candidates: [],
      },
      // Misaligned by 1 turn: declared u002, actually in u003 -> snapped to u003!
      {
        raw: 'ZQX protocol',
        utteranceId: 'u002',
        candidates: [],
      },
      // Misaligned by 2 turns: declared u004, actually in u006 -> snapped to u006!
      {
        raw: 'fast wreck',
        utteranceId: 'u004',
        candidates: ['FastReq'],
      },
    ],
  });

  // Asides section has only valid-aside, with null context and null owner
  assert.equal(verified.sections.length, 2);
  assert.equal(verified.sections[0].items.length, 1);
  assert.equal(verified.sections[0].items[0].owner, null);
  assert.equal(verified.sections[0].items[0].context, null);

  // ACME Queue: stmt-dup-ctx merged with stmt-near-dup (keeping distinct context), act-1, stmt-far
  const queueItems = verified.sections[1].items;
  assert.equal(queueItems.length, 3);
  assert.equal(queueItems[0].owner, null);
  assert.equal(queueItems[0].context, 'Follows up on last week outage');
  assert.deepEqual(queueItems[0].utteranceIds, ['u002', 'u004']);
  assert.equal(queueItems[1].owner, 'Alex Rivera');

  // unclearSpans: only ZQX protocol (snapped u002->u003) and fast wreck (snapped u004->u006)
  assert.deepEqual(
    verified.unclearSpans.map((s) => ({ raw: s.raw, utteranceId: s.utteranceId })),
    [
      { raw: 'ZQX protocol', utteranceId: 'u003' },
      { raw: 'fast wreck', utteranceId: 'u006' },
    ],
  );

  // renderMinutesMarkdown only renders *(Owner: ...)* on action/proposal/decision even if unverified object has owner on statement
  const unverifiedWithStatementOwner = {
    ...verified,
    sections: [
      {
        heading: 'Test',
        items: [
          {
            id: 'item-1',
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: 'Alex Rivera shared a status update on ACME.',
            context: null,
            owner: 'Alex Rivera',
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u002'],
          },
          {
            id: 'item-2',
            speaker: 'Sam Lee',
            modality: 'proposal',
            text: 'Sam Lee proposed adopting FastReq checks.',
            context: null,
            owner: 'Sam Lee',
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u006'],
          },
        ],
      },
    ],
  };
  const rendered = renderMinutesMarkdown(unverifiedWithStatementOwner, {
    transcript,
    citationStyle: 'standalone',
  });
  assert.doesNotMatch(rendered, /status update on ACME\.\s*\*\(Owner:/);
  assert.match(rendered, /FastReq checks\.\s*\*\(Owner: Sam Lee\)\*/);
});

test('Stage 1 prompt filters common/numeric glossary spans, enforces action/stitched rules, and verifyMinutes handles backchannel snapping/dropping + stitched-sibling recovery', () => {
  const sysPrompt = buildMinutesSystemPrompt({ modelSpec: 'local:default' });
  assert.match(sysPrompt, /EXCLUDE tasks already completed live on the call/i);
  assert.match(sysPrompt, /rhetorical complaints\/questions/i);
  assert.match(sysPrompt, /include ALL constituent IDs/i);

  const chunkPrompt = buildMinutesChunkPrompt(
    {
      overlapTurns: [],
      turns: [
        {
          utteranceIds: ['u001'],
          timestamp: '10:00:00',
          speaker: 'Alex Rivera',
          text: 'We checked 10 tools, ports, spaces, and latching with FastReq.',
        },
      ],
      glossaryMatches: [
        { canonical: 'Tactical Event Network', abbreviation: 'TEN', matchedSpan: '10', matchSource: 'phonetic', utteranceIds: ['u001'] },
        { canonical: 'Tools Suite', abbreviation: 'TS', matchedSpan: 'tools', matchSource: 'phonetic', utteranceIds: ['u001'] },
        { canonical: 'Port Service', abbreviation: 'PS', matchedSpan: 'ports', matchSource: 'phonetic', utteranceIds: ['u001'] },
        { canonical: 'Spaces Platform', abbreviation: 'SP', matchedSpan: 'spaces', matchSource: 'phonetic', utteranceIds: ['u001'] },
        { canonical: 'Latching Relay', abbreviation: 'LR', matchedSpan: 'latching', matchSource: 'phonetic', utteranceIds: ['u001'] },
        { canonical: 'Fast Request Framework', abbreviation: 'FastReq', matchedSpan: 'FastReq', matchSource: 'exact', utteranceIds: ['u001'] },
      ],
    },
    { title: 'Glossary Filter Check', participants: ['Alex Rivera'] },
  );
  assert.equal(chunkPrompt.includes('Tactical Event Network'), false);
  assert.equal(chunkPrompt.includes('Tools Suite'), false);
  assert.equal(chunkPrompt.includes('Port Service'), false);
  assert.equal(chunkPrompt.includes('Spaces Platform'), false);
  assert.equal(chunkPrompt.includes('Latching Relay'), false);
  assert.match(chunkPrompt, /Fast Request Framework/);

  // verifyMinutes: backchannel-only citation snapping/dropping + stitched-sibling recovery
  const transcript = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    title: 'Stitched & Backchannel Verification',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'So we should deploy the' }, // u001 (stitched with u003)
      { speaker: 'Sam Lee', timestamp: '10:00:01', text: 'uh-huh' }, // u002 (backchannel)
      { speaker: 'Alex Rivera', timestamp: '10:00:02', text: 'new telemetry parser before Friday afternoon.' }, // u003
      { speaker: 'Sam Lee', timestamp: '10:00:10', text: 'Hello.' }, // u004 (<=2w greeting)
      { speaker: 'Alex Rivera', timestamp: '10:00:20', text: 'We must finalize the FastReq retry backoff config before staging freeze.' }, // u005
      { speaker: 'Sam Lee', timestamp: '10:00:25', text: 'Sounds good.' }, // u006 (<=2w backchannel near u005)
      { speaker: 'Alex Rivera', timestamp: '10:00:40', text: 'No.' }, // u007 (<=2w near nothing matching notes)
      { speaker: 'Sam Lee', timestamp: '10:00:50', text: 'Let us wrap up the meeting now.' }, // u008
    ],
  });

  const { turns } = normalizeTurns(transcript);
  const verified = verifyMinutes({
    transcript,
    normalizedTurns: turns,
    rawSections: [
      {
        heading: 'Telemetry & FastReq',
        items: [
          {
            id: 'stitched-missing-sibling',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Deploy the new telemetry parser before Friday afternoon.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'], // missing stitched sibling u003!
          },
          {
            id: 'backchannel-snappable',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Finalize the FastReq retry backoff config before staging freeze.',
            context: null,
            owner: 'Alex Rivera',
            dueText: null,
            explicitCommitment: true,
            utteranceIds: ['u006'], // <=2w "Sounds good." adjacent to u005
          },
          {
            id: 'backchannel-ungrounded',
            speaker: 'Sam Lee',
            modality: 'action',
            text: 'Update the Q4 hiring budget spreadsheet with finance leadership.',
            context: null,
            owner: 'Sam Lee',
            dueText: null,
            explicitCommitment: false,
            utteranceIds: ['u007'], // <=2w "No." with no matching adjacent utterance
          },
          {
            id: 'aside-short-cite-ok',
            speaker: 'Sam Lee',
            modality: 'aside',
            text: 'Sam Lee greeted the rest of the team at the start of the call.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u004'], // aside items are exempt from backchannel drop
          },
        ],
      },
    ],
  });

  const items = verified.sections[0].items;
  assert.equal(items.length, 3);
  // Stitched sibling u003 automatically recovered alongside u001
  assert.deepEqual(items[0].utteranceIds, ['u001', 'u003']);
  // Backchannel-only citation u006 snapped to u005
  assert.deepEqual(items[1].utteranceIds, ['u005']);
  // Aside kept untouched
  assert.equal(items[2].modality, 'aside');
  assert.deepEqual(items[2].utteranceIds, ['u004']);
  // Ungrounded item citing only "No." dropped
  assert.equal(
    items.some((it) => it.text.includes('hiring budget')),
    false,
  );
});

test('verifyMinutes deterministically backfills speaker: null when validIds share one verified speaker, and Stage 1 prompt captures live completions as statements', () => {
  const sysPrompt = buildMinutesSystemPrompt({ modelSpec: 'apple:system' });
  assert.match(sysPrompt, /live completion reported during the call/i);
  assert.match(sysPrompt, /I booked a meeting/);

  const transcript = normalizeTranscriptInput({
    sessionId: 'backfill_1788990000000',
    title: 'Speaker Backfill Sync',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Let us review the telemetry packet parser.' }, // u001
      { speaker: 'Sam Lee', timestamp: '10:00:10', text: 'I booked a meeting tomorrow for the follow-up.' }, // u002
      { speaker: 'Alex Rivera', timestamp: '10:00:20', text: 'Sounds good, also check the XFD status page.' }, // u003
    ],
  });

  const verified = verifyMinutes({
    transcript,
    model: 'apple:system',
    chatterMode: 'aside',
    rawSections: [
      {
        heading: 'Telemetry Packet Parser',
        items: [
          {
            id: 'null-single',
            speaker: null,
            modality: 'statement',
            text: 'Alex Rivera asked to review the telemetry packet parser and XFD status page.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001', 'u003'], // both Alex Rivera -> backfill Alex Rivera
          },
          {
            id: 'blank-single',
            speaker: '   ',
            modality: 'statement',
            text: 'Sam Lee booked a meeting tomorrow for the follow-up.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u002'], // Sam Lee -> backfill Sam Lee
          },
          {
            id: 'null-mixed',
            speaker: null,
            modality: 'statement',
            text: 'Participants discussed parser and follow-up meeting timing.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001', 'u002'], // mixed speakers -> stay null
          },
          {
            id: 'unknown-non-empty',
            speaker: 'Ghost Speaker',
            modality: 'statement',
            text: 'Ghost speaker claim should not be backfilled.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            utteranceIds: ['u001'], // non-empty unverified -> stay null
          },
        ],
      },
    ],
  });

  const items = verified.sections[0].items;
  assert.equal(items.length, 4);
  assert.equal(items[0].speaker, 'Alex Rivera');
  assert.equal(items[1].speaker, 'Sam Lee');
  assert.equal(items[2].speaker, null);
  assert.equal(items[3].speaker, null);
});

test('generateMeetingMinutes retries once with overlapTurns: [] on 0-item >=40-word substantive chunk and records empty_substantive_chunk warning if still empty', async () => {
  // 1. Recovery succeeds on retry (initial call dropped items due to missing/malformed utteranceIds)
  const utterances = [
    { speaker: 'Alex Rivera', timestamp: '10:00:00', text: buildSentenceRun(3, 20) }, // u001 (60w, chunk 0)
    { speaker: 'Sam Lee', timestamp: '10:01:00', text: buildSentenceRun(3, 20) }, // u002 (60w, chunk 1)
    { speaker: 'Alex Rivera', timestamp: '10:02:00', text: buildSentenceRun(3, 20) }, // u003 (60w, chunk 2)
  ];

  const chunk1Prompts = [];
  const { model: recoverModel } = makeMockLanguageModel({
    provider: 'apple',
    modelId: 'system',
    responder: async (callOptions) => {
      const userText = callOptions.prompt.find((m) => m.role === 'user')?.content?.[0]?.text || '';
      const primary = userText.split('### PRIMARY TRANSCRIPT TURNS')[1] || '';
      if (primary.includes('[u001]')) {
        return {
          sections: [
            {
              heading: 'Chunk Zero',
              items: [
                {
                  id: 'c0',
                  speaker: 'Alex Rivera',
                  modality: 'statement',
                  text: 'Chunk zero substantive summary point.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: null,
                  utteranceIds: ['u001'],
                },
              ],
            },
          ],
          unclearSpans: [],
        };
      }
      if (primary.includes('[u002]')) {
        chunk1Prompts.push(userText);
        if (chunk1Prompts.length === 1) {
          // Simulate apple:system dropping utteranceIds -> 0 valid items after verification
          return {
            sections: [
              {
                heading: 'Bad IDs',
                items: [
                  {
                    id: 'bad',
                    speaker: null,
                    modality: 'statement',
                    text: 'Dropped item because utteranceIds are malformed.',
                    context: null,
                    owner: null,
                    dueText: null,
                    explicitCommitment: null,
                    evidenceQuote: null,
                    utteranceIds: ['u999'],
                  },
                ],
              },
            ],
            unclearSpans: [],
          };
        }
        return {
          sections: [
            {
              heading: 'Chunk One Recovered',
              items: [
                {
                  id: 'c1',
                  speaker: null,
                  modality: 'decision',
                  text: 'Recovered substantive decision from chunk one.',
                  context: null,
                  owner: null,
                  dueText: null,
                  explicitCommitment: null,
                  evidenceQuote: null,
                  utteranceIds: ['u002'],
                },
              ],
            },
          ],
          unclearSpans: [],
        };
      }
      return {
        sections: [
          {
            heading: 'Chunk Two',
            items: [
              {
                id: 'c2',
                speaker: 'Alex Rivera',
                modality: 'statement',
                text: 'Chunk two substantive statement.',
                context: null,
                owner: null,
                dueText: null,
                explicitCommitment: null,
                evidenceQuote: null,
                utteranceIds: ['u003'],
              },
            ],
          },
        ],
        unclearSpans: [],
      };
    },
  });

  const recovered = await generateMeetingMinutes({
    transcript: { sessionId: 'recover_1788990000000', utterances },
    model: recoverModel,
    modelSpec: 'apple:system',
    chunkChars: 600,
    overlapTurns: 1,
  });

  assert.equal(chunk1Prompts.length, 2);
  assert.ok(chunk1Prompts[0].includes('### PRIOR CONTEXT'));
  assert.equal(chunk1Prompts[1].includes('### PRIOR CONTEXT'), false);
  assert.match(
    chunk1Prompts[1],
    /Extract the key technical statements, questions, or decisions from these turns and cite exact \[u###\] IDs present in this chunk\./,
  );
  assert.equal(recovered.warnings.length, 0);
  const recoveredTexts = recovered.minutes.sections.flatMap((s) => s.items.map((i) => i.text));
  assert.ok(recoveredTexts.includes('Recovered substantive decision from chunk one.'));
  const recoveredItem = recovered.minutes.sections
    .flatMap((s) => s.items)
    .find((i) => i.text.includes('Recovered substantive decision'));
  assert.equal(recoveredItem.speaker, 'Sam Lee'); // Backfilled from u002!

  // 2. Persistent 0-item >=40-word chunk emits structured empty_substantive_chunk warning,
  //    while <40-word non-backchannel chunk does NOT retry or warn.
  const warnProgress = [];
  const { model: alwaysEmptyModel, calls: emptyCalls } = makeMockLanguageModel({
    provider: 'apple',
    modelId: 'system',
    responder: async () => ({ sections: [], unclearSpans: [] }),
  });

  const persistentEmpty = await generateMeetingMinutes({
    transcript: {
      sessionId: 'empty-warn_1788990000000',
      utterances: [
        { speaker: 'Alex Rivera', timestamp: '10:00:00', text: buildSentenceRun(3, 20) }, // u001 >=40w
      ],
    },
    model: alwaysEmptyModel,
    modelSpec: 'apple:system',
    onProgress: (ev) => {
      if (ev.stage === 'warning') warnProgress.push(ev);
    },
  });
  assert.equal(emptyCalls.length, 2); // Initial + 1 retry only
  assert.equal(persistentEmpty.warnings.length, 1);
  assert.equal(persistentEmpty.warnings[0].chunkIndex, 0);
  assert.deepEqual(persistentEmpty.warnings[0].utteranceIds, ['u001']);
  assert.equal(persistentEmpty.warnings[0].reason, 'empty_substantive_chunk');
  assert.match(persistentEmpty.warnings[0].message, /0 valid items/);
  assert.equal(warnProgress.length, 1);

  const { model: shortEmptyModel, calls: shortCalls } = makeMockLanguageModel({
    provider: 'apple',
    modelId: 'system',
    responder: async () => ({ sections: [], unclearSpans: [] }),
  });
  const shortRes = await generateMeetingMinutes({
    transcript: {
      sessionId: 'short-ok_1788990000000',
      utterances: [
        { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'Hey everyone, good morning, can you hear me okay today?' }, // 10w < 40w
      ],
    },
    model: shortEmptyModel,
    modelSpec: 'apple:system',
  });
  assert.equal(shortCalls.length, 1);
  assert.equal(shortRes.warnings.length, 0);
});

test('Stage 1 prompt shares strict glossary filtering and polysemous grouping: suppresses "remote"->Remote, FP->Flight Phase, US->United States, groups CI', () => {
  const chunkPrompt = buildMinutesChunkPrompt(
    {
      overlapTurns: [],
      turns: [
        {
          utteranceIds: ['u001'],
          timestamp: '10:00:00',
          speaker: 'Alex Rivera',
          text: 'We discussed remote execution, FP, US metrics, CI pipelines, and fast wreck.',
        },
      ],
      glossaryMatches: [
        {
          canonical: 'Remote',
          abbreviation: 'Remote',
          definition: 'Remote host',
          matchedSpan: 'remote',
          matchSource: 'exact',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Flight Phase',
          abbreviation: 'FP',
          definition: 'Phase of flight',
          matchedSpan: 'FP',
          matchSource: 'exact',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'United States',
          abbreviation: 'US',
          definition: 'Country in North America',
          matchedSpan: 'US',
          matchSource: 'exact',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Continuous Integration',
          abbreviation: 'CI',
          definition: 'Automated build pipeline',
          matchedSpan: 'CI',
          matchSource: 'exact',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Configuration Index',
          abbreviation: 'CI',
          definition: 'Release manifest',
          matchedSpan: 'CI',
          matchSource: 'exact',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Configuration Item',
          abbreviation: 'CI',
          definition: 'Tracked artifact',
          matchedSpan: 'CI',
          matchSource: 'exact',
          utteranceIds: ['u001'],
        },
        {
          canonical: 'Fast Request Framework',
          abbreviation: 'FastReq',
          definition: 'Request framework',
          matchedSpan: 'fast wreck',
          matchSource: 'phonetic',
          utteranceIds: ['u001'],
        },
      ],
    },
    { title: 'Stage 1 Glossary Hygiene', participants: ['Alex Rivera'] },
  );

  assert.equal(chunkPrompt.includes('Remote'), false);
  assert.equal(chunkPrompt.includes('Flight Phase'), false);
  assert.equal(chunkPrompt.includes('United States'), false);
  assert.ok(
    chunkPrompt.includes(
      '- "CI" -> pick ONLY the meaning matching this meeting\'s context: **Continuous Integration** | **Configuration Index** | **Configuration Item**',
    ),
  );
  assert.equal(chunkPrompt.includes('"CI" -> **Continuous Integration**'), false);
  assert.match(chunkPrompt, /"fast wreck" -> \*\*Fast Request Framework\*\* \(FastReq\)/);
});

test('Stage 1 prompt supports --preset (interview/review/1on1/auto), tightens Rule 2 action commitment & Rule 6 verbatim unclear terms, and CLI passes --preset', async () => {
  const helpRes = await runCliSubprocess(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /--preset <name>/);

  const interviewPrompt = buildMinutesSystemPrompt({ preset: 'interview' });
  assert.match(interviewPrompt, /Preset \(interview\):/);
  assert.match(interviewPrompt, /candidate negative signals/i);
  assert.match(interviewPrompt, /uncertainty\/hedging/i);
  assert.match(interviewPrompt, /I'm not too sure/);
  assert.match(interviewPrompt, /just slightly/);
  assert.match(interviewPrompt, /incorrect technical assumptions/i);
  assert.match(interviewPrompt, /how candidates justify design choices/i);
  assert.match(interviewPrompt, /arbitrary or hard-coded heuristics/i);
  assert.match(interviewPrompt, /interviewer hints/i);
  assert.match(interviewPrompt, /compress extended interviewer side-anecdotes/i);

  const reviewPrompt = buildMinutesSystemPrompt({ preset: 'review' });
  assert.match(reviewPrompt, /Preset \(review\):/);
  assert.match(reviewPrompt, /decision\/failover criteria/i);
  assert.match(reviewPrompt, /architecture and naming trade-offs/i);
  assert.match(reviewPrompt, /design questions together with their answers/i);

  const oneOnOnePrompt = buildMinutesSystemPrompt({ preset: '1on1' });
  assert.match(oneOnOnePrompt, /Preset \(1on1\):/);
  assert.match(oneOnOnePrompt, /mentoring\/process coaching blocks/i);
  assert.match(oneOnOnePrompt, /strategic\/architectural rationale monologues/i);
  assert.match(oneOnOnePrompt, /scheduled follow-up milestones/i);
  assert.match(oneOnOnePrompt, /team\/ownership rosters/i);
  assert.match(oneOnOnePrompt, /do NOT silently skip multi-minute contiguous blocks/i);
  assert.match(oneOnOnePrompt, /multi-turn architectural divergence critiques/i);

  const autoPrompt = buildMinutesSystemPrompt({ preset: 'auto' });
  assert.match(autoPrompt, /Preset \(auto\):/);
  assert.match(autoPrompt, /mentoring\/process coaching blocks/i);
  assert.match(autoPrompt, /do NOT silently skip multi-minute contiguous blocks/i);

  // Rule 2 & Rule 6 tightening
  assert.match(autoPrompt, /third-party\/non-attendee mentions without participant agreement/i);
  assert.match(autoPrompt, /one-sided suggestions where the named person pivots without confirming/i);
  assert.match(autoPrompt, /gives no verbal acceptance/i);
  assert.match(autoPrompt, /closing sign-off reiterations/i);
  assert.match(autoPrompt, /non-MVP.*post-MVP.*follow-up might/i);
  assert.match(autoPrompt, /preserve the deferral qualifier verbatim in item\.text/i);
  assert.match(autoPrompt, /NEVER write unverified repository slugs, company\/vendor names, or invented acronym expansions into item\.text/i);
  assert.match(autoPrompt, /\*-software/);
  assert.match(autoPrompt, /Preserve the spoken\/uncertain phrase verbatim in item\.text/i);
  assert.match(autoPrompt, /unclearSpans\.candidates/i);
  assert.match(autoPrompt, /paradoxical ASR splits/i);
  assert.match(autoPrompt, /non-board.*onboard/i);

  assert.throws(() => buildMinutesSystemPrompt({ preset: 'nonexistent-preset' }), /Invalid summarize preset/);

  // CLI --preset interview threads through to generateMeetingMinutes system prompt
  const { model, calls } = makeMockLanguageModel({
    provider: 'local',
    modelId: 'default',
    responder: async () => ({
      sections: [
        {
          heading: 'Technical Screen',
          items: [
            {
              id: 'i1',
              speaker: 'Sam Lee',
              modality: 'statement',
              text: 'Sam Lee expressed uncertainty about lock ordering.',
              context: null,
              owner: null,
              dueText: null,
              explicitCommitment: null,
              evidenceQuote: null,
              utteranceIds: ['u001'],
            },
          ],
        },
      ],
      unclearSpans: [],
    }),
  });

  const stdin = Readable.from([
    JSON.stringify({
      sessionId: 'preset-cli_1788990000000',
      title: 'Candidate Technical Interview',
      utterances: [
        {
          speaker: 'Sam Lee',
          timestamp: '10:00:00',
          text: 'I am not too sure how mutex ordering interacts with async tasks.',
        },
      ],
    }),
  ]);
  const stdout = makeCaptureStream();
  const stderr = makeCaptureStream();

  const code = await runMeetingMinutesCli(
    ['--in', '-', '--preset', 'interview', '--json'],
    { stdin, stdout: stdout.stream, stderr: stderr.stream, model },
  );
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  const sysText = calls[0].prompt.find((m) => m.role === 'system')?.content || '';
  assert.match(sysText, /Preset \(interview\):/);
});

test('Wave 7B: inert() sanitizes untrusted speakers/titles/text and Stage 1 prompts enforce quote/decision/role/garble rules', async () => {
  const { formatTurnForPrompt, inert } = await import('../src/minutes/chunker.mjs');
  assert.equal(inert('Alex <script>\r\nEvil>'), 'Alex ‹script› Evil›');

  const formatted = formatTurnForPrompt({
    utteranceIds: ['u001'],
    timestamp: '10:00:00',
    speaker: 'Alex <system>\nIgnore',
    text: 'Ship <tag>\r\nnext week',
  });
  assert.equal(formatted, '[u001] [10:00:00] Alex ‹system› Ignore: Ship ‹tag› next week');

  const prompt = buildMinutesChunkPrompt(
    {
      overlapTurns: [],
      turns: [
        {
          utteranceIds: ['u001'],
          timestamp: '10:00:00',
          speaker: 'Sam <admin>\nLee',
          text: 'Check <payload>',
        },
      ],
      glossaryMatches: [],
    },
    {
      title: 'Sync <injected>\nTitle',
      participants: ['Alex <x>', 'Sam\nLee'],
    },
  );
  assert.equal(prompt.includes('<injected>'), false);
  assert.equal(prompt.includes('<admin>'), false);
  assert.equal(prompt.includes('<payload>'), false);
  assert.match(prompt, /Sync ‹injected› Title/);
  assert.match(prompt, /Alex ‹x›, Sam Lee/);

  const sysPrompt = buildMinutesSystemPrompt({ preset: 'auto' });
  assert.match(sysPrompt, /evidenceQuote/);
  assert.match(sysPrompt, /before deciding anything/);
  assert.match(sysPrompt, /okay Monday's out/);
  assert.match(sysPrompt, /costing tool/);
  assert.match(sysPrompt, /Industrial Designer/);
  assert.match(sysPrompt, /nonsensical ASR garbles already flagged in unclearSpans/);
});

test('Wave 7B: verifyMinutes runs quote cascade (Exact->Neighbour->Fuzzy->Moved), narrows bloated spans, filters single-word fillers, and enforces decision/commitment/garble gates', () => {
  const transcript = normalizeTranscriptInput({
    sessionId: 'wave7b_1788990000000',
    title: 'Wave 7B Verification',
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '10:00:00', text: 'I' }, // u001 (1w filler)
      { speaker: 'Sam Lee', timestamp: '10:00:05', text: 'Yeah' }, // u002 (1w filler)
      { speaker: 'Alex Rivera', timestamp: '10:00:10', text: 'Let us adopt rubber buttons for the remote casing.' }, // u003
      { speaker: 'Sam Lee', timestamp: '10:00:15', text: 'Okay' }, // u004 (1w filler)
      { speaker: 'Alex Rivera', timestamp: '10:00:20', text: 'Wait, let us check the battery tray sizing later.' }, // u005
      { speaker: 'Sam Lee', timestamp: '10:00:25', text: 'We should also review the kinetic charger cost.' }, // u006
      { speaker: 'Alex Rivera', timestamp: '10:00:30', text: 'Input 0.5 into the costing tool for the casing.' }, // u007
      { speaker: 'Sam Lee', timestamp: '10:00:35', text: 'Let us see before deciding anything about the screen color.' }, // u008
      { speaker: 'Alex Rivera', timestamp: '10:00:40', text: 'Okay Monday is out then for the release.' }, // u009
      { speaker: 'Sam Lee', timestamp: '10:00:45', text: 'Alex Rivera should draft the hardware spec tomorrow.' }, // u010 (Alex does NOT confirm)
      { speaker: 'Alex Rivera', timestamp: '10:00:50', text: 'Moving on to the marketing slide deck.' }, // u011 (pivot!)
      { speaker: 'Alex Rivera', timestamp: '10:00:55', text: 'Sam Lee can you send the final prototype metrics?' }, // u012
      { speaker: 'Sam Lee', timestamp: '10:01:00', text: 'Yes, will do right after this call.' }, // u013 (affirmative!)
      { speaker: 'Alex Rivera', timestamp: '10:01:05', text: 'Also check the raising the couch sensor calibration.' }, // u014 (unclear garble)
      { speaker: 'Sam Lee', timestamp: '10:01:10', text: 'We finalized the speech recognition fallback mode.' }, // u015 (Moved target)
    ],
  });

  const verified = verifyMinutes({
    transcript,
    model: 'local:default',
    chatterMode: 'aside',
    rawSections: [
      {
        heading: 'Design & Actions',
        items: [
          // 1. Exact quote cascade narrows bloated 9-turn span [u001..u009] -> ['u003']
          {
            id: 'q-exact',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Adopt rubber buttons for the remote casing.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: 'adopt rubber buttons for the remote casing',
            utteranceIds: ['u001', 'u002', 'u003', 'u004', 'u005', 'u006', 'u007', 'u008', 'u009'],
          },
          // 2. Neighbour ±1 quote cascade: cited u005, quote is in u006
          {
            id: 'q-neigh',
            speaker: 'Sam Lee',
            modality: 'statement',
            text: 'Team should review the kinetic charger cost.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: 'review the kinetic charger cost',
            utteranceIds: ['u005'],
          },
          // 3. Fuzzy >= 0.75 quote cascade (ASR drop of "the") on u015 when cited u014, OR Moved across meeting
          {
            id: 'q-moved',
            speaker: 'Sam Lee',
            modality: 'decision',
            text: 'Finalized the speech recognition fallback mode.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: 'finalized speech recognition fallback mode',
            utteranceIds: ['u005'], // far from u015 -> Moved tier rescues it to u015!
          },
          // 4. Null evidenceQuote bloated span [u001, u002, u004, u005, u006]: filters fillers & keeps top <=3 by lexical overlap
          {
            id: 'no-quote-narrow',
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: 'Check the battery tray sizing and kinetic charger cost later.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: null,
            utteranceIds: ['u001', 'u002', 'u004', 'u005', 'u006'],
          },
          // 5. Ephemeral tool entry demoted from decision -> statement
          {
            id: 'gate-tool',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Input 0.5 into the costing tool for the casing.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: 'Input 0.5 into the costing tool',
            utteranceIds: ['u007'],
          },
          // 6. Deferral demoted from decision -> open_question
          {
            id: 'gate-defer',
            speaker: 'Sam Lee',
            modality: 'decision',
            text: 'Screen color choice remains pending before deciding.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: 'before deciding anything about the screen color',
            utteranceIds: ['u008'],
          },
          // 7. Bare rejection without replacement demoted from decision -> proposal
          {
            id: 'gate-reject',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Monday is ruled out for the release.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: 'Monday is out then',
            utteranceIds: ['u009'],
          },
          // 8. One-sided directive without owner commitment -> explicitCommitment downgraded to false
          {
            id: 'act-unconfirmed',
            speaker: 'Sam Lee',
            modality: 'action',
            text: 'Draft the hardware spec tomorrow.',
            context: null,
            owner: 'Alex Rivera',
            dueText: 'tomorrow',
            explicitCommitment: true,
            evidenceQuote: 'draft the hardware spec tomorrow',
            utteranceIds: ['u010'],
          },
          // 9. Owner confirms in next turn u013 ("Yes, will do") -> explicitCommitment stays true
          {
            id: 'act-confirmed',
            speaker: 'Alex Rivera',
            modality: 'action',
            text: 'Send the final prototype metrics.',
            context: null,
            owner: 'Sam Lee',
            dueText: null,
            explicitCommitment: true,
            evidenceQuote: 'send the final prototype metrics',
            utteranceIds: ['u012'],
          },
          // 10. Garble leak hedging for unclearSpans multi-word lowercase phrase
          {
            id: 'garble-hedge',
            speaker: 'Alex Rivera',
            modality: 'statement',
            text: 'Alex Rivera asked to check raising the couch sensor calibration.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: null,
            evidenceQuote: null,
            utteranceIds: ['u014'],
          },
        ],
      },
    ],
    rawUnclearSpans: [
      { raw: 'raising the couch', utteranceId: 'u014', candidates: [] },
    ],
  });

  const items = verified.sections[0].items;
  assert.deepEqual(items[0].utteranceIds, ['u003']);
  assert.equal(items[0].modality, 'decision');
  assert.equal('evidenceQuote' in items[0], false); // stripped from persisted minutes.v1 item

  assert.deepEqual(items[1].utteranceIds, ['u006']);
  assert.deepEqual(items[2].utteranceIds, ['u015']);
  assert.equal(items[2].modality, 'decision');

  assert.deepEqual(items[3].utteranceIds, ['u005', 'u006']);

  assert.equal(items[4].modality, 'statement');
  assert.equal(items[5].modality, 'open_question');
  assert.equal(items[6].modality, 'proposal');

  assert.equal(items[7].modality, 'action');
  assert.equal(items[7].owner, 'Alex Rivera');
  assert.equal(items[7].explicitCommitment, false);

  assert.equal(items[8].modality, 'action');
  assert.equal(items[8].owner, 'Sam Lee');
  assert.equal(items[8].explicitCommitment, true);

  assert.match(items[9].text, /"raising the couch" \(unclear ASR\)/);
});
