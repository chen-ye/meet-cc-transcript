import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { APICallError } from '@ai-sdk/provider';
import { Output, RetryError, generateText } from 'ai';

import {
  DEFAULT_LOCAL_BASE_URL,
  DEFAULT_LOCAL_MODEL,
  loadEnrichConfig,
  redactEnrichConfig,
  resolveEnvToken,
} from '../src/config.mjs';
import {
  formatUtteranceCitation,
  normalizeTranscriptInput,
  readTranscriptInput,
} from '../src/input.mjs';
import {
  convertV4PromptToAppleInput,
  createAppleFmLanguageModel,
  ensureAppleFmBinary,
  getAppleFmBinaryInfo,
  probeAppleFoundationModels,
} from '../src/providers/apple-fm.mjs';
import {
  createMeetingProviderRegistry,
  formatEnrichError,
  parseModelSpec,
  sanitizeUrlForError,
  wrapEnrichError,
} from '../src/providers/registry.mjs';
import {
  CalendarV1Schema,
  GlossaryV1Schema,
  LinksAgentOutputSchema,
  LinksV1Schema,
  MinutesChunkOutputSchema,
  MinutesV1Schema,
  assertStrictJsonSchema,
  toStrictJsonSchema,
} from '../src/schemas/index.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function withTempDir(fn) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(realTmp, 'meeting-enrich-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

test('Zod v4 schemas produce strict JSON schemas with every property in required[]', async () => {
  const schemas = [
    ['CalendarV1Schema', CalendarV1Schema],
    ['GlossaryV1Schema', GlossaryV1Schema],
    ['MinutesChunkOutputSchema', MinutesChunkOutputSchema],
    ['MinutesV1Schema', MinutesV1Schema],
    ['LinksAgentOutputSchema', LinksAgentOutputSchema],
    ['LinksV1Schema', LinksV1Schema],
  ];

  for (const [name, schema] of schemas) {
    const jsonSchema = toStrictJsonSchema(schema);
    assert.doesNotThrow(
      () => assertStrictJsonSchema(jsonSchema),
      `${name} must satisfy strictJsonSchema`,
    );

    const outRf = await Output.object({ schema }).responseFormat;
    assert.equal(outRf.type, 'json');
    assert.doesNotThrow(
      () => assertStrictJsonSchema(outRf.schema),
      `${name} Output.object responseFormat must satisfy strictJsonSchema`,
    );
  }
});

test('Zod v4 schemas validate canonical v1 payloads and reject missing nullable keys', () => {
  const cal = CalendarV1Schema.parse({
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'meet_code',
    eventId: 'evt_123',
    recurringEventId: null,
    title: 'Weekly Sync',
    startTime: 1788990000000,
    endTime: 1788993600000,
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [
      {
        name: 'Alex Rivera',
        email: 'alex@example.com',
        responseStatus: 'accepted',
        self: true,
      },
    ],
    description: null,
    htmlLink: null,
    location: null,
    attachments: [],
    links: [],
  });
  assert.equal(cal.title, 'Weekly Sync');

  const richCal = CalendarV1Schema.parse({
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'time-window',
    eventId: 'evt_456',
    recurringEventId: 'rec_456',
    title: 'AtlasDB Architecture Sync',
    startTime: 1788990000000,
    endTime: 1788993600000,
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [],
    description: 'Review PROJ-412',
    htmlLink: 'https://www.google.com/calendar/event?eid=456',
    location: 'Room 4B',
    attachments: [
      {
        title: 'AtlasDB Design Doc',
        fileUrl: 'https://docs.google.com/document/d/doc-atlas-123/edit',
        fileId: 'doc-atlas-123',
        mimeType: 'application/vnd.google-apps.document',
      },
    ],
    links: ['https://docs.google.com/document/d/doc-atlas-123/edit'],
  });
  assert.equal(richCal.attachments[0].fileId, 'doc-atlas-123');

  const glossary = GlossaryV1Schema.parse({
    schemaVersion: 'glossary.v1',
    totalIndexed: 12,
    matches: [
      {
        canonical: 'ACME Core',
        abbreviation: 'AC',
        definition: null,
        matchedSpan: 'ack me core',
        utteranceIds: ['u001'],
        score: 0.94,
        matchSource: 'phonetic',
      },
    ],
  });
  assert.equal(glossary.matches.length, 1);

  const minutes = MinutesV1Schema.parse({
    schemaVersion: 'minutes.v1',
    sessionId: 'abc-defg-hij_1788990000000',
    title: 'Weekly Sync',
    transcriptUtterancesSha256: 'deadbeef',
    model: 'local:default',
    chatterMode: 'aside',
    singleSpeakerWarning: false,
    verifiedSpeakers: ['Alex Rivera'],
    sections: [
      {
        heading: 'Decisions',
        items: [
          {
            id: 'item-1',
            speaker: 'Alex Rivera',
            modality: 'decision',
            text: 'Ship the schema module first.',
            context: null,
            owner: null,
            dueText: null,
            explicitCommitment: true,
            utteranceIds: ['u001'],
          },
        ],
      },
    ],
    unclearSpans: [],
  });
  assert.equal(minutes.sections[0].items[0].utteranceIds[0], 'u001');

  const links = LinksV1Schema.parse({
    schemaVersion: 'links.v1',
    sessionId: 'abc-defg-hij_1788990000000',
    agent: 'opencode',
    cues: [
      {
        id: 'cue-1',
        kind: 'implicit_artifact',
        text: 'Referenced the onboarding checklist.',
        utteranceIds: ['u002'],
      },
    ],
    verified: [
      {
        cueId: 'cue-1',
        relation: 'resolves_reference',
        target: {
          source: 'vault',
          id: 'Docs/Onboarding.md',
          title: 'Onboarding Checklist',
          url: null,
          status: null,
          updatedAt: null,
        },
        evidenceQuote: 'Step 2: install meet-sink',
        rationale: 'Matches the checklist discussed at 14:51.',
        utteranceIds: ['u002'],
      },
    ],
    possibleRelated: [],
    trace: {
      steps: 2,
      toolCalls: 1,
      rejectedCount: 0,
      durationMs: 420,
    },
  });
  assert.equal(links.verified.length, 1);

  assert.throws(() =>
    MinutesChunkOutputSchema.parse({
      sections: [
        {
          heading: 'Decisions',
          items: [
            {
              id: 'item-1',
              speaker: 'Alex Rivera',
              modality: 'decision',
              text: 'Missing nullable fields should fail.',
              utteranceIds: ['u001'],
            },
          ],
        },
      ],
      unclearSpans: [],
    }),
  );
});

function formatHmsLocal(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

test('normalizeTranscriptInput accepts meet-sink, userscript export, bare utterances, and stdin', async () => {
  const meetSink = normalizeTranscriptInput({
    sessionId: 'abc-defg-hij_1788990000000',
    meetingCode: 'abc-defg-hij',
    title: 'Design Review',
    startTime: 1788990000000,
    utterances: [
      { speaker: 'Alex Rivera', timestamp: '14:50:00', text: 'First line.' },
      { speaker: 'Sam Lee', startMs: 1788990008000, text: 'Second line.' },
    ],
  });
  assert.equal(meetSink.sourceFormat, 'meet-sink');
  assert.equal(meetSink.utterances[0].utteranceId, 'u001');
  assert.equal(meetSink.utterances[1].utteranceId, 'u002');
  assert.deepEqual(meetSink.speakers, ['Alex Rivera', 'Sam Lee']);
  assert.match(meetSink.utterancesSha256, /^[0-9a-f]{64}$/);

  const userscript = normalizeTranscriptInput({
    meetingTitle: 'Meet - abc-defg-hij',
    meetingCode: 'abc-defg-hij',
    generatedAt: '2026-09-09T22:00:00.000Z',
    utterances: [{ speaker: 'Alex Rivera', timestamp: '14:50:00', text: 'Hello' }],
  });
  assert.equal(userscript.sourceFormat, 'userscript-export');
  assert.equal(userscript.title, 'Meet - abc-defg-hij');
  assert.equal(userscript.utterances[0].utteranceId, 'u001');

  const bare = normalizeTranscriptInput({
    utterances: [{ text: 'Bare utterance' }],
  });
  assert.equal(bare.sourceFormat, 'bare');
  assert.equal(bare.utterances[0].speaker, 'Speaker');
  assert.equal(bare.utterances[0].timestamp, '00:00:00');

  const stdinStream = Readable.from([
    JSON.stringify({ utterances: [{ speaker: 'Alex', text: 'From stdin' }] }),
  ]);
  const fromStdin = await readTranscriptInput('-', { stdin: stdinStream });
  assert.equal(fromStdin.utterances[0].text, 'From stdin');

  assert.throws(() => normalizeTranscriptInput(''), /empty/i);
  assert.throws(() => normalizeTranscriptInput('{bad'), /Invalid transcript JSON/);
  assert.throws(() => normalizeTranscriptInput({ title: 'No utterances' }), /utterances/);
  assert.throws(
    () => normalizeTranscriptInput({ utterances: [{ speaker: 'Alex' }] }),
    /missing string "text"/i,
  );

  // Timestamp drift repair: when endMs - startMs > 15_000 and timestamp tracks endMs, normalize to startMs
  const driftStartMs = 1788990000000;
  const driftEndMs = driftStartMs + 25_000;
  const drifted = normalizeTranscriptInput({
    utterances: [
      {
        speaker: 'Alex Rivera',
        startMs: driftStartMs,
        endMs: driftEndMs,
        timestamp: formatHmsLocal(driftEndMs),
        text: 'Long multi-sentence turn.',
      },
      {
        speaker: 'Sam Lee',
        startMs: driftStartMs,
        endMs: driftStartMs + 4_000,
        timestamp: formatHmsLocal(driftStartMs + 4_000),
        text: 'Short turn under 15s stays untouched.',
      },
      {
        speaker: 'Jordan Lee',
        startMs: driftStartMs,
        endMs: driftEndMs,
        timestamp: '14:50:00',
        text: 'Synthetic non-endMs timestamp stays intact.',
      },
    ],
  });
  assert.equal(drifted.utterances[0].timestamp, formatHmsLocal(driftStartMs));
  assert.equal(drifted.utterances[1].timestamp, formatHmsLocal(driftStartMs + 4_000));
  assert.equal(drifted.utterances[2].timestamp, '14:50:00');
});

test('formatUtteranceCitation formats vault-relative sub-vault wikilinks and standalone citations', () => {
  const wikilink = formatUtteranceCitation(
    { utteranceId: 'u042', timestamp: '14:50:00' },
    {
      citationStyle: 'obsidian',
      sessionId: 'abc-defg-hij_1788990000000',
      obsidianRoot: '/vault',
      artifactsDir: '/vault/Work/Meetings/_artifacts',
    },
  );
  assert.equal(
    wikilink,
    '[[Work/Meetings/_artifacts/abc-defg-hij_1788990000000-transcript#^u042|14:50]]',
  );

  const standalone = formatUtteranceCitation(
    { utteranceId: 'u042', timestamp: '14:50:00' },
    {
      citationStyle: 'standalone',
      sessionId: 'abc-defg-hij_1788990000000',
      obsidianRoot: '/vault',
      artifactsDir: '/vault/Work/Meetings/_artifacts',
    },
  );
  assert.equal(standalone, '[14:50 ^u042]');

  const degraded = formatUtteranceCitation(
    { utteranceId: 'u007', timestamp: '09:15:30' },
    { citationStyle: 'auto' },
  );
  assert.equal(degraded, '[09:15:30 ^u007]');
});

test('loadEnrichConfig expands ~/, resolves $ENV_VAR tokens, sets local:default, and redacts secrets', async () => {
  await withTempDir(async (tmpDir) => {
    const fakeHome = path.join(tmpDir, 'home');
    await fsp.mkdir(fakeHome, { recursive: true });

    const env = {
      GOOGLE_GENERATIVE_AI_API_KEY: 'test-google-secret',
      CUSTOM_TOKEN: 'test-custom-secret',
    };

    // Missing config uses defaults cleanly
    const defaultLoaded = await loadEnrichConfig({ env, homeDir: fakeHome });
    assert.equal(defaultLoaded.exists, false);
    assert.equal(defaultLoaded.config.minutes.model, DEFAULT_LOCAL_MODEL);
    assert.equal(defaultLoaded.config.summarize.model, DEFAULT_LOCAL_MODEL);
    assert.equal(defaultLoaded.config.providers.local.baseURL, DEFAULT_LOCAL_BASE_URL);
    assert.equal(defaultLoaded.config.cacheDir, path.join(fakeHome, '.cache', 'meeting-enrich'));
    assert.deepEqual(defaultLoaded.config.link.allowedReadRoots, []);
    assert.deepEqual(defaultLoaded.config.glossary.implicit, {
      enabled: false,
      vault: true,
      workspaceRoots: [],
      calendarWindowDays: 14,
      maxMatchedNotes: 5,
      confluence: {
        enabled: false,
        urlEnv: 'CONFLUENCE_URL',
        usernameEnv: 'CONFLUENCE_USERNAME',
        tokenEnv: 'CONFLUENCE_API_TOKEN',
        timeoutMs: 4000,
      },
    });

    // Explicit config via MEETING_ENRICH_CONFIG
    const customConfigPath = path.join(tmpDir, 'custom-config.json');
    await fsp.writeFile(
      customConfigPath,
      JSON.stringify({
        vaultDir: '~/Obsidian/Work',
        cacheDir: '~/custom-cache',
        link: {
          allowedReadRoots: ['~/Projects/atlas-db', '~/Projects/atlas-db'],
        },
        glossary: {
          implicit: {
            enabled: true,
            vault: false,
            workspaceRoots: ['~/Projects/dolt-repo'],
            calendarWindowDays: 7,
            maxMatchedNotes: 3,
            confluence: {
              enabled: true,
              urlEnv: 'CUSTOM_CONF_URL',
              usernameEnv: 'CUSTOM_CONF_USER',
              tokenEnv: 'CUSTOM_CONF_TOKEN',
              timeoutMs: 2500,
            },
          },
        },
        providers: {
          custom: {
            corpproxy: {
              baseURL: 'https://llm.example.invalid/v1',
              apiKey: '${CUSTOM_TOKEN}',
              headers: { 'x-api-key': '$CUSTOM_TOKEN' },
              defaultModel: 'model-a',
            },
          },
        },
      }),
      'utf8',
    );

    const loaded = await loadEnrichConfig({
      env: { ...env, MEETING_ENRICH_CONFIG: customConfigPath },
      homeDir: fakeHome,
    });
    assert.equal(loaded.exists, true);
    assert.equal(loaded.config.vaultDir, path.join(fakeHome, 'Obsidian', 'Work'));
    assert.equal(loaded.config.cacheDir, path.join(fakeHome, 'custom-cache'));
    assert.deepEqual(loaded.config.link.allowedReadRoots, [
      path.join(fakeHome, 'Projects', 'atlas-db'),
    ]);
    assert.deepEqual(loaded.config.glossary.implicit, {
      enabled: true,
      vault: false,
      workspaceRoots: [path.join(fakeHome, 'Projects', 'dolt-repo')],
      calendarWindowDays: 7,
      maxMatchedNotes: 3,
      confluence: {
        enabled: true,
        urlEnv: 'CUSTOM_CONF_URL',
        usernameEnv: 'CUSTOM_CONF_USER',
        tokenEnv: 'CUSTOM_CONF_TOKEN',
        timeoutMs: 2500,
      },
    });
    assert.equal(loaded.config.providers.google.apiKey, 'test-google-secret');
    assert.equal(loaded.config.providers.custom.corpproxy.apiKey, 'test-custom-secret');
    assert.equal(
      loaded.config.providers.custom.corpproxy.headers['x-api-key'],
      'test-custom-secret',
    );

    const redacted = redactEnrichConfig(loaded.config);
    assert.equal(redacted.providers.google.apiKey, '[REDACTED]');
    assert.equal(redacted.providers.custom.corpproxy.apiKey, '[REDACTED]');
    assert.equal(redacted.providers.custom.corpproxy.headers['x-api-key'], '[REDACTED]');
    assert.equal(redacted.glossary.implicit.confluence.tokenEnv, 'CUSTOM_CONF_TOKEN');
    assert.equal(resolveEnvToken('$MISSING_VAR', env), '');
  });
});

test('loadEnrichConfig inherits vaultDir and subdirs from sinkConfigPath when vaultDir is empty, respects explicit precedence, and stays non-fatal when missing/unreadable', async () => {
  await withTempDir(async (tmpDir) => {
    const fakeHome = path.join(tmpDir, 'home');
    const sinkCfgDir = path.join(fakeHome, '.config', 'meet-sink');
    const enrichCfgDir = path.join(fakeHome, '.config', 'meeting-enrich');
    await fsp.mkdir(sinkCfgDir, { recursive: true });
    await fsp.mkdir(enrichCfgDir, { recursive: true });

    const defaultSinkCfgPath = path.join(sinkCfgDir, 'config.json');
    const defaultEnrichCfgPath = path.join(enrichCfgDir, 'config.json');

    // 1. Missing/empty sinkConfigPath is non-fatal and yields vaultDir: ''
    await fsp.writeFile(defaultEnrichCfgPath, JSON.stringify({ vaultDir: '' }), 'utf8');
    const missingSink = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(missingSink.exists, true);
    assert.equal(missingSink.config.vaultDir, '');
    assert.equal(missingSink.config.meetingsSubdir, 'Meetings');
    assert.equal(missingSink.config.artifactsSubdir, 'Meetings/_artifacts');

    // 2. Invalid/unreadable sinkConfigPath (e.g. malformed JSON or directory) is non-fatal
    await fsp.writeFile(defaultSinkCfgPath, '{not-valid-json', 'utf8');
    const malformedSink = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(malformedSink.config.vaultDir, '');

    const dirSinkPath = path.join(tmpDir, 'sink-dir');
    await fsp.mkdir(dirSinkPath, { recursive: true });
    await fsp.writeFile(
      defaultEnrichCfgPath,
      JSON.stringify({ vaultDir: '', sinkConfigPath: dirSinkPath }),
      'utf8',
    );
    const unreadableSink = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(unreadableSink.config.vaultDir, '');

    // 3. Valid sinkConfigPath with vaultDir: "" yields vaultDir: ''
    await fsp.writeFile(defaultSinkCfgPath, JSON.stringify({ vaultDir: '' }), 'utf8');
    await fsp.writeFile(defaultEnrichCfgPath, JSON.stringify({ vaultDir: '' }), 'utf8');
    const emptySinkVault = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(emptySinkVault.config.vaultDir, '');

    // 4. Valid sinkConfigPath inherits ~/ vaultDir + custom meetingsSubdir/artifactsSubdir
    await fsp.writeFile(
      defaultSinkCfgPath,
      JSON.stringify({
        vaultDir: '~/Obsidian/SinkVault',
        meetingsSubdir: 'Work/Meetings',
        artifactsSubdir: 'Work/Meetings/_artifacts',
      }),
      'utf8',
    );
    const inherited = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(inherited.config.vaultDir, path.join(fakeHome, 'Obsidian', 'SinkVault'));
    assert.equal(inherited.config.meetingsSubdir, 'Work/Meetings');
    assert.equal(inherited.config.artifactsSubdir, 'Work/Meetings/_artifacts');
    assert.equal(redactEnrichConfig(inherited.config).vaultDir, inherited.config.vaultDir);

    // 5. Explicit vaultDir in meeting-enrich config.json overrides sinkConfigPath
    await fsp.writeFile(
      defaultEnrichCfgPath,
      JSON.stringify({ vaultDir: '~/Obsidian/ExplicitVault' }),
      'utf8',
    );
    const overridden = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(overridden.config.vaultDir, path.join(fakeHome, 'Obsidian', 'ExplicitVault'));
    assert.equal(overridden.config.meetingsSubdir, 'Meetings');
    assert.equal(overridden.config.artifactsSubdir, 'Meetings/_artifacts');

    // 6. Explicit sinkConfigPath in meeting-enrich config.json and MEET_SINK_CONFIG fallback
    const customSinkPath = path.join(tmpDir, 'custom-sink.json');
    await fsp.writeFile(
      customSinkPath,
      JSON.stringify({ vaultDir: '~/Obsidian/CustomSink' }),
      'utf8',
    );
    await fsp.writeFile(
      defaultEnrichCfgPath,
      JSON.stringify({ vaultDir: '', sinkConfigPath: customSinkPath }),
      'utf8',
    );
    const customSinkLoaded = await loadEnrichConfig({ env: {}, homeDir: fakeHome });
    assert.equal(customSinkLoaded.config.vaultDir, path.join(fakeHome, 'Obsidian', 'CustomSink'));

    await fsp.writeFile(defaultEnrichCfgPath, JSON.stringify({ vaultDir: '' }), 'utf8');
    const envSinkLoaded = await loadEnrichConfig({
      env: { MEET_SINK_CONFIG: customSinkPath },
      homeDir: fakeHome,
    });
    assert.equal(envSinkLoaded.config.vaultDir, path.join(fakeHome, 'Obsidian', 'CustomSink'));
  });
});

test('createMeetingProviderRegistry wires local, custom, google, anthropic, openai, and apple:system', async () => {
  const registry = createMeetingProviderRegistry({
    providers: {
      local: {
        baseURL: 'http://127.0.0.1:1234/v1',
        defaultModel: 'qwen-local',
      },
      custom: {
        mycompat: {
          baseURL: 'https://llm.example.invalid/v1',
          apiKey: 'secret-token',
          defaultModel: 'fast-model',
        },
      },
      google: { apiKey: 'g-key' },
      anthropic: { apiKey: 'a-key' },
      openai: { apiKey: 'o-key' },
    },
  });

  const specs = [
    'local:default',
    'local:explicit-model',
    'mycompat:default',
    'mycompat:other-model',
    'google:gemini-2.5-flash',
    'anthropic:claude-haiku-4-5',
    'openai:gpt-4o-mini',
    'apple:system',
  ];

  for (const spec of specs) {
    const model = registry.languageModel(spec);
    assert.equal(model.specificationVersion, 'v4', `${spec} must implement LanguageModelV4`);
  }

  assert.equal(registry.languageModel('local:default').modelId, 'qwen-local');
  assert.equal(registry.languageModel('mycompat:default').modelId, 'fast-model');
  assert.throws(() => parseModelSpec('invalid-without-colon'), /provider.*modelId/i);

  // Mock fetch smoke test through AI SDK generateText + Output.object on local:default
  const mockRegistry = createMeetingProviderRegistry(
    {},
    {
      fetch: async () =>
        new Response(
          JSON.stringify({
            id: 'chatcmpl-test',
            object: 'chat.completion',
            created: 1788990000,
            model: 'default',
            choices: [
              {
                index: 0,
                finish_reason: 'stop',
                message: {
                  role: 'assistant',
                  content: JSON.stringify({ sections: [], unclearSpans: [] }),
                },
              },
            ],
            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    },
  );

  const res = await generateText({
    model: mockRegistry.languageModel('local:default'),
    output: Output.object({ schema: MinutesChunkOutputSchema }),
    prompt: 'Empty call',
  });
  assert.deepEqual(res.output, { sections: [], unclearSpans: [] });
});

test('apple-fm.swift obeys guardrails/no-PCC invariants and apple-fm.mjs implements LanguageModelV4', async () => {
  const swiftPath = path.join(PKG_ROOT, 'swift', 'apple-fm.swift');
  const swiftSource = await fsp.readFile(swiftPath, 'utf8');

  assert.match(swiftSource, /#if canImport\(FoundationModels\)/);
  assert.match(
    swiftSource,
    /SystemLanguageModel\(\s*useCase:\s*\.general,\s*guardrails:\s*\.permissiveContentTransformations\s*\)/,
  );
  assert.match(swiftSource, /#available\(macOS 26\.4, \*\)/);
  assert.match(swiftSource, /tokenCount\(for:/);
  assert.equal(
    swiftSource.includes('PrivateCloudComputeLanguageModel'),
    false,
    'Must never reference PrivateCloudComputeLanguageModel',
  );

  const expectedHash = crypto
    .createHash('sha256')
    .update(`${process.platform}:${os.release()}\n`, 'utf8')
    .update(swiftSource, 'utf8')
    .digest('hex')
    .slice(0, 12);

  await withTempDir(async (tmpDir) => {
    const info = await getAppleFmBinaryInfo({ cacheDir: tmpDir });
    assert.equal(info.hash, expectedHash);
    assert.equal(info.binaryPath, path.join(tmpDir, 'bin', `apple-fm-${expectedHash}`));

    const otherPlatformInfo = await getAppleFmBinaryInfo({
      cacheDir: tmpDir,
      platform: 'linux',
      release: '6.0.0',
    });
    assert.notEqual(otherPlatformInfo.hash, expectedHash);

    // Verify lazy atomic compilation mutex coalesces concurrent calls
    let compileCount = 0;
    const mockCompile = async (_cmd, args) => {
      compileCount += 1;
      const outIdx = args.indexOf('-o');
      const tmpOut = args[outIdx + 1];
      await fsp.writeFile(tmpOut, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      return { code: 0, stdout: '', stderr: '' };
    };

    const [b1, b2] = await Promise.all([
      ensureAppleFmBinary({ cacheDir: tmpDir, compileRunner: mockCompile }),
      ensureAppleFmBinary({ cacheDir: tmpDir, compileRunner: mockCompile }),
    ]);
    assert.equal(b1, info.binaryPath);
    assert.equal(b2, info.binaryPath);
    assert.equal(compileCount, 1);
  });

  // Verify LanguageModelV4 prompt conversion & structured output integration with ai@7.1.0
  const promptInput = convertV4PromptToAppleInput([
    { role: 'system', content: 'Be concise.' },
    { role: 'user', content: [{ type: 'text', text: 'Summarize this.' }] },
  ]);
  assert.equal(promptInput.instructions, 'Be concise.');
  assert.equal(promptInput.prompt, 'Summarize this.');

  const model = createAppleFmLanguageModel('system', {
    platform: 'darwin',
    binaryPath: '/mock/apple-fm',
    runCommand: async () => ({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        text: JSON.stringify({ sections: [], unclearSpans: [] }),
        inputTokens: 42,
        outputTokens: 9,
        finishReason: 'stop',
        rawFinishReason: 'stop',
      }),
      stderr: '',
    }),
  });

  assert.equal(model.specificationVersion, 'v4');
  assert.deepEqual(model.supportedUrls, {});

  const result = await generateText({
    model,
    output: Output.object({ schema: MinutesChunkOutputSchema }),
    prompt: 'Test apple:system structured output',
  });
  assert.deepEqual(result.output, { sections: [], unclearSpans: [] });
  assert.equal(result.finishReason, 'stop');
  assert.equal(result.usage.inputTokens, 42);
  assert.equal(result.usage.outputTokens, 9);

  // Verify missing required nullable keys are backfilled with null (macOS < 26.4 compatibility)
  const partialModel = createAppleFmLanguageModel('system', {
    platform: 'darwin',
    binaryPath: '/mock/apple-fm',
    runCommand: async () => ({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        text: JSON.stringify({
          sections: [
            {
              heading: 'Decisions',
              items: [
                {
                  id: 'i1',
                  modality: 'decision',
                  text: 'Adopt new protocol',
                  utteranceIds: ['u001'],
                },
              ],
            },
          ],
          unclearSpans: [],
        }),
        inputTokens: 20,
        outputTokens: 10,
        finishReason: 'stop',
        rawFinishReason: 'stop',
      }),
      stderr: '',
    }),
  });
  const backfilledRes = await generateText({
    model: partialModel,
    output: Output.object({ schema: MinutesChunkOutputSchema }),
    prompt: 'Extract minutes',
  });
  assert.deepEqual(backfilledRes.output, {
    sections: [
      {
        heading: 'Decisions',
        items: [
          {
            id: 'i1',
            speaker: null,
            modality: 'decision',
            text: 'Adopt new protocol',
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
  });

  // On macOS, also test real swiftc compilation + --probe end-to-end
  if (process.platform === 'darwin') {
    await withTempDir(async (tmpDir) => {
      const probe = await probeAppleFoundationModels({ cacheDir: tmpDir });
      assert.equal(probe.ok, true);
      assert.equal(typeof probe.available, 'boolean');
      assert.equal(typeof probe.contextSize, 'number');
    });
  }
});

test('all 6 CLI bin stubs exist with executable shebangs', async () => {
  const bins = [
    'meeting-calendar.mjs',
    'meeting-glossary.mjs',
    'meeting-minutes.mjs',
    'meeting-link.mjs',
    'meeting-summarize.mjs',
    'meeting-enrich.mjs',
  ];
  for (const bin of bins) {
    const fullPath = path.join(PKG_ROOT, 'bin', bin);
    const stat = await fsp.stat(fullPath);
    assert.ok((stat.mode & 0o111) !== 0, `${bin} must be executable`);
    const content = await fsp.readFile(fullPath, 'utf8');
    assert.ok(content.startsWith('#!/usr/bin/env node\n'), `${bin} must have node shebang`);
  }
});

test('formatEnrichError surfaces statusCode, url, and LM Studio / OpenAI / raw responseBody without leaking secrets', async () => {
  // 1. Live AI SDK + createOpenAICompatible path: LM Studio {"error":"<string>"} collapses to "Bad Request" in APICallError.message
  const lmStudioRegistry = createMeetingProviderRegistry(
    {
      providers: {
        local: {
          baseURL: 'http://127.0.0.1:1234/v1',
          apiKey: 'lm-secret-token-should-not-leak',
          defaultModel: 'qwen-local',
        },
      },
    },
    {
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: "'response_format.json_schema' must be an object",
          }),
          {
            status: 400,
            statusText: 'Bad Request',
            headers: {
              'content-type': 'application/json',
              'x-debug-auth': 'Bearer super-secret-header',
            },
          },
        ),
    },
  );

  let thrownApiErr = null;
  try {
    await generateText({
      model: lmStudioRegistry.languageModel('local:default'),
      output: Output.object({ schema: MinutesChunkOutputSchema }),
      prompt: 'Extract minutes',
      maxRetries: 0,
    });
  } catch (err) {
    thrownApiErr = err;
  }

  assert.ok(thrownApiErr, 'Expected APICallError to be thrown');
  assert.equal(thrownApiErr.message, 'Bad Request');
  const formattedLm = formatEnrichError(thrownApiErr);
  assert.equal(
    formattedLm,
    "HTTP 400 (http://127.0.0.1:1234/v1/chat/completions): 'response_format.json_schema' must be an object",
  );
  assert.ok(!formattedLm.includes('lm-secret-token-should-not-leak'));
  assert.ok(!formattedLm.includes('super-secret-header'));

  // 2. Empty body HTTP 400 fallback preserves statusCode, url, and statusText
  const emptyBodyErr = new APICallError({
    message: 'Bad Request',
    url: 'http://127.0.0.1:1234/v1/chat/completions',
    requestBodyValues: { secret: 'do-not-leak' },
    statusCode: 400,
    responseHeaders: { authorization: 'Bearer hdr-secret' },
    responseBody: '',
  });
  assert.equal(
    formatEnrichError(emptyBodyErr),
    'HTTP 400 (http://127.0.0.1:1234/v1/chat/completions): Bad Request',
  );

  // 3. OpenAI {"error":{"message":"..."}} structured error data
  const openaiErr = new APICallError({
    message: 'Model not found',
    url: 'https://api.openai.com/v1/chat/completions',
    requestBodyValues: {},
    statusCode: 404,
    data: { error: { message: 'The model does not exist' } },
    responseBody: JSON.stringify({ error: { message: 'The model does not exist' } }),
  });
  assert.equal(
    formatEnrichError(openaiErr),
    'HTTP 404 (https://api.openai.com/v1/chat/completions): The model does not exist',
  );

  // 4. Raw text body truncated to <= 400 chars, URL query secrets & Bearer tokens redacted
  const rawLongErr = new APICallError({
    message: 'Bad Gateway',
    url: 'https://user:pass@llm.example.com/v1/chat?key=AIzaSuperSecretKey12345678901234567890&model=foo',
    requestBodyValues: {},
    statusCode: 502,
    responseBody: `Upstream failed with Bearer very-secret-token-12345: ${'X'.repeat(500)}`,
  });
  const formattedLong = formatEnrichError(rawLongErr);
  assert.ok(formattedLong.startsWith('HTTP 502 (https://llm.example.com/v1/chat?key=[REDACTED]&model=[REDACTED]): '));
  assert.ok(!formattedLong.includes('user:pass'));
  assert.ok(!formattedLong.includes('AIzaSuperSecretKey'));
  assert.ok(!formattedLong.includes('very-secret-token-12345'));
  assert.ok(formattedLong.endsWith('...'));
  const snippetPart = formattedLong.split('): ')[1];
  assert.ok(snippetPart.length <= 400, `Expected truncated snippet <= 400 chars, got ${snippetPart.length}`);
  assert.equal(
    sanitizeUrlForError('https://api.example.com/v1/models?token=abc123'),
    'https://api.example.com/v1/models?token=[REDACTED]',
  );

  // 5. RetryError unwrapping & network drop cause
  const dropErr = new APICallError({
    message: 'Cannot connect to API',
    url: 'http://127.0.0.1:1234/v1/chat/completions',
    requestBodyValues: {},
    cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
  });
  const retryErr = new RetryError({
    message: 'Failed after 2 attempts. Last error: Cannot connect to API',
    reason: 'maxRetriesExceeded',
    errors: [dropErr, dropErr],
  });
  const formattedRetry = formatEnrichError(retryErr);
  assert.match(formattedRetry, /^API call failed \(http:\/\/127\.0\.0\.1:1234\/v1\/chat\/completions\): Cannot connect to API/);
  assert.match(formattedRetry, /UND_ERR_SOCKET: other side closed/);
  assert.match(formattedRetry, /\(after 2 attempts\)$/);
});

test('apple-fm.mjs attaches err.code and err.finishReason, preserves them through wrapEnrichError, and caches probeAppleFoundationModels per cacheDir', async () => {
  // 1. Bridge error attaches err.code and err.finishReason, preserved through wrapEnrichError
  for (const [errorCode, finishReason] of [
    ['GUARDRAIL_VIOLATION', 'content-filter'],
    ['REFUSAL', 'content-filter'],
    ['CONTEXT_WINDOW_EXCEEDED', 'length'],
  ]) {
    const model = createAppleFmLanguageModel('system', {
      platform: 'darwin',
      binaryPath: '/mock/apple-fm',
      runCommand: async () => ({
        code: 3,
        stdout: JSON.stringify({
          ok: false,
          errorCode,
          finishReason,
          error: `Simulated ${errorCode}`,
        }),
        stderr: '',
      }),
    });

    let caught = null;
    try {
      await generateText({
        model,
        output: Output.object({ schema: MinutesChunkOutputSchema }),
        prompt: 'Extract minutes',
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(caught, `Expected ${errorCode} error to be thrown`);
    assert.equal(caught.code, errorCode);
    assert.equal(caught.finishReason, finishReason);

    const wrapped = wrapEnrichError(caught, 'Minutes extraction failed');
    assert.equal(wrapped.code, errorCode);
    assert.equal(wrapped.finishReason, finishReason);
    assert.match(wrapped.message, new RegExp(errorCode));
  }

  // 2. probeAppleFoundationModels caches per cacheDir and does not cache failures
  let probeCalls = 0;
  let shouldFail = true;
  const spyRunCommand = async (binPath, args) => {
    assert.deepEqual(args, ['--probe']);
    probeCalls += 1;
    if (shouldFail) {
      return { code: 1, stdout: '', stderr: 'transient probe failure' };
    }
    const contextSize = binPath.includes('cache-b') ? 4096 : 8192;
    return {
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        available: true,
        reason: null,
        contextSize,
        supportsLocale: true,
      }),
      stderr: '',
    };
  };

  await withTempDir(async (tmpDir) => {
    const cacheA = path.join(tmpDir, 'cache-a');
    const cacheB = path.join(tmpDir, 'cache-b');

    // Failed probe must NOT be cached
    await assert.rejects(() =>
      probeAppleFoundationModels({
        platform: 'darwin',
        cacheDir: cacheA,
        binaryPath: path.join(cacheA, 'bin', 'apple-fm'),
        runCommand: spyRunCommand,
      }),
    );
    assert.equal(probeCalls, 1);

    shouldFail = false;

    // Repeated calls with same cacheDir hit cache
    const [p1, p2] = await Promise.all([
      probeAppleFoundationModels({
        platform: 'darwin',
        cacheDir: cacheA,
        binaryPath: path.join(cacheA, 'bin', 'apple-fm'),
        runCommand: spyRunCommand,
      }),
      probeAppleFoundationModels({
        platform: 'darwin',
        cacheDir: cacheA,
        binaryPath: path.join(cacheA, 'bin', 'apple-fm'),
        runCommand: spyRunCommand,
      }),
    ]);
    const p3 = await probeAppleFoundationModels({
      platform: 'darwin',
      cacheDir: cacheA,
      binaryPath: path.join(cacheA, 'bin', 'apple-fm'),
      runCommand: spyRunCommand,
    });
    assert.equal(probeCalls, 2);
    assert.equal(p1.contextSize, 8192);
    assert.equal(p2.contextSize, 8192);
    assert.equal(p3.contextSize, 8192);

    // Different cacheDir triggers its own probe and caches separately
    const pB = await probeAppleFoundationModels({
      platform: 'darwin',
      cacheDir: cacheB,
      binaryPath: path.join(cacheB, 'bin', 'apple-fm'),
      runCommand: spyRunCommand,
    });
    assert.equal(probeCalls, 3);
    assert.equal(pB.contextSize, 4096);

    // Model getContextSize() reads probed contextSize and falls back to 4096 on failure
    const probedModel = createAppleFmLanguageModel('system', {
      platform: 'darwin',
      cacheDir: cacheA,
      binaryPath: path.join(cacheA, 'bin', 'apple-fm'),
      runCommand: spyRunCommand,
    });
    assert.equal(await probedModel.getContextSize(), 8192);
    assert.equal(probeCalls, 3);

    const failingModel = createAppleFmLanguageModel('system', {
      platform: 'darwin',
      cacheDir: cacheA,
      binaryPath: path.join(cacheA, 'bin', 'apple-fm'),
      runCommand: async () => {
        throw new Error('probe crashed');
      },
    });
    assert.equal(await failingModel.getContextSize(), 4096);
  });
});
