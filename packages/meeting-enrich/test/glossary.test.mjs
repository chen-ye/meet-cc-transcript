import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ARPABET_39,
  ARPABET_39_SET,
  PANPHON_FEATURES,
  PANPHON_TABLE,
  buildOrLoadGlossaryIndex,
  expandTermVariants,
  extractCalendarTerms,
  filterSafeGlossaryMatches,
  formatSafeGlossaryHintLines,
  learnConfusionPair,
  matchTranscriptGlossary,
  panphonSimilarity,
  panphonWeightedEditDistance,
  parseJsonDictionary,
  parseTsvDictionary,
  parseXmlDictionary,
  projectPhonesToVector,
  textToArpabet,
} from '../src/glossary/index.mjs';
import { GlossaryV1Schema } from '../src/schemas/glossary.mjs';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(PKG_ROOT, 'bin', 'meeting-glossary.mjs');

async function withTempDir(fn) {
  const realTmp = fs.realpathSync(os.tmpdir());
  const dir = await fsp.mkdtemp(path.join(realTmp, 'meeting-glossary-test-'));
  try {
    return await fn(dir);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

async function runCli(args, { stdinText, env } = {}) {
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI_PATH, ...args],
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

test('PanPhon table contains 39 distinct ARPAbet phones across 24 features', () => {
  assert.equal(PANPHON_FEATURES.length, 24);
  assert.equal(ARPABET_39.length, 39);

  const seenVectors = new Set();
  for (const phone of ARPABET_39) {
    const vec = PANPHON_TABLE[phone];
    assert.ok(Array.isArray(vec), `Missing vector for ${phone}`);
    assert.equal(vec.length, 24, `Expected 24 features for ${phone}`);
    for (const v of vec) {
      assert.ok(v === -1 || v === 0 || v === 1, `Invalid feature value ${v} in ${phone}`);
    }
    const key = vec.join(',');
    assert.ok(!seenVectors.has(key), `Duplicate PanPhon vector for ${phone}`);
    seenVectors.add(key);
  }
});

test('textToArpabet emits strictly stress-stripped 39-phone ARPAbet tokens', () => {
  const phones = textToArpabet('Hello world! Ack me and fast wreck.');
  assert.ok(phones.length > 0);
  for (const p of phones) {
    assert.ok(ARPABET_39_SET.has(p), `Non-39-phone token emitted: ${p}`);
    assert.ok(!/[012]/.test(p), `Stress digit not stripped: ${p}`);
  }
});

test('expandTermVariants produces word G2P, initialism, and split-compound variants', () => {
  const sdk = expandTermVariants({ canonical: 'SDK', abbreviation: 'SDK' });
  assert.ok(
    sdk.some((v) => v.kind === 'initialism' && v.phones.join(' ') === 'EH S D IY K EY'),
    'Expected SDK initialism EH S D IY K EY',
  );

  const c2 = expandTermVariants({ canonical: 'C2', abbreviation: 'C2' });
  assert.ok(
    c2.some((v) => v.kind === 'initialism' && v.phones.join(' ') === 'S IY T UW'),
    'Expected C2 initialism S IY T UW',
  );

  const zenith = expandTermVariants({ canonical: 'Zenith', abbreviation: 'Zenith' });
  assert.ok(
    zenith.some((v) => v.kind === 'phonetic' && v.phones.join(' ') === 'Z IH N AH TH'),
    'Expected Zenith spoken G2P variant Z IH N AH TH',
  );

  const ksync = expandTermVariants({ canonical: 'K-Sync' });
  assert.ok(
    ksync.some((v) => v.phones[0] === 'K' && v.phones[1] === 'EY' && v.phones[2] === 'S'),
    'Expected K-Sync split-compound K EY S ...',
  );

  const grpc = expandTermVariants({ canonical: 'gRPC' });
  assert.ok(
    grpc.some((v) => v.phones.join(' ') === 'JH IY AA R P IY S IY'),
    'Expected CamelCase split gRPC -> JH IY AA R P IY S IY',
  );
});

test('projectPhonesToVector produces L2-normalized Float32Array(384) and PanPhon distances preserve articulatory closeness', () => {
  const vec = projectPhonesToVector(['AE', 'K', 'M', 'IY']);
  assert.ok(vec instanceof Float32Array);
  assert.equal(vec.length, 384);
  let norm = 0;
  for (let i = 0; i < vec.length; i += 1) norm += vec[i] * vec[i];
  assert.ok(Math.abs(Math.sqrt(norm) - 1) < 1e-4, `Expected L2 norm ~1, got ${Math.sqrt(norm)}`);

  const dVoicing = panphonWeightedEditDistance(['S'], ['Z']);
  const dPlaceManner = panphonWeightedEditDistance(['S'], ['K']);
  const dVowelCons = panphonWeightedEditDistance(['OW'], ['K']);
  assert.ok(dVoicing < dPlaceManner, 'S<->Z should be closer than S<->K');
  assert.ok(dPlaceManner < dVowelCons, 'S<->K should be closer than OW<->K');

  assert.ok(
    panphonSimilarity(['AE', 'K', 'M', 'IY'], ['AE', 'K', 'M', 'IH']) > 0.9,
    'ack me vs ACME variant should have high PanPhon similarity',
  );
  assert.ok(
    panphonSimilarity(['AE', 'K'], ['AE', 'K', 'M', 'IY']) < 0.78,
    'ack vs ACME should be penalized for missing syllables',
  );
});

test('pluggable loaders parse XML, JSON, TSV, command stdout, and calendar.v1 terms', async () => {
  const xmlTerms = parseXmlDictionary(`<?xml version="1.0"?>
    <Dictionary>
      <DictionaryTerm>
        <term>ACME Telemetry Engine</term>
        <abbreviation>ACME</abbreviation>
        <definition><![CDATA[Telemetry &amp; control stack]]></definition>
      </DictionaryTerm>
      <DictionaryTerm>
        <term>K-Sync</term>
        <definition>Cluster replication service</definition>
      </DictionaryTerm>
    </Dictionary>`);
  assert.equal(xmlTerms.length, 2);
  assert.equal(xmlTerms[0].canonical, 'ACME Telemetry Engine');
  assert.equal(xmlTerms[0].abbreviation, 'ACME');
  assert.equal(xmlTerms[0].definition, 'Telemetry & control stack');

  const jsonTerms = parseJsonDictionary(
    JSON.stringify({
      terms: [{ canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' }],
    }),
  );
  assert.equal(jsonTerms.length, 1);
  assert.equal(jsonTerms[0].canonical, 'SDK');

  const kvTerms = parseJsonDictionary({ Zenith: 'Zenith Telemetry Framework' });
  assert.equal(kvTerms[0].canonical, 'Zenith');

  const tsvTerms = parseTsvDictionary(
    `# comment\ncanonical\tabbreviation\tdefinition\nCommand and Control\tC2\tOperator link\nNavData\t\tNavigation database\n`,
  );
  assert.equal(tsvTerms.length, 2);
  assert.equal(tsvTerms[0].abbreviation, 'C2');
  assert.equal(tsvTerms[1].canonical, 'NavData');

  const calTerms = extractCalendarTerms({
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'code',
    eventId: 'evt-1',
    recurringEventId: null,
    title: 'ACME & K-Sync Architecture Review',
    startTime: 1700000000000,
    endTime: 1700003600000,
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [
      { name: 'Jordan Lee', email: 'jordan@example.com', responseStatus: 'accepted', self: false },
    ],
    description: 'Discuss SDK integration and https://example.com/meeting/abc-defg-hij',
    htmlLink: null,
    location: null,
    attachments: [],
    links: ['https://example.com/meeting/abc-defg-hij'],
  });
  const calCanonicals = calTerms.map((t) => t.canonical);
  assert.ok(calCanonicals.includes('Alex Rivera'));
  assert.ok(calCanonicals.includes('Jordan Lee'));
  assert.ok(calCanonicals.includes('ACME'));
  assert.ok(calCanonicals.includes('K-Sync'));
  assert.ok(calCanonicals.includes('SDK'));

  await withTempDir(async (dir) => {
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'command',
          command: process.execPath,
          args: ['-e', 'console.log(JSON.stringify([{ canonical: "Sift", definition: "Telemetry store" }]))'],
          format: 'json',
        },
      ],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: path.join(dir, 'pairs.json'),
    });
    assert.ok(idx.terms.some((t) => t.canonical === 'Sift'));
  });
});

test('phonetic matcher resolves happy paths, applies confusion-pairs at 1.0, rejects English false positives, and prioritizes corrections over identity exact matches', async () => {
  await withTempDir(async (dir) => {
    const xmlPath = path.join(dir, 'dict.xml');
    await fsp.writeFile(
      xmlPath,
      `<Dictionary>
        <DictionaryTerm><term>ACME Telemetry Engine</term><abbreviation>ACME</abbreviation><definition>Telemetry platform</definition></DictionaryTerm>
        <DictionaryTerm><term>K-Sync</term><abbreviation>K-Sync</abbreviation><definition>Replication tool</definition></DictionaryTerm>
        <DictionaryTerm><term>SDK</term><abbreviation>SDK</abbreviation><definition>Software Development Kit</definition></DictionaryTerm>
        <DictionaryTerm><term>Zenith</term><abbreviation>Zenith</abbreviation><definition>Metrics framework</definition></DictionaryTerm>
        <DictionaryTerm><term>C2</term><abbreviation>C2</abbreviation><definition>Command and Control</definition></DictionaryTerm>
      </Dictionary>`,
      'utf8',
    );

    const pairsPath = path.join(dir, 'confusion-pairs.json');
    await learnConfusionPair({
      heard: 'gee rpc',
      canonical: 'gRPC',
      note: 'RPC transport',
      confusionPairsPath: pairsPath,
    });

    const idx = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'xml', path: xmlPath }],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: pairsPath,
    });

    const happyResult = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'Check ack me and kay sink with ess dee kay, zen ith, see two, and gee rpc.',
          },
        ],
      },
      idx,
    );

    GlossaryV1Schema.parse(happyResult);

    const byCanonical = new Map(happyResult.matches.map((m) => [m.canonical, m]));
    assert.equal(byCanonical.get('ACME Telemetry Engine')?.abbreviation, 'ACME');
    assert.equal(byCanonical.get('ACME Telemetry Engine')?.matchedSpan, 'ack me');
    assert.equal(byCanonical.get('K-Sync')?.matchedSpan, 'kay sink');
    assert.equal(byCanonical.get('SDK')?.matchSource, 'initialism');
    assert.equal(byCanonical.get('SDK')?.score, 1);
    assert.equal(byCanonical.get('C2')?.matchSource, 'initialism');
    assert.ok(byCanonical.has('Zenith'));
    assert.equal(byCanonical.get('gRPC')?.matchSource, 'confusion-pair');
    assert.equal(byCanonical.get('gRPC')?.score, 1);

    // Negative / false-positive test: ordinary English words must not trigger ACME or SDK
    const negResult = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'The race had three rows of seats if it rains tomorrow.',
          },
        ],
      },
      idx,
    );
    assert.equal(negResult.matches.length, 0, `Unexpected matches: ${JSON.stringify(negResult.matches)}`);

    // Cap at <= 40 even when > 50 distinct terms match, AND prioritize confusion-pair/initialism/phonetic over identity exact
    const manyTerms = [
      ...Array.from({ length: 55 }, (_, i) => ({
        canonical: `ZetaTerm${i + 1}`,
        definition: `Synthetic term ${i + 1}`,
      })),
      { canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' },
      { canonical: 'K-Sync', definition: 'Replication tool' },
    ];
    await learnConfusionPair({
      heard: 'fast wreck',
      canonical: 'FastReq',
      confusionPairsPath: pairsPath,
    });
    const largeIdx = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'inline', terms: manyTerms }],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: pairsPath,
    });
    const largeText = `${manyTerms.slice(0, 55).map((t) => t.canonical).join(' ')} ess dee kay kay sink fast wreck`;
    const capped = matchTranscriptGlossary({ utterances: [{ speaker: 'Alex', text: largeText }] }, largeIdx);
    assert.equal(capped.matches.length, 40);
    const cappedNames = new Set(capped.matches.map((m) => m.canonical));
    assert.ok(cappedNames.has('FastReq'), 'confusion-pair must not be crowded out by identity exact hits');
    assert.ok(cappedNames.has('SDK'), 'initialism must not be crowded out by identity exact hits');
    assert.ok(cappedNames.has('K-Sync'), 'phonetic match must not be crowded out by identity exact hits');
  });
});

test('disk index cache hits skip recomputing G2P and invalidate on dictionary or confusion-pair changes', async () => {
  await withTempDir(async (dir) => {
    const tsvPath = path.join(dir, 'terms.tsv');
    const cacheDir = path.join(dir, 'cache');
    const pairsPath = path.join(dir, 'confusion-pairs.json');
    await fsp.writeFile(tsvPath, 'ACME\tACME\tTelemetry system\nSDK\tSDK\tDev kit\n', 'utf8');

    let phonemizedCount1 = 0;
    const idx1 = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'tsv', path: tsvPath }],
      cacheDir,
      confusionPairsPath: pairsPath,
      onPhonemize: () => {
        phonemizedCount1 += 1;
      },
    });
    assert.equal(idx1.cacheHit, false);
    assert.equal(phonemizedCount1, 2);
    assert.ok(fs.existsSync(idx1.cachePath));

    let phonemizedCount2 = 0;
    const idx2 = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'tsv', path: tsvPath }],
      cacheDir,
      confusionPairsPath: pairsPath,
      onPhonemize: () => {
        phonemizedCount2 += 1;
      },
    });
    assert.equal(idx2.cacheHit, true);
    assert.equal(idx2.sourceHash, idx1.sourceHash);
    assert.equal(phonemizedCount2, 0);

    // Mutate confusion-pairs.json -> cache must invalidate
    await learnConfusionPair({
      heard: 'ess dee kay',
      canonical: 'SDK',
      confusionPairsPath: pairsPath,
    });
    let phonemizedCount3 = 0;
    const idx3 = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'tsv', path: tsvPath }],
      cacheDir,
      confusionPairsPath: pairsPath,
      onPhonemize: () => {
        phonemizedCount3 += 1;
      },
    });
    assert.equal(idx3.cacheHit, false);
    assert.notEqual(idx3.sourceHash, idx1.sourceHash);
    assert.ok(phonemizedCount3 >= 2);
  });
});

test('loaders honor MEETING_ENRICH_CONFUSION_PAIRS, top-level config.confusionPairsPath, and concurrent learnConfusionPair mutex', async () => {
  await withTempDir(async (dir) => {
    const { loadConfusionPairs, resolveConfusionPairsPath } = await import('../src/glossary/loaders.mjs');
    const envPairs = path.join(dir, 'env-pairs.json');
    const topPairs = path.join(dir, 'top-pairs.json');

    assert.equal(
      resolveConfusionPairsPath({
        config: { confusionPairsPath: topPairs },
        env: { MEETING_ENRICH_CONFUSION_PAIRS: envPairs },
      }),
      envPairs,
    );
    assert.equal(
      resolveConfusionPairsPath({
        config: { confusionPairsPath: topPairs },
        env: {},
      }),
      topPairs,
    );

    const concurrentPairs = path.join(dir, 'concurrent-pairs.json');
    await Promise.all([
      learnConfusionPair({ heard: 'ack me', canonical: 'ACME', confusionPairsPath: concurrentPairs }),
      learnConfusionPair({ heard: 'fast wreck', canonical: 'FastReq', confusionPairsPath: concurrentPairs }),
      learnConfusionPair({ heard: 'kay sink', canonical: 'K-Sync', confusionPairsPath: concurrentPairs }),
      learnConfusionPair({ heard: 'gee rpc', canonical: 'gRPC', confusionPairsPath: concurrentPairs }),
    ]);

    const loaded = await loadConfusionPairs({ confusionPairsPath: concurrentPairs });
    assert.equal(loaded.pairs.length, 4);
    assert.deepEqual(
      loaded.pairs.map((p) => p.canonical).toSorted(),
      ['ACME', 'FastReq', 'K-Sync', 'gRPC'],
    );
  });
});

test('meeting-glossary CLI supports --help, learn, list, match (file & stdin), and fails cleanly on missing input', async () => {
  await withTempDir(async (dir) => {
    const cfgDir = path.join(dir, 'cfg');
    const cacheDir = path.join(dir, 'cache');
    await fsp.mkdir(cfgDir, { recursive: true });
    const cfgPath = path.join(cfgDir, 'config.json');
    const dictPath = path.join(dir, 'dict.json');
    const transcriptPath = path.join(dir, 'transcript.json');
    const calendarPath = path.join(dir, 'calendar.v1.json');
    const outPath = path.join(dir, 'glossary.v1.json');

    await fsp.writeFile(
      dictPath,
      JSON.stringify([
        { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry stack' },
        { canonical: 'K-Sync', abbreviation: 'K-Sync', definition: 'Replication DB' },
      ]),
      'utf8',
    );

    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        cacheDir,
        glossary: {
          sources: [{ type: 'json', path: dictPath }],
        },
      }),
      'utf8',
    );

    await fsp.writeFile(
      calendarPath,
      JSON.stringify({
        schemaVersion: 'calendar.v1',
        matched: true,
        matchType: 'code',
        eventId: 'e1',
        recurringEventId: null,
        title: 'ZENITH Sync',
        startTime: 1700000000000,
        endTime: 1700003600000,
        organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
        attendees: [],
        description: null,
        htmlLink: null,
        location: null,
        attachments: [],
        links: [],
      }),
      'utf8',
    );

    await fsp.writeFile(
      transcriptPath,
      JSON.stringify({
        sessionId: 'abc-defg-hij_1700000000000',
        utterances: [
          {
            speaker: 'Alex Rivera',
            timestamp: '10:00:00',
            text: 'Please check ack me, kay sink, zen ith, and gee rpc.',
          },
        ],
      }),
      'utf8',
    );

    const helpRes = await runCli(['--help']);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /Examples:/);

    const matchHelp = await runCli(['match', '--help']);
    assert.equal(matchHelp.code, 0);
    assert.match(matchHelp.stdout, /--max-matches/);

    // Learn + case-insensitive upsert
    const learn1 = await runCli([
      'learn',
      'gee rpc',
      'gRPC',
      '--note',
      'RPC',
      '--config',
      cfgPath,
      '--json',
    ]);
    assert.equal(learn1.code, 0, learn1.stderr);
    assert.equal(JSON.parse(learn1.stdout).totalPairs, 1);

    const learn2 = await runCli(['learn', 'Gee RPC', 'gRPC', '--config', cfgPath, '--json']);
    assert.equal(learn2.code, 0, learn2.stderr);
    assert.equal(JSON.parse(learn2.stdout).totalPairs, 1);

    // List
    const listRes = await runCli(['list', '--config', cfgPath, '--calendar', calendarPath, '--json']);
    assert.equal(listRes.code, 0, listRes.stderr);
    const listJson = JSON.parse(listRes.stdout);
    assert.equal(listJson.totalConfusionPairs, 1);
    assert.ok(listJson.terms.some((t) => t.canonical === 'ZENITH'));

    // Match via file + --json
    const matchRes = await runCli([
      'match',
      '--in',
      transcriptPath,
      '--calendar',
      calendarPath,
      '--config',
      cfgPath,
      '--json',
    ]);
    assert.equal(matchRes.code, 0, matchRes.stderr);
    const parsedMatch = GlossaryV1Schema.parse(JSON.parse(matchRes.stdout));
    const names = new Set(parsedMatch.matches.map((m) => m.canonical));
    assert.ok(names.has('ACME'));
    assert.ok(names.has('K-Sync'));
    assert.ok(names.has('ZENITH'));
    assert.ok(names.has('gRPC'));

    // Match via stdin (`-`) + `--out`
    const stdinRaw = await fsp.readFile(transcriptPath, 'utf8');
    const pipeRes = await runCli(
      ['match', '--in', '-', '--config', cfgPath, '--out', outPath],
      { stdinText: stdinRaw },
    );
    assert.equal(pipeRes.code, 0, pipeRes.stderr);
    assert.equal(pipeRes.stdout, '', 'stdout should stay clean when --out is used without --json');
    const fileOut = GlossaryV1Schema.parse(JSON.parse(await fsp.readFile(outPath, 'utf8')));
    assert.ok(fileOut.matches.length >= 3);

    // Failure path: missing input file exits non-zero cleanly
    const missingRes = await runCli(['match', '--in', path.join(dir, 'nope.json'), '--config', cfgPath]);
    assert.notEqual(missingRes.code, 0);
    assert.match(missingRes.stderr, /meeting-glossary error:/);
  });
});

test('short all-caps acronyms ignore lowercase/title-case common words while preserving uppercase, dotted, split-phonetic, and confusion-pair matches', async () => {
  await withTempDir(async (dir) => {
    const pairsPath = path.join(dir, 'confusion-pairs.json');
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Minimum Allocation Policy', abbreviation: 'MAP', definition: 'Allocation limit' },
            { canonical: 'Static Token Allocation Rule', abbreviation: 'STAR', definition: 'Token rule' },
            { canonical: 'Air Interface', abbreviation: 'AIR', definition: 'Network layer' },
            { canonical: 'Runbook', abbreviation: 'RUN', definition: 'Operations guide' },
            { canonical: 'Settings', abbreviation: 'SET', definition: 'Config flags' },
            { canonical: 'Catalog', abbreviation: 'CAT', definition: 'Service index' },
            { canonical: 'Logging', abbreviation: 'LOG', definition: 'Audit stream' },
            { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
            { canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' },
            { canonical: 'K-Sync', abbreviation: 'K-Sync', definition: 'Replication tool' },
            { canonical: 'C2', abbreviation: 'C2', definition: 'Command and Control' },
            { canonical: 'FastReq', abbreviation: 'FastReq', definition: 'Request framework' },
          ],
        },
      ],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: pairsPath,
    });

    const commonWordsRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'We are unable to map the Starlight and North star air run set cat log behavior. Map it clearly.',
          },
        ],
      },
      idx,
    );
    assert.equal(
      commonWordsRes.matches.length,
      0,
      `Expected zero common-word acronym collisions, got ${JSON.stringify(commonWordsRes.matches)}`,
    );

    const validRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'Check MAP, STAR, and M.A.P. alongside ack me, ess dee kay, kay sink, see two, and fast wreck.',
          },
        ],
      },
      idx,
    );
    const byCanonical = new Map(validRes.matches.map((m) => [m.canonical, m]));
    assert.equal(byCanonical.get('Minimum Allocation Policy')?.matchedSpan, 'MAP');
    assert.equal(byCanonical.get('Minimum Allocation Policy')?.matchSource, 'exact');
    assert.equal(byCanonical.get('Static Token Allocation Rule')?.matchedSpan, 'STAR');
    assert.equal(byCanonical.get('Static Token Allocation Rule')?.matchSource, 'exact');
    assert.equal(byCanonical.get('ACME')?.matchedSpan, 'ack me');
    assert.equal(byCanonical.get('SDK')?.matchedSpan, 'ess dee kay');
    assert.equal(byCanonical.get('K-Sync')?.matchedSpan, 'kay sink');
    assert.equal(byCanonical.get('C2')?.matchedSpan, 'see two');
    assert.equal(byCanonical.get('FastReq')?.matchedSpan, 'fast wreck');

    // Dotted initialism M.A.P. works even without uppercase exact "MAP"
    const dottedRes = matchTranscriptGlossary(
      {
        utterances: [{ speaker: 'Alex Rivera', text: 'Verify the M.A.P. threshold.' }],
      },
      idx,
    );
    assert.ok(dottedRes.matches.some((m) => m.canonical === 'Minimum Allocation Policy'));

    // Explicit confusion-pair still matches lowercase span when explicitly learned
    await learnConfusionPair({
      heard: 'map',
      canonical: 'Minimum Allocation Policy',
      confusionPairsPath: pairsPath,
    });
    const pairIdx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Minimum Allocation Policy', abbreviation: 'MAP', definition: 'Allocation limit' },
          ],
        },
      ],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: pairsPath,
    });
    const pairRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'We are unable to map it.' }] },
      pairIdx,
    );
    assert.equal(pairRes.matches[0]?.matchSource, 'confusion-pair');
  });
});

test('glossary signal-to-noise overhaul: blocks redacted profanity, prose initialisms, common words, cross-acronyms; preserves OOV acronyms & phonetic corrections', async () => {
  await withTempDir(async (dir) => {
    const pairsPath = path.join(dir, 'confusion-pairs.json');
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Frame Pointer', abbreviation: 'FP', definition: 'Stack pointer' },
            { canonical: 'Integrated Circuit', abbreviation: 'IC', definition: 'Hardware chip' },
            { canonical: 'Upper Control', abbreviation: 'UC', definition: 'Control loop' },
            { canonical: 'Normal Output', abbreviation: 'NO', definition: 'Nominal mode' },
            { canonical: 'Identifier', abbreviation: 'ID', definition: 'Unique key' },
            { canonical: 'Control Flow', abbreviation: 'CF', definition: 'Branching' },
            { canonical: 'Interface', abbreviation: 'IF', definition: 'Boundary' },
            { canonical: 'Target Code', abbreviation: 'TC', definition: 'Compiled output' },
            { canonical: 'Service Interface Data', abbreviation: 'SIDA', definition: 'Data bus' },
            { canonical: 'Universal Async Receiver', abbreviation: 'UART', definition: 'Serial bus' },
            { canonical: 'User Interface', abbreviation: 'UI', definition: 'Display layer' },
            { canonical: 'Active Service Area', abbreviation: 'ASA', definition: 'Region' },
            { canonical: 'Primary Interface', abbreviation: 'PI', definition: 'Main port' },
            { canonical: 'Control Device', abbreviation: 'CD', definition: 'Device node' },
            { canonical: 'Access Control', abbreviation: 'AC', definition: 'Auth policy' },
            { canonical: 'Query Format Descriptor', abbreviation: 'QFD', definition: 'Query spec' },
            { canonical: 'Command and Control', abbreviation: 'C2', definition: 'Operator link' },
            { canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' },
            { canonical: 'Plan', abbreviation: 'PLN', definition: 'Execution plan' },
            { canonical: 'Start', abbreviation: 'STRT', definition: 'Startup step' },
            { canonical: 'Standing', abbreviation: 'STND', definition: 'Standing item' },
            { canonical: 'Position', abbreviation: 'POS', definition: 'Location state' },
            { canonical: 'Server', abbreviation: 'SRV', definition: 'Host service' },
            { canonical: 'Load', abbreviation: 'LOAD', definition: 'System load' },
            { canonical: 'Async', abbreviation: 'ASNC', definition: 'Asynchronous mode' },
            { canonical: 'Data Store', abbreviation: 'DS', definition: 'Storage engine' },
            { canonical: 'Low Latency Radio', abbreviation: 'LLR', definition: 'Radio link' },
            { canonical: 'Digital Signal Processor', abbreviation: 'DSP', definition: 'Signal chip' },
            { canonical: 'Transient Input Adapter', abbreviation: 'TIA', definition: 'Input adapter' },
            { canonical: 'Remote Console', abbreviation: 'RC', definition: 'Remote shell' },
            { canonical: 'Application Binary Interface', abbreviation: 'ABI', definition: 'Binary ABI' },
            { canonical: 'Transmitter', abbreviation: 'TX', definition: 'Radio TX' },
            { canonical: 'Base Registry', abbreviation: 'BR', definition: 'Registry' },
            { canonical: 'Service Index', abbreviation: 'SI', definition: 'Index' },
            { canonical: 'XPDK', abbreviation: 'XPDK', definition: 'Synthetic OOV 1' },
            { canonical: 'ZMQT', abbreviation: 'ZMQT', definition: 'Synthetic OOV 2' },
            { canonical: 'BVNC', abbreviation: 'BVNC', definition: 'Synthetic OOV 3' },
            { canonical: 'KLRD', abbreviation: 'KLRD', definition: 'Synthetic OOV 4' },
            { canonical: 'Q-Req', abbreviation: 'Q-Req', definition: 'Synthetic hyphenated' },
            { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
          ],
        },
      ],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: pairsPath,
    });

    // 1. Profanity redactions, prose initialisms, common English words, multi-word stopword spans,
    //    and cross-acronym collisions must all produce ZERO matches.
    const noisy = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: [
              'f***. Be careful, see f*** two.',
              'I see what you mean. You see, I know that I do want to see if eye if it helps to see,',
              'so do you are yeah I is a be I c d and a c.',
              'We should plan the start of standing position for the server load,',
              'are a load of us a to make to be in the server maybe often async people think know.',
              'Check TS PC LLM CSV CIA R&D API RX PR CI.',
            ].join(' '),
          },
        ],
      },
      idx,
    );
    assert.equal(
      noisy.matches.length,
      0,
      `Expected zero false positives, got ${JSON.stringify(noisy.matches)}`,
    );

    // 2. Valid uppercase initialisms, spoken letter-homophones, lowercase OOV domain acronyms,
    //    and phonetic compound matches must all resolve cleanly.
    const valid = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'Check IC, FP, C2, I.C., PLN, and q-req.',
          },
          {
            speaker: 'Alex Rivera',
            text: 'Also check cue f d, see two, ess dee kay, xpdk, zmqt, bvnc, klrd, cue wreck, and ack me.',
          },
        ],
      },
      idx,
    );
    const byCanonical = new Map(valid.matches.map((m) => [m.canonical, m]));
    assert.equal(byCanonical.get('Integrated Circuit')?.matchedSpan, 'IC');
    assert.equal(byCanonical.get('Frame Pointer')?.matchedSpan, 'FP');
    assert.equal(byCanonical.get('Plan')?.matchedSpan, 'PLN');
    assert.equal(byCanonical.get('Query Format Descriptor')?.matchSource, 'initialism');
    assert.equal(byCanonical.get('Command and Control')?.matchedSpan, 'C2');
    assert.equal(byCanonical.get('Command and Control')?.utteranceIds.length, 2);
    const seeTwoOnly = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'Check see two on the link.' }] },
      idx,
    );
    assert.equal(seeTwoOnly.matches[0]?.canonical, 'Command and Control');
    assert.equal(seeTwoOnly.matches[0]?.matchSource, 'initialism');
    assert.equal(seeTwoOnly.matches[0]?.matchedSpan, 'see two');
    assert.equal(byCanonical.get('SDK')?.matchedSpan, 'ess dee kay');
    assert.equal(byCanonical.get('XPDK')?.matchedSpan, 'xpdk');
    assert.equal(byCanonical.get('ZMQT')?.matchedSpan, 'zmqt');
    assert.equal(byCanonical.get('BVNC')?.matchedSpan, 'bvnc');
    assert.equal(byCanonical.get('KLRD')?.matchedSpan, 'klrd');
    assert.equal(byCanonical.get('Q-Req')?.matchedSpan, 'q-req');
    assert.equal(byCanonical.get('ACME')?.matchedSpan, 'ack me');

    const cueWreckOnly = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'Check cue wreck on the ticket.' }] },
      idx,
    );
    assert.equal(cueWreckOnly.matches[0]?.canonical, 'Q-Req');
    assert.equal(cueWreckOnly.matches[0]?.matchSource, 'phonetic');
    assert.equal(cueWreckOnly.matches[0]?.matchedSpan, 'cue wreck');

    // 3. Identity-exact abbreviations (API, PR, CI, RX, TX, etc.) must be demoted so phonetic
    //    corrections ("cue wreck" -> Q-Req, "ack me" -> ACME) are never evicted from top 40.
    const abbrTerms = Array.from({ length: 45 }, (_, i) => ({
      canonical: `Synthetic Protocol ${i + 1}`,
      abbreviation: `SP${String(i + 1).padStart(2, '0')}`,
      definition: `Protocol ${i + 1}`,
    }));
    const overflowIdx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            ...abbrTerms,
            { canonical: 'Application Programming Interface', abbreviation: 'API', definition: 'API' },
            { canonical: 'Pull Request', abbreviation: 'PR', definition: 'PR' },
            { canonical: 'Continuous Integration', abbreviation: 'CI', definition: 'CI' },
            { canonical: 'Receiver', abbreviation: 'RX', definition: 'RX' },
            { canonical: 'Transmitter', abbreviation: 'TX', definition: 'TX' },
            { canonical: 'Q-Req', abbreviation: 'Q-Req', definition: 'Synthetic hyphenated' },
            { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
          ],
        },
      ],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: pairsPath,
    });
    const overflowText = `${abbrTerms.map((t) => t.abbreviation).join(' ')} API PR CI RX TX cue wreck ack me`;
    const overflowRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: overflowText }] },
      overflowIdx,
    );
    assert.equal(overflowRes.matches.length, 40);
    const overflowNames = new Set(overflowRes.matches.map((m) => m.canonical));
    assert.ok(overflowNames.has('Q-Req'), 'phonetic correction Q-Req must not be evicted by exact abbreviation hits');
    assert.ok(overflowNames.has('ACME'), 'phonetic correction ACME must not be evicted by exact abbreviation hits');
  });
});

test('static dictionary cache splits from per-meeting calendar terms and hits base cache across distinct calendars', async () => {
  await withTempDir(async (dir) => {
    const cacheDir = path.join(dir, 'cache');
    const pairsPath = path.join(dir, 'pairs.json');
    const baseTerms = Array.from({ length: 700 }, (_, i) => ({
      canonical: `NorthbridgeTerm${i + 1}`,
      definition: `Synthetic term ${i + 1}`,
    }));
    const jsonPath = path.join(dir, 'large-dict.json');
    await fsp.writeFile(jsonPath, JSON.stringify(baseTerms), 'utf8');

    const calendar1 = {
      schemaVersion: 'calendar.v1',
      matched: true,
      matchType: 'code',
      eventId: 'evt-cal-1',
      recurringEventId: null,
      title: 'Northbridge Alpha Sync',
      startTime: 1700000000000,
      endTime: 1700003600000,
      organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
      attendees: [{ name: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted', self: false }],
      description: null,
      htmlLink: null,
      location: null,
      attachments: [],
      links: [],
    };
    const calendar2 = {
      schemaVersion: 'calendar.v1',
      matched: true,
      matchType: 'code',
      eventId: 'evt-cal-2',
      recurringEventId: null,
      title: 'ZETA-Sync Beta Review',
      startTime: 1700007200000,
      endTime: 1700010800000,
      organizer: { name: 'Morgan Chen', email: 'morgan@example.com' },
      attendees: [{ name: 'Jordan Lee', email: 'jordan@example.com', responseStatus: 'accepted', self: false }],
      description: null,
      htmlLink: null,
      location: null,
      attachments: [],
      links: [],
    };

    let phonemizeCount1 = 0;
    const idx1 = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'json', path: jsonPath }],
      calendar: calendar1,
      cacheDir,
      confusionPairsPath: pairsPath,
      onPhonemize: () => {
        phonemizeCount1 += 1;
      },
    });
    assert.equal(idx1.baseCacheHit, false);
    assert.ok(phonemizeCount1 >= 700);

    let phonemizeCount2 = 0;
    const idx2 = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'json', path: jsonPath }],
      calendar: calendar2,
      cacheDir,
      confusionPairsPath: pairsPath,
      onPhonemize: () => {
        phonemizeCount2 += 1;
      },
    });
    assert.equal(idx2.baseCacheHit, true);
    assert.equal(idx2.baseSourceHash, idx1.baseSourceHash);
    assert.notEqual(idx2.sourceHash, idx1.sourceHash);
    assert.ok(phonemizeCount2 <= 5, `Expected only per-meeting calendar terms phonemized, got ${phonemizeCount2}`);
    assert.ok(idx2.terms.some((t) => t.canonical === 'Morgan Chen'));
    assert.ok(idx2.terms.some((t) => t.canonical === 'ZETA-Sync'));

    const res2 = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'Ask Morgan Chen about NorthbridgeTerm42.' }] },
      idx2,
    );
    const matched2 = new Set(res2.matches.map((m) => m.canonical));
    assert.ok(matched2.has('Morgan Chen'));
    assert.ok(matched2.has('NorthbridgeTerm42'));
  });
});

test('short-acronym word-G2P suppression, sentence/clause boundaries, numeric/single-char filtering, and 12-slot exact reservation', async () => {
  // 1. Short non-word acronyms must NOT register word-G2P phonetic variants, while pronounceable word-acronyms stay phonetic
  for (const abbrev of ['TLS', 'MHz', 'TSE', 'CS', 'TET', 'BYST', 'CEH', 'SoC', 'CIFP', 'DDC']) {
    const variants = expandTermVariants({ canonical: abbrev, abbreviation: abbrev });
    assert.ok(
      variants.some((v) => v.kind === 'initialism'),
      `Expected initialism variant for ${abbrev}`,
    );
    const nonCompoundPhonetics = variants.filter(
      (v) => v.kind === 'phonetic' && !v.label.endsWith(':compound'),
    );
    assert.equal(
      nonCompoundPhonetics.length,
      0,
      `Expected no word-G2P phonetic variant for ${abbrev}, got ${JSON.stringify(nonCompoundPhonetics)}`,
    );
  }

  for (const wordAcronym of ['ACME', 'SIMEX', 'SATCOM', 'NAVAID']) {
    const variants = expandTermVariants({ canonical: wordAcronym, abbreviation: wordAcronym });
    assert.ok(
      variants.some((v) => v.kind === 'phonetic'),
      `Expected pronounceable word-acronym ${wordAcronym} to retain phonetic variant`,
    );
  }

  await withTempDir(async (dir) => {
    const pairsPath = path.join(dir, 'confusion-pairs.json');
    const cacheDir = path.join(dir, 'cache');
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Transaction Expiration Time', abbreviation: 'TET', definition: 'Timeout' },
            { canonical: 'Transport Layer Security', abbreviation: 'TLS', definition: 'Crypto protocol' },
            { canonical: 'Megahertz', abbreviation: 'MHz', definition: 'Frequency unit' },
            { canonical: 'System on Chip', abbreviation: 'SoC', definition: 'Integrated silicon' },
            { canonical: 'Certified Ethical Hacker', abbreviation: 'CEH', definition: 'Security cert' },
            { canonical: 'Build Yield Stress Test', abbreviation: 'BYST', definition: 'Stress suite' },
            { canonical: 'Coded Instrument Flight Procedures', abbreviation: 'CIFP', definition: 'Nav data' },
            { canonical: 'Direct Data Channel', abbreviation: 'DDC', definition: 'Data bus' },
            { canonical: 'Control Segment', abbreviation: 'CS', definition: 'Control link' },
            { canonical: 'Continuous Integration', abbreviation: 'CI', definition: 'CI pipeline' },
            { canonical: 'Test Support Environment', abbreviation: 'TSE', definition: 'Test env' },
            { canonical: 'Command and Control', abbreviation: 'C2', definition: 'Operator link' },
            { canonical: 'Sift', definition: 'Telemetry store' },
            { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
            { canonical: 'FastReq', abbreviation: 'FastReq', definition: 'Request framework' },
            { canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' },
            { canonical: 'Avionics Data Concentrator', abbreviation: 'AVDC', definition: 'Data concentrator' },
            { canonical: 'Auto Control Computer', abbreviation: 'AVCC', definition: 'Control computer' },
            { canonical: 'Auto Compute Module', abbreviation: 'AVCM', definition: 'Compute module' },
            { canonical: 'SIMEX', abbreviation: 'SIMEX', definition: 'Simulation harness' },
          ],
        },
      ],
      cacheDir,
      confusionPairsPath: pairsPath,
    });

    // 2. False-positive regression: none of these prose words, numbers, single letters,
    //    possessive/pluralized acronyms, or cross-sentence boundaries may trigger glossary matches.
    const poisonRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: [
              'Wait 10 or 2 seconds for tools and tails on all ports and spaces.',
              'That beast is the best, no need to suck up to sir or sift through hill hills.',
              'Check Llms and c2\'s performance.',
              'We used C, R, and S.',
              'We wrote C++. I checked Sift. Um, also C? I or C; I or C: I or C—I or C--I.',
            ].join(' '),
          },
        ],
      },
      idx,
    );
    // Note: "Sift" appears as exact capitalized term and "c2's" refers to C2 itself;
    // ensure ZERO false short-acronym collisions (TET, TLS, MHz, SoC, CEH, BYST, CIFP, DDC, CS, CI, TSE)!
    const poisonNames = new Set(poisonRes.matches.map((m) => m.canonical));
    for (const forbidden of [
      'Transaction Expiration Time',
      'Transport Layer Security',
      'Megahertz',
      'System on Chip',
      'Certified Ethical Hacker',
      'Build Yield Stress Test',
      'Coded Instrument Flight Procedures',
      'Direct Data Channel',
      'Control Segment',
      'Continuous Integration',
      'Test Support Environment',
    ]) {
      assert.equal(
        poisonNames.has(forbidden),
        false,
        `False match for ${forbidden} in ${JSON.stringify(poisonRes.matches)}`,
      );
    }

    // 3. Valid matches: split phrases, OOV lowercase avdc/avcc, and exact domain AVCM all resolve
    const validRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'Check ack me, fast wreck, ess dee kay, see two, avdc, avcc, and AVCM.',
          },
        ],
      },
      idx,
    );
    const validByName = new Map(validRes.matches.map((m) => [m.canonical, m]));
    assert.equal(validByName.get('ACME')?.matchedSpan, 'ack me');
    assert.equal(validByName.get('FastReq')?.matchedSpan, 'fast wreck');
    assert.equal(validByName.get('SDK')?.matchedSpan, 'ess dee kay');
    assert.equal(validByName.get('Command and Control')?.matchedSpan, 'see two');
    assert.equal(validByName.get('Avionics Data Concentrator')?.matchedSpan, 'avdc');
    assert.equal(validByName.get('Auto Control Computer')?.matchedSpan, 'avcc');
    assert.equal(validByName.get('Auto Compute Module')?.matchedSpan, 'AVCM');

    // 4a. 40-match cap with slot reservation:
    //     >40 confusion-pair fixes must NOT starve reserved exact domain terms (AVCM, AVDC, AVDS, API)
    const capPairsPath = path.join(dir, 'cap-pairs.json');
    const manyFixes = Array.from({ length: 45 }, (_, i) => ({
      heard: `heard phrase ${i + 1}`,
      canonical: `FixTerm${i + 1}`,
    }));
    for (const pair of manyFixes) {
      await learnConfusionPair({
        heard: pair.heard,
        canonical: pair.canonical,
        confusionPairsPath: capPairsPath,
      });
    }
    const trivialExactTerms = Array.from({ length: 20 }, (_, i) => ({
      canonical: `TRIVIAL${i + 1}`,
    }));
    const domainExactTerms = [
      { canonical: 'Auto Compute Module', abbreviation: 'AVCM', definition: 'Core compute module' },
      { canonical: 'Avionics Data Concentrator', abbreviation: 'AVDC', definition: 'Data concentrator' },
      { canonical: 'Avionics Data System', abbreviation: 'AVDS', definition: 'Data system' },
      { canonical: 'Application Programming Interface', abbreviation: 'API', definition: 'Public API' },
      { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
      { canonical: 'FastReq', abbreviation: 'FastReq', definition: 'Request framework' },
      { canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' },
      { canonical: 'Command and Control', abbreviation: 'C2', definition: 'Operator link' },
      { canonical: 'Auto Control Computer', abbreviation: 'AVCC', definition: 'Control computer' },
    ];
    const capIdx = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'inline', terms: [...trivialExactTerms, ...domainExactTerms] }],
      cacheDir,
      confusionPairsPath: capPairsPath,
    });
    const capText = [
      ...manyFixes.map((p) => p.heard),
      ...trivialExactTerms.map((t) => t.canonical),
      'AVCM',
      'avdc',
      'AVDS',
      'API',
      'avcc',
    ].join('. ');
    const capRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: capText }] },
      capIdx,
    );
    assert.equal(capRes.matches.length, 40);
    const capNames = new Set(capRes.matches.map((m) => m.canonical));
    assert.ok(capNames.has('Auto Compute Module'), 'Reserved exact domain term AVCM must survive 40-match cap');
    assert.ok(capNames.has('Avionics Data Concentrator'), 'OOV exact AVDC must survive 40-match cap');
    assert.ok(capNames.has('Avionics Data System'), 'Exact domain AVDS must survive 40-match cap');
    assert.ok(capNames.has('Application Programming Interface'), 'Exact domain API must survive 40-match cap');
    assert.ok(capNames.has('Auto Control Computer'), 'OOV exact avcc must survive 40-match cap');

    // 4b. Combined overflow: >20 confusion-pairs + >20 trivial exacts + high-signal fixes & domain exacts
    const midPairsPath = path.join(dir, 'mid-pairs.json');
    const midFixes = Array.from({ length: 20 }, (_, i) => ({
      heard: `mid phrase ${i + 1}`,
      canonical: `MidFix${i + 1}`,
    }));
    for (const pair of midFixes) {
      await learnConfusionPair({
        heard: pair.heard,
        canonical: pair.canonical,
        confusionPairsPath: midPairsPath,
      });
    }
    const midIdx = await buildOrLoadGlossaryIndex({
      sources: [{ type: 'inline', terms: [...trivialExactTerms, ...domainExactTerms] }],
      cacheDir,
      confusionPairsPath: midPairsPath,
    });
    const midText = [
      ...midFixes.map((p) => p.heard),
      ...trivialExactTerms.map((t) => t.canonical),
      'AVCM',
      'avdc',
      'AVDS',
      'API',
      'avcc',
      'ack me',
      'fast wreck',
      'ess dee kay',
      'see two',
    ].join('. ');
    const midRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: midText }] },
      midIdx,
    );
    assert.equal(midRes.matches.length, 40);
    const midNames = new Set(midRes.matches.map((m) => m.canonical));
    assert.ok(midNames.has('Auto Compute Module'));
    assert.ok(midNames.has('Avionics Data Concentrator'));
    assert.ok(midNames.has('Auto Control Computer'));
    assert.ok(midNames.has('ACME'));
    assert.ok(midNames.has('FastReq'));
    assert.ok(midNames.has('SDK'));
    assert.ok(midNames.has('Command and Control'));
  });
});

test('C++/C# tokenization, symbol gap boundaries, multi-word phonetic carryover, and trivial/country-code exclusions', async () => {
  await withTempDir(async (dir) => {
    const pairsPath = path.join(dir, 'confusion-pairs.json');
    const cacheDir = path.join(dir, 'cache');
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Configuration Index', abbreviation: 'CI', definition: 'Config index' },
            { canonical: 'Configuration Item', abbreviation: 'CI', definition: 'Tracked item' },
            { canonical: 'ANSI', abbreviation: 'ANSI', definition: 'Standards body' },
            { canonical: 'System Architecture', definition: 'System architecture overview' },
            { canonical: 'For Example', abbreviation: 'e.g.', definition: 'Example' },
            { canonical: 'That Is', abbreviation: 'i.e.', definition: 'Clarification' },
            { canonical: 'Et Cetera', abbreviation: 'etc.', definition: 'And so forth' },
            {
              canonical: 'Global Assurance Standards Agency',
              abbreviation: 'GASA',
              definition: 'Standards agency',
            },
            { canonical: 'United States', abbreviation: 'US', definition: 'Country' },
            { canonical: 'United Kingdom', abbreviation: 'UK', definition: 'Country' },
            { canonical: 'European Union', abbreviation: 'EU', definition: 'Region' },
            { canonical: 'Cherry-Pick', definition: 'Git cherry-pick' },
            { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
            { canonical: 'FastReq', abbreviation: 'FastReq', definition: 'Request framework' },
            { canonical: 'SDK', abbreviation: 'SDK', definition: 'Software Development Kit' },
            { canonical: 'Command and Control', abbreviation: 'C2', definition: 'Operator link' },
          ],
        },
      ],
      cacheDir,
      confusionPairsPath: pairsPath,
    });

    const falsePosRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: [
              'The C++ I took a look at was written in C++ and written in c++.',
              'Also check C# and F# code plus C+I, C/I, and C=I.',
              'We talked about configuration stuff and testing architecture and foo architecture and configuration blarg.',
              'Here is an example, e.g. or i.e. or etc., and guess a generated file or GUESS A.',
              'Deployed to US West 2 alongside UK and EU clusters.',
            ].join(' '),
          },
        ],
      },
      idx,
    );
    assert.equal(
      falsePosRes.matches.length,
      0,
      `Expected zero false positives, got ${JSON.stringify(falsePosRes.matches)}`,
    );

    const truePosRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'Please cherry, pick that commit, check ack me, fast wreck, ess dee kay, and see two.',
          },
        ],
      },
      idx,
    );
    const byName = new Map(truePosRes.matches.map((m) => [m.canonical, m]));
    assert.equal(byName.get('Cherry-Pick')?.matchedSpan, 'cherry, pick');
    assert.equal(byName.get('ACME')?.matchedSpan, 'ack me');
    assert.equal(byName.get('FastReq')?.matchedSpan, 'fast wreck');
    assert.equal(byName.get('SDK')?.matchedSpan, 'ess dee kay');
    assert.equal(byName.get('Command and Control')?.matchedSpan, 'see two');
  });
});

test('Iteration 5A: Object.prototype safety, boundary stopwords, ICAs plural threshold, hyphen-internal exact guard, English word phonetic guard, and hint hygiene', async () => {
  // 1. Object.prototype keys never crash textToArpabet() or emit "[object Object]"
  for (const protoWord of [
    'constructor',
    '__proto__',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    'constructor-like',
  ]) {
    const phones = textToArpabet(protoWord);
    assert.ok(Array.isArray(phones));
    assert.ok(phones.length > 0, `Expected non-empty ARPAbet for ${protoWord}`);
    for (const p of phones) {
      assert.ok(ARPABET_39_SET.has(p), `Invalid phone ${p} for ${protoWord}`);
    }
  }
  const protoJoined = textToArpabet('__proto__').join(' ');
  assert.notEqual(protoJoined, 'AB JH EH K T AB JH EH K T');

  await withTempDir(async (dir) => {
    const pairsPath = path.join(dir, 'confusion-pairs.json');
    const cacheDir = path.join(dir, 'cache');
    await learnConfusionPair({
      heard: 'hittle',
      canonical: 'HITL',
      note: 'Hardware-in-the-Loop',
      confusionPairsPath: pairsPath,
    });

    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Maintenance', definition: 'Maintenance procedure' },
            { canonical: 'Approval', definition: 'Approval gate' },
            { canonical: 'ICAs', abbreviation: 'ICAs', definition: 'Indexed cache arrays' },
            { canonical: 'BAR', abbreviation: 'BAR', definition: 'Synthetic acronym' },
            { canonical: 'Springs', definition: 'Mechanical springs' },
            { canonical: 'Ditching', definition: 'Emergency landing on water' },
            { canonical: 'Sub-system', definition: 'Subsystem module' },
            { canonical: 'BOAS', abbreviation: 'BOAS', definition: 'Buffer output aggregation service' },
            { canonical: 'ConOps', abbreviation: 'ConOps', definition: 'Concept of operations' },
            { canonical: 'ADS-B IN', abbreviation: 'ADS-B IN', definition: 'Traffic receiver' },
            { canonical: 'HITL', abbreviation: 'HITL', definition: 'Hardware-in-the-Loop' },
            { canonical: 'ACME', abbreviation: 'ACME', definition: 'Telemetry platform' },
            { canonical: 'Q-Req', abbreviation: 'Q-Req', definition: 'Synthetic hyphenated' },
            { canonical: 'Cherry-Pick', definition: 'Git cherry-pick' },
            { canonical: 'Q-Specs', definition: 'Requirements DB' },
          ],
        },
      ],
      cacheDir,
      confusionPairsPath: pairsPath,
    });

    // 2. Transcript containing Object.prototype words + false-positive traps produces zero matches
    const falsePos = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: [
              'Check constructor, __proto__, toString, valueOf, hasOwnProperty, isPrototypeOf, propertyIsEnumerable, toLocaleString.',
              'We will maintain and verify, approve, a decision, and I see eyes across strings.',
              'Pitching that idea failed on f-bar.',
            ].join(' '),
          },
        ],
      },
      idx,
    );
    assert.equal(
      falsePos.matches.length,
      0,
      `Expected zero false positives, got ${JSON.stringify(falsePos.matches)}`,
    );

    // 3. True positives still match cleanly (including standalone BAR, ICAs, cherry-pick, Q-Specs, and phonetic corrections)
    const truePos = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: [
              'Review f-bar and BAR, plus ICAs, cherry-pick, and Q-Specs.',
              'Also check bowas, con ops, ads being, hittle, ack me, cue wreck, and cherry, pick.',
            ].join(' '),
          },
        ],
      },
      idx,
    );
    const byName = new Map(truePos.matches.map((m) => [m.canonical, m]));
    assert.equal(byName.get('BAR')?.matchedSpan, 'BAR');
    assert.equal(byName.get('BAR')?.matchSource, 'exact');
    assert.equal(byName.get('ICAs')?.matchedSpan, 'ICAs');
    assert.equal(byName.get('ICAs')?.matchSource, 'exact');
    assert.equal(byName.get('Q-Specs')?.matchedSpan, 'Q-Specs');
    assert.equal(byName.get('BOAS')?.matchedSpan, 'bowas');
    assert.equal(byName.get('ConOps')?.matchedSpan, 'con ops');
    assert.equal(byName.get('ADS-B IN')?.matchedSpan, 'ads being');
    assert.equal(byName.get('HITL')?.matchedSpan, 'hittle');
    assert.equal(byName.get('ACME')?.matchedSpan, 'ack me');
    assert.equal(byName.get('Q-Req')?.matchedSpan, 'cue wreck');
    assert.equal(byName.get('Cherry-Pick')?.canonical, 'Cherry-Pick');

    // 4. hints.mjs suppresses near-identity hyphenated/pluralized matches regardless of matchSource
    const subsystemRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'Inspect the subsystem module.' }] },
      idx,
    );
    assert.ok(subsystemRes.matches.some((m) => m.canonical === 'Sub-system' && m.matchSource === 'phonetic'));
    assert.deepEqual(filterSafeGlossaryMatches(subsystemRes.matches), []);
    assert.deepEqual(
      filterSafeGlossaryMatches([
        {
          canonical: 'Sub-system',
          abbreviation: null,
          definition: 'Subsystem module',
          matchedSpan: 'subsystems',
          utteranceIds: ['u001'],
          score: 0.99,
          matchSource: 'phonetic',
        },
        {
          canonical: 'Sub-system',
          abbreviation: null,
          definition: 'Subsystem module',
          matchedSpan: 'sub system',
          utteranceIds: ['u001'],
          score: 1.0,
          matchSource: 'confusion-pair',
        },
      ]),
      [],
    );

    // 5. Polysemous hint wording includes explicit escape hatch for ordinary words / person names
    const polyLines = formatSafeGlossaryHintLines({
      matches: [
        {
          canonical: 'Continuous Integration',
          abbreviation: 'CI',
          definition: 'Automated build pipeline',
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
      ],
    });
    assert.equal(polyLines.length, 1);
    assert.match(
      polyLines[0],
      /- "CI" -> pick ONLY the meaning matching this meeting's context: \*\*Continuous Integration\*\* \| \*\*Configuration Item\*\* .*ignore all.*grammar or pronouns.*"he".*"she".*ordinary word or a person's name/i,
    );
  });
});

test('Iteration 6A: formatSafeGlossaryHintLines annotates single-meaning short exact acronyms with domain-fit caveat without affecting polysemous, multi-word, or phonetic hints', () => {
  const hintLines = formatSafeGlossaryHintLines({
    matches: [
      {
        canonical: 'Mode Control Panel',
        abbreviation: 'MCP',
        definition: 'Autopilot panel',
        matchedSpan: 'MCP',
        matchSource: 'exact',
        utteranceIds: ['u001'],
      },
      {
        canonical: 'Secondary Surveillance Radar',
        abbreviation: 'SSR',
        definition: 'Transponder radar',
        matchedSpan: 'SSR',
        matchSource: 'exact',
        utteranceIds: ['u001'],
      },
      {
        canonical: 'Payload Data Index',
        abbreviation: null,
        definition: 'Config data item',
        matchedSpan: 'XDI',
        matchSource: 'exact',
        utteranceIds: ['u001'],
      },
      {
        canonical: 'Automated Fault Analysis Service',
        abbreviation: 'AVAS',
        matchedSpan: 'avas',
        matchSource: 'exact',
        utteranceIds: ['u001'],
      },
      {
        canonical: 'Simulation Harness',
        abbreviation: 'SIMEX',
        definition: 'Sim runner',
        matchedSpan: 'SIMEX',
        matchSource: 'exact',
        utteranceIds: ['u002'],
      },
      {
        canonical: 'Fast Request Framework',
        abbreviation: 'FastReq',
        definition: 'Request framework',
        matchedSpan: 'FastReq',
        matchSource: 'exact',
        utteranceIds: ['u002'],
      },
      {
        canonical: 'Avionics Data Controller',
        abbreviation: 'AVDC',
        definition: 'Controller unit',
        matchedSpan: 'avdc',
        matchSource: 'phonetic',
        utteranceIds: ['u003'],
      },
      {
        canonical: 'Software Development Kit',
        abbreviation: 'SDK',
        matchedSpan: 'ess dee kay',
        matchSource: 'initialism',
        utteranceIds: ['u003'],
      },
      {
        canonical: 'Sub-system',
        abbreviation: null,
        matchedSpan: 'subsystem',
        matchSource: 'phonetic',
        utteranceIds: ['u004'],
      },
      {
        canonical: 'Continuous Integration',
        abbreviation: 'CI',
        matchedSpan: 'CI',
        matchSource: 'exact',
        utteranceIds: ['u005'],
      },
      {
        canonical: 'Configuration Item',
        abbreviation: 'CI',
        matchedSpan: 'CI',
        matchSource: 'exact',
        utteranceIds: ['u005'],
      },
    ],
  });

  // Near-identity suppressed; 10 non-suppressed matches -> 9 lines (4 short exact, 2 non-short exact, 1 phonetic, 1 initialism, 1 polysemous CI)
  assert.equal(hintLines.length, 9);

  const byPrefix = (prefix) => hintLines.find((line) => line.startsWith(prefix));
  const mcpLine = byPrefix('- "MCP" -> **Mode Control Panel**');
  const ssrLine = byPrefix('- "SSR" -> **Secondary Surveillance Radar**');
  const xdiLine = byPrefix('- "XDI" -> **Payload Data Index**');
  const avasLine = byPrefix('- "avas" -> **Automated Fault Analysis Service**');
  const simexLine = byPrefix('- "SIMEX" -> **Simulation Harness**');
  const fastReqLine = byPrefix('- "FastReq" -> **Fast Request Framework**');
  const avdcLine = byPrefix('- "avdc" -> **Avionics Data Controller**');
  const sdkLine = byPrefix('- "ess dee kay" -> **Software Development Kit**');
  const ciLine = byPrefix('- "CI" -> pick ONLY');

  assert.match(mcpLine, /Mode Control Panel.*\(MCP\).*Autopilot panel.*expand ONLY if surrounding domain context fits; ignore if software\/unrelated context/);
  assert.match(ssrLine, /Secondary Surveillance Radar.*\(SSR\).*expand ONLY if surrounding domain context fits; ignore if software\/unrelated context/);
  assert.match(xdiLine, /Payload Data Index.*expand ONLY if surrounding domain context fits; ignore if software\/unrelated context/);
  assert.match(avasLine, /Automated Fault Analysis Service.*\(AVAS\).*expand ONLY if surrounding domain context fits; ignore if software\/unrelated context/);

  assert.equal(simexLine, '- "SIMEX" -> **Simulation Harness** (SIMEX) — Sim runner');
  assert.equal(fastReqLine, '- "FastReq" -> **Fast Request Framework** (FastReq) — Request framework');
  assert.equal(avdcLine, '- "avdc" -> **Avionics Data Controller** (AVDC) — Controller unit');
  assert.equal(sdkLine, '- "ess dee kay" -> **Software Development Kit** (SDK)');
  assert.ok(ciLine && ciLine.includes('**Continuous Integration** | **Configuration Item**'));
  assert.equal(hintLines.some((line) => line.includes('Sub-system')), false);
});

test('Wave 7A: implicit vault/workspace/doc loaders, IDF & standard-English anti-poisoning ("dolt" vs "Dolt"), PanPhon >=0.95 bar, explicit budget priority, and hint retention', async () => {
  const {
    extractDocumentTerms,
    extractVaultImplicitContext,
    extractWorkspaceTerms,
  } = await import('../src/glossary/index.mjs');

  await withTempDir(async (dir) => {
    const vaultDir = path.join(dir, 'vault');
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const projectsDir = path.join(vaultDir, 'Projects');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(meetingsDir, { recursive: true });
    await fsp.mkdir(projectsDir, { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    // Create 6 notes where "BoilerplateHeader" appears in 3/6 notes (50% > 18% IDF cutoff -> dropped!)
    await fsp.writeFile(
      path.join(projectsDir, 'Dolt.md'),
      [
        '---',
        'aliases: [DoltDB]',
        'tags: [sql, storage]',
        'project: Dolt',
        '---',
        '# Dolt',
        'Git-for-data SQL database used for branching table state across environments.',
        '',
        '## BoilerplateHeader',
        'See [[AtlasDB]] for distributed queries.',
      ].join('\n'),
      'utf8',
    );

    await fsp.writeFile(
      path.join(meetingsDir, '2026-11-08 1700 Weekly Sync.md'),
      [
        '---',
        'recurring_event_id: rec_series_7a',
        'attendees: [Alex Rivera, Sam Lee]',
        '---',
        '# Weekly Sync',
        '## BoilerplateHeader',
        'Reviewed Dolt branching and PROJ-412 schema rollout with K-Vault.',
      ].join('\n'),
      'utf8',
    );

    for (let i = 1; i <= 4; i += 1) {
      await fsp.writeFile(
        path.join(meetingsDir, `2026-10-0${i} 1000 Other Note ${i}.md`),
        [
          `# Other Note ${i}`,
          ...(i === 1 ? ['## BoilerplateHeader'] : []),
          `Routine check-in ${i} with no overlap.`,
        ].join('\n'),
        'utf8',
      );
    }

    // Current note should be excluded when excludePaths is passed
    const currentNotePath = path.join(meetingsDir, '2026-11-15 1700 Current Sync.md');
    await fsp.writeFile(currentNotePath, '# Current SecretHeadingOnlyInCurrent\nShould be excluded.', 'utf8');

    const cal = {
      schemaVersion: 'calendar.v1',
      matched: true,
      matchType: 'time-window',
      eventId: 'evt-cur',
      recurringEventId: 'rec_series_7a',
      title: 'Weekly Sync',
      startTime: Date.parse('2026-11-15T17:00:00Z'),
      endTime: Date.parse('2026-11-15T18:00:00Z'),
      organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
      attendees: [{ name: 'Sam Lee', email: 'sam@example.com', responseStatus: 'accepted', self: false }],
      description: null,
      htmlLink: null,
      location: null,
      attachments: [],
      links: [],
    };

    const vaultCtx = await extractVaultImplicitContext({
      vaultDir,
      excludePaths: [currentNotePath, artifactsDir],
      calendar: cal,
      transcript: { utterances: [{ text: 'We should check Dolt branching and AtlasDB queries.' }] },
      maxMatchedNotes: 2,
    });

    assert.equal(vaultCtx.totalNotes, 6);
    assert.ok(vaultCtx.matchedNotes.some((n) => n.relPath.includes('2026-11-08 1700 Weekly Sync.md')));
    assert.ok(vaultCtx.matchedNotes.some((n) => n.relPath.includes('Dolt.md')));

    const allVaultCanonicals = new Set([
      ...vaultCtx.broadTerms.map((t) => t.canonical),
      ...vaultCtx.sessionTerms.map((t) => t.canonical),
    ]);
    assert.ok(allVaultCanonicals.has('Dolt'));
    assert.ok(allVaultCanonicals.has('DoltDB'));
    assert.ok(allVaultCanonicals.has('AtlasDB'));
    assert.ok(allVaultCanonicals.has('K-Vault'));
    assert.equal(allVaultCanonicals.has('BoilerplateHeader'), false, 'IDF filter must drop >18% boilerplate');
    assert.equal(allVaultCanonicals.has('SecretHeadingOnlyInCurrent'), false);

    // Workspace roots: package.json, Cargo.toml, pyproject.toml, go.mod, README.md, GLOSSARY.md
    const wsRoot = path.join(dir, 'workspace');
    const repoA = path.join(wsRoot, 'atlas-db');
    const repoB = path.join(wsRoot, 'rust-worker');
    const repoC = path.join(wsRoot, 'py-ingest');
    const repoD = path.join(wsRoot, 'go-router');
    await fsp.mkdir(repoA, { recursive: true });
    await fsp.mkdir(repoB, { recursive: true });
    await fsp.mkdir(repoC, { recursive: true });
    await fsp.mkdir(repoD, { recursive: true });

    await fsp.writeFile(
      path.join(repoA, 'package.json'),
      JSON.stringify({ name: '@example/atlas-db', description: 'Distributed SQL storage engine' }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(repoA, 'README.md'),
      '# AtlasDB\n## Raft Consensus\n## Snapshot Compaction\n## Usage\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(repoA, 'GLOSSARY.md'),
      '- **WalSegment**: Write-ahead log segment rotated per epoch\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(repoB, 'Cargo.toml'),
      '[package]\nname = "chrono-spool"\ndescription = "Lock-free spooler"\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(repoC, 'pyproject.toml'),
      '[project]\nname = "telemetry-bridge"\ndescription = "Parquet ingestion pipeline"\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(repoD, 'go.mod'),
      'module github.com/example/edge-proxy/v2\n',
      'utf8',
    );

    const wsTerms = await extractWorkspaceTerms([wsRoot]);
    const wsNames = new Set(wsTerms.map((t) => t.canonical));
    assert.ok(wsNames.has('atlas-db'));
    assert.ok(wsNames.has('Raft Consensus'));
    assert.ok(wsNames.has('WalSegment'));
    assert.ok(wsNames.has('chrono-spool'));
    assert.ok(wsNames.has('telemetry-bridge'));
    assert.ok(wsNames.has('edge-proxy'));
    assert.equal(wsNames.has('Usage'), false);

    // Attached Google Doc term extraction
    const docTerms = extractDocumentTerms(
      '# Migration Plan\n- **QuorumSync**: Two-phase schema sync across clusters.\nCoordinate PROJ-412.',
      { title: 'AtlasDB Migration Doc' },
    );
    assert.ok(docTerms.some((t) => t.canonical === 'QuorumSync' && t.sourceTier === 'session-implicit'));
    assert.ok(docTerms.some((t) => t.canonical === 'PROJ-412'));

    // Full glossary index with explicit + implicit vault + workspace + anti-poisoning
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'ExplicitCore', definition: 'Explicit dictionary core service' },
          ],
        },
      ],
      vaultDir,
      excludeNotePaths: [currentNotePath, artifactsDir],
      workspaceRoots: [wsRoot],
      calendar: cal,
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: path.join(dir, 'pairs.json'),
    });

    // 1. Lowercase standard English word "dolt" must NOT match implicit "Dolt", while capitalized "Dolt" DOES match
    const doltLowerRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'Do not be a dolt about the schema.' }] },
      idx,
    );
    assert.equal(
      doltLowerRes.matches.some((m) => m.canonical === 'Dolt'),
      false,
      `Lowercase "dolt" must not poison implicit Dolt: ${JSON.stringify(doltLowerRes.matches)}`,
    );

    const doltCapRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'I am not a dolt, we migrated the table to Dolt and QuorumSync.' }] },
      idx,
    );
    // Test Dolt in utterance
    const doltMatch = doltCapRes.matches.find((m) => m.canonical === 'Dolt');
    assert.ok(doltMatch, 'Capitalized "Dolt" must match implicit Dolt');
    assert.equal(doltMatch.matchedSpan, 'Dolt');

    // 2. hints.mjs retains near-identity "dolt" -> Dolt ONLY when backed by non-generic definition,
    //    while generic "remote" -> Remote stays suppressed
    const hintSafe = filterSafeGlossaryMatches([
      {
        canonical: 'Dolt',
        abbreviation: null,
        definition: 'Git-for-data SQL database used for branching table state across environments.',
        matchedSpan: 'dolt',
        utteranceIds: ['u001'],
        score: 1.0,
        matchSource: 'exact',
      },
      {
        canonical: 'Remote',
        abbreviation: 'Remote',
        definition: 'Remote host',
        matchedSpan: 'remote',
        utteranceIds: ['u001'],
        score: 1.0,
        matchSource: 'exact',
      },
      {
        canonical: 'Remote',
        abbreviation: null,
        definition: 'Term from calendar event metadata',
        matchedSpan: 'remote',
        utteranceIds: ['u001'],
        score: 1.0,
        matchSource: 'exact',
      },
    ]);
    assert.equal(hintSafe.length, 1);
    assert.equal(hintSafe[0].canonical, 'Dolt');
    const doltLines = formatSafeGlossaryHintLines({ matches: hintSafe });
    assert.match(doltLines[0], /Git-for-data SQL database/);

    // 3. Broad-implicit requires higher PanPhon bar (>= 0.95) and explicit terms win the 40-match budget
    const broadFloodVault = path.join(dir, 'flood-vault');
    await fsp.mkdir(broadFloodVault, { recursive: true });
    const floodTerms = Array.from({ length: 45 }, (_, i) => `FloodRepoTerm${String(i + 1).padStart(2, '0')}`);
    for (const ft of floodTerms) {
      await fsp.writeFile(path.join(broadFloodVault, `${ft}.md`), `# ${ft}\nSynthetic vault entity ${ft}.\n`, 'utf8');
    }
    await fsp.writeFile(
      path.join(broadFloodVault, 'Zelphos.md'),
      '# Zelphos\nProprietary orchestration kernel for distributed clusters.\n',
      'utf8',
    );

    const budgetIdx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'ExplicitAlpha', definition: 'Explicit system alpha' },
            { canonical: 'ExplicitBeta', definition: 'Explicit system beta' },
          ],
        },
      ],
      vaultDir: broadFloodVault,
      cacheDir: path.join(dir, 'cache2'),
      confusionPairsPath: path.join(dir, 'pairs2.json'),
    });

    // Loose phonetic (pSim ~0.939 < 0.95) "zel foz" vs Zelphos is rejected for broad-implicit,
    // while matching cleanly when Zelphos is an explicit term.
    const looseText = `${floodTerms.join(' ')} ExplicitAlpha ExplicitBeta zel foz`;
    const budgetRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: looseText }] },
      budgetIdx,
    );
    assert.equal(budgetRes.matches.length, 40);
    const budgetNames = new Set(budgetRes.matches.map((m) => m.canonical));
    assert.ok(budgetNames.has('ExplicitAlpha'), 'Explicit terms must not be evicted by broad-implicit flood');
    assert.ok(budgetNames.has('ExplicitBeta'), 'Explicit terms must not be evicted by broad-implicit flood');
    assert.equal(
      budgetNames.has('Zelphos'),
      false,
      'broad-implicit must reject phonetic candidates below 0.95 PanPhon similarity',
    );

    const explicitZelIdx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [{ canonical: 'Zelphos', definition: 'Orchestration kernel' }],
        },
      ],
      cacheDir: path.join(dir, 'cache3'),
      confusionPairsPath: path.join(dir, 'pairs3.json'),
    });
    const explicitZelRes = matchTranscriptGlossary(
      { utterances: [{ speaker: 'Alex Rivera', text: 'Check zel foz today.' }] },
      explicitZelIdx,
    );
    assert.ok(explicitZelRes.matches.some((m) => m.canonical === 'Zelphos'));
  });
});

test('Wave 7A: runSessionEnrich wires link.allowedReadRoots, glossary.implicit, gwsRunner attachment export, and apple:system bounded context', async () => {
  const { runSessionEnrich } = await import('../src/enrich/runner.mjs');

  await withTempDir(async (dir) => {
    const vaultDir = path.join(dir, 'vault');
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    const extraRoot = path.join(dir, 'extra-repo');
    await fsp.mkdir(meetingsDir, { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });
    await fsp.mkdir(extraRoot, { recursive: true });

    await fsp.writeFile(
      path.join(extraRoot, 'package.json'),
      JSON.stringify({ name: 'atlas-sdk', description: 'Atlas SDK client' }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(meetingsDir, '2026-11-08 1700 Weekly Sync.md'),
      [
        '---',
        'recurring_event_id: rec_wave7a',
        'attendees: [Alex Rivera, Sam Lee]',
        '---',
        '# Weekly Sync',
        'Prior decision: standardize on [[Dolt]] for versioned tables.',
      ].join('\n'),
      'utf8',
    );

    const startMs = Date.parse('2026-11-15T17:00:00Z');
    const sessionId = `abc-defg-hij_${startMs}`;
    const notePath = path.join(meetingsDir, '2026-11-15 1700 Weekly Sync.md');
    await fsp.writeFile(
      notePath,
      `---\nsession_id: ${sessionId}\n---\n## Notes\n- Check Dolt migration\n`,
      'utf8',
    );

    const transcriptPath = path.join(artifactsDir, `${sessionId}-transcript.json`);
    await fsp.writeFile(
      transcriptPath,
      JSON.stringify({
        sessionId,
        meetingCode: 'abc-defg-hij',
        title: 'Weekly Sync',
        startTime: startMs,
        utterances: [
          {
            speaker: 'Alex Rivera',
            timestamp: '17:01:00',
            text: 'We confirmed Dolt and QuorumSync work with atlas-sdk.',
          },
          {
            speaker: 'Sam Lee',
            timestamp: '17:01:20',
            text: 'Agreed, let us keep the AtlasDB spec updated before Friday.',
          },
        ],
      }),
      'utf8',
    );

    const eventsFile = path.join(dir, 'events.json');
    await fsp.writeFile(
      eventsFile,
      JSON.stringify([
        {
          id: 'evt-cur-7a',
          recurringEventId: 'rec_wave7a',
          summary: 'Weekly Sync',
          start: { dateTime: '2026-11-15T17:00:00Z' },
          end: { dateTime: '2026-11-15T18:00:00Z' },
          conferenceData: { conferenceId: 'abc-defg-hij' },
          organizer: { displayName: 'Alex Rivera', email: 'alex@example.com' },
          attendees: [
            { displayName: 'Alex Rivera', email: 'alex@example.com', self: true },
            { displayName: 'Sam Lee', email: 'sam@example.com', self: false },
          ],
          attachments: [
            {
              title: 'Migration Spec',
              fileUrl: 'https://docs.google.com/document/d/doc-wave7a/edit',
              mimeType: 'application/vnd.google-apps.document',
            },
          ],
        },
      ]),
      'utf8',
    );

    const cfgPath = path.join(dir, 'enrich-config.json');
    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        vaultDir,
        cacheDir: path.join(dir, 'cache'),
        link: {
          allowedReadRoots: [extraRoot],
        },
        glossary: {
          implicit: {
            enabled: true,
            vault: true,
            workspaceRoots: [],
            calendarWindowDays: 14,
            maxMatchedNotes: 3,
          },
        },
      }),
      'utf8',
    );

    const mockModel = {
      specificationVersion: 'v4',
      provider: 'apple',
      modelId: 'system',
      supportedUrls: {},
    };

    const gwsCalls = [];
    const res = await runSessionEnrich({
      sessionId,
      vaultDir,
      eventsFile,
      configPath: cfgPath,
      stages: ['calendar', 'glossary', 'minutes', 'summarize'],
      noLink: true,
      minutesModel: 'apple:system',
      summarizeModel: 'apple:system',
      model: mockModel,
      gwsRunner: async (args) => {
        gwsCalls.push(args);
        if (args[0] === 'drive' && args[2] === 'export') {
          return '- **QuorumSync**: Two-phase sync service for AtlasDB clusters.';
        }
        return '{}';
      },
      generateTextImpl: async ({ output }) => {
        if (output) {
          return {
            output: {
              sections: [],
              unclearSpans: [],
            },
            usage: { inputTokens: 10, outputTokens: 10 },
            finishReason: 'stop',
          };
        }
        return {
          text: '### Summary\nConfirmed Dolt and QuorumSync integration.',
          usage: { inputTokens: 10, outputTokens: 10 },
          finishReason: 'stop',
        };
      },
    });

    assert.equal(res.status, 'done');
    assert.ok(gwsCalls.some((a) => a[0] === 'drive' && a[1] === 'files' && a[2] === 'export'));

    const glossaryOut = JSON.parse(
      await fsp.readFile(path.join(artifactsDir, `${sessionId}-glossary.json`), 'utf8'),
    );
    const matchedNames = new Set(glossaryOut.matches.map((m) => m.canonical));
    assert.ok(matchedNames.has('Dolt'));
    assert.ok(matchedNames.has('QuorumSync'));
    assert.ok(matchedNames.has('atlas-sdk'));
    assert.ok(matchedNames.has('AtlasDB'));

    // Editing current session's notePath must NOT invalidate cached glossary stage
    await fsp.writeFile(
      notePath,
      `---\nsession_id: ${sessionId}\n---\n## Notes\n- Edited note body should not bust glossary cache\n`,
      'utf8',
    );
    const resCached = await runSessionEnrich({
      sessionId,
      vaultDir,
      eventsFile,
      configPath: cfgPath,
      stages: ['calendar', 'glossary'],
      noLink: true,
      gwsRunner: async (args) => {
        if (args[0] === 'drive' && args[2] === 'export') {
          return '- **QuorumSync**: Two-phase sync service for AtlasDB clusters.';
        }
        return '{}';
      },
    });
    assert.equal(resCached.stages.calendar.status, 'cached');
    assert.equal(resCached.stages.glossary.status, 'cached');
  });
});

test('Wave 8: multi-word all-English implicit term guard rejects prose phrases while keeping domain terms', async () => {
  const {
    extractDocumentTerms,
    extractWorkspaceTerms,
    isAllEnglishImplicitPhrase,
  } = await import('../src/glossary/index.mjs');

  // 1. Direct predicate checks
  assert.equal(isAllEnglishImplicitPhrase('How it works'), true);
  assert.equal(isAllEnglishImplicitPhrase('Talk About'), true);
  assert.equal(isAllEnglishImplicitPhrase('Port Already in Use'), true);
  assert.equal(isAllEnglishImplicitPhrase('eIPP'), false);
  assert.equal(isAllEnglishImplicitPhrase('SRR'), false);
  assert.equal(isAllEnglishImplicitPhrase('Dolt'), false);
  assert.equal(isAllEnglishImplicitPhrase('roas-software'), false);
  assert.equal(isAllEnglishImplicitPhrase('GNC'), false);
  assert.equal(isAllEnglishImplicitPhrase('Model Context Protocol'), false);
  assert.equal(isAllEnglishImplicitPhrase('Atlas Sync'), false);
  assert.equal(isAllEnglishImplicitPhrase('MS06'), false);

  await withTempDir(async (dir) => {
    // 2. Workspace & document loaders reject "How it works", "Talk About", "Port Already in Use"
    const wsRoot = path.join(dir, 'ws');
    const repoDir = path.join(wsRoot, 'atlas-core');
    await fsp.mkdir(repoDir, { recursive: true });
    await fsp.writeFile(
      path.join(repoDir, 'README.md'),
      [
        '# Atlas Core',
        '## How it works',
        '## Talk About',
        '## Port Already in Use',
        '## Atlas Sync',
        '## Model Context Protocol',
      ].join('\n'),
      'utf8',
    );
    const wsTerms = await extractWorkspaceTerms([wsRoot]);
    const wsNames = new Set(wsTerms.map((t) => t.canonical));
    assert.equal(wsNames.has('How it works'), false);
    assert.equal(wsNames.has('Talk About'), false);
    assert.equal(wsNames.has('Port Already in Use'), false);
    assert.ok(wsNames.has('Atlas Sync'));
    assert.ok(wsNames.has('Model Context Protocol'));

    const docNoise = extractDocumentTerms(
      'Discussing eIPP and SRR plus roas-software and MS06.',
      { title: 'Talk About' },
    );
    const docNames = new Set(docNoise.map((t) => t.canonical));
    assert.equal(docNames.has('Talk About'), false);
    assert.ok(docNames.has('eIPP'));
    assert.ok(docNames.has('SRR'));
    assert.ok(docNames.has('roas-software'));
    assert.ok(docNames.has('MS06'));

    // 3. Even if passed directly as broad-implicit / session-implicit, matchTranscriptGlossary blocks them,
    //    while explicit terms stay untouched and domain implicit terms still match.
    const idx = await buildOrLoadGlossaryIndex({
      sources: [
        {
          type: 'inline',
          terms: [
            { canonical: 'Explicit How it works', definition: 'Explicitly configured entry' },
            { canonical: 'How it works', sourceTier: 'broad-implicit' },
            { canonical: 'Talk About', sourceTier: 'session-implicit' },
            { canonical: 'Port Already in Use', sourceTier: 'broad-implicit' },
            { canonical: 'Atlas Sync', sourceTier: 'session-implicit', definition: 'Atlas Sync service' },
            { canonical: 'eIPP', sourceTier: 'session-implicit', definition: 'Integration pilot' },
            { canonical: 'SRR', abbreviation: 'SRR', sourceTier: 'session-implicit', definition: 'System Readiness Review' },
          ],
        },
      ],
      relatedCalendarTerms: [
        { canonical: 'How it works', definition: 'Should be filtered' },
        { canonical: 'Talk About', definition: 'Should be filtered' },
      ],
      cacheDir: path.join(dir, 'cache'),
      confusionPairsPath: path.join(dir, 'pairs.json'),
    });

    const matchRes = matchTranscriptGlossary(
      {
        utterances: [
          {
            speaker: 'Alex Rivera',
            text: 'Let us talk about how it works when port already in use happens during Atlas Sync, Eipp, and SRR.',
          },
        ],
      },
      idx,
    );
    const matched = new Set(matchRes.matches.map((m) => m.canonical));
    assert.equal(matched.has('How it works'), false);
    assert.equal(matched.has('Talk About'), false);
    assert.equal(matched.has('Port Already in Use'), false);
    assert.ok(matched.has('Atlas Sync'));
    assert.ok(matched.has('eIPP'));
    assert.ok(matched.has('SRR'));
  });
});

test('Wave 8: Confluence CQL implicit loader (mocked fetch) extracts eIPP/SRR, filters all-English titles, and degrades non-fatally when unset or failing', async () => {
  const { fetchConfluenceImplicitTerms } = await import('../src/glossary/index.mjs');
  const { runSessionEnrich } = await import('../src/enrich/runner.mjs');

  const sampleCalendar = {
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: 'code',
    eventId: 'evt-conf-1',
    recurringEventId: null,
    title: 'VDI Team Weekly',
    startTime: Date.parse('2026-11-15T17:00:00Z'),
    endTime: Date.parse('2026-11-15T18:00:00Z'),
    organizer: { name: 'Alex Rivera', email: 'alex@example.com' },
    attendees: [],
    description: 'Review eIPP and SRR status',
    htmlLink: null,
    location: null,
    attachments: [],
    links: [],
  };
  const sampleTranscript = {
    sessionId: 'conf-test_1794330240000',
    meetingCode: 'conf-test',
    title: 'VDI Team Weekly',
    startTime: Date.parse('2026-11-15T17:00:00Z'),
    utterances: [
      {
        speaker: 'Alex Rivera',
        timestamp: '17:00:10',
        text: 'We need to talk about how it works for Eipp and SRR in Atlas Sync.',
      },
    ],
  };

  // 1. Disabled by default -> zero fetch calls
  let fetchCalls = 0;
  const disabledRes = await fetchConfluenceImplicitTerms({
    calendar: sampleCalendar,
    transcript: sampleTranscript,
    confluenceConfig: { enabled: false },
    env: {
      CONFLUENCE_URL: 'https://wiki.example.invalid/wiki',
      CONFLUENCE_USERNAME: 'alex@example.com',
      CONFLUENCE_API_TOKEN: 'secret-conf-token-xyz',
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(disabledRes.terms.length, 0);
  assert.equal(fetchCalls, 0);

  // 2. Missing env vars -> skipped cleanly, zero fetch calls
  const missingEnvRes = await fetchConfluenceImplicitTerms({
    calendar: sampleCalendar,
    transcript: sampleTranscript,
    confluenceConfig: { enabled: true },
    env: {},
    fetchImpl: async () => {
      fetchCalls += 1;
      return new Response('{}', { status: 200 });
    },
  });
  assert.equal(missingEnvRes.skipped, true);
  assert.equal(missingEnvRes.reason, 'missing_credentials');
  assert.equal(missingEnvRes.terms.length, 0);
  assert.equal(fetchCalls, 0);

  // 3. HTTP non-200 & network throws -> strictly non-fatal & zero secret leakage
  const errRes = await fetchConfluenceImplicitTerms({
    calendar: sampleCalendar,
    transcript: sampleTranscript,
    confluenceConfig: { enabled: true },
    env: {
      CONFLUENCE_URL: 'https://wiki.example.invalid/wiki',
      CONFLUENCE_USERNAME: 'alex@example.com',
      CONFLUENCE_API_TOKEN: 'secret-conf-token-xyz',
    },
    fetchImpl: async () => new Response('Unauthorized', { status: 401 }),
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.terms.length, 0);
  assert.equal(JSON.stringify(errRes).includes('secret-conf-token-xyz'), false);

  const throwRes = await fetchConfluenceImplicitTerms({
    calendar: sampleCalendar,
    transcript: sampleTranscript,
    confluenceConfig: { enabled: true },
    env: {
      CONFLUENCE_URL: 'https://wiki.example.invalid/wiki',
      CONFLUENCE_USERNAME: 'alex@example.com',
      CONFLUENCE_API_TOKEN: 'secret-conf-token-xyz',
    },
    fetchImpl: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(throwRes.ok, false);
  assert.equal(throwRes.terms.length, 0);

  // 4. Mocked 200 Confluence CQL search extracts eIPP, SRR, Atlas Sync, rejects "How it works" & "Talk About"
  const seenRequests = [];
  const mockConfluenceFetch = async (url, init) => {
    seenRequests.push({ url, init });
    return new Response(
      JSON.stringify({
        results: [
          {
            title: 'VDI Team Weekly',
            excerpt: 'Tracked @@@hl@@@eIPP@@@endhl@@@ flight milestones and @@@hl@@@Atlas Sync@@@endhl@@@.',
          },
          {
            title: 'N820FE UAS SRR Process',
            excerpt: 'System Readiness Review (SRR) checklist and MS06 deliverables.',
          },
          {
            title: 'How it works',
            excerpt: 'Talk About common pitfalls and Port Already in Use troubleshooting.',
          },
          {
            title: 'Talk About',
            excerpt: 'General onboarding notes.',
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  await withTempDir(async (dir) => {
    const vaultDir = path.join(dir, 'vault');
    const meetingsDir = path.join(vaultDir, 'Meetings');
    const artifactsDir = path.join(meetingsDir, '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const sessionId = sampleTranscript.sessionId;
    await fsp.writeFile(
      path.join(artifactsDir, `${sessionId}-transcript.json`),
      JSON.stringify(sampleTranscript, null, 2),
      'utf8',
    );
    const eventsFile = path.join(dir, 'events.json');
    await fsp.writeFile(
      eventsFile,
      JSON.stringify([
        {
          id: 'evt-conf-1',
          summary: 'VDI Team Weekly',
          start: { dateTime: '2026-11-15T17:00:00Z' },
          end: { dateTime: '2026-11-15T18:00:00Z' },
          conferenceData: { conferenceId: 'conf-test' },
          organizer: { displayName: 'Alex Rivera', email: 'alex@example.com' },
          description: 'Review eIPP and SRR status',
        },
      ]),
      'utf8',
    );

    const cfgPath = path.join(dir, 'enrich-config.json');
    await fsp.writeFile(
      cfgPath,
      JSON.stringify({
        vaultDir,
        cacheDir: path.join(dir, 'cache'),
        glossary: {
          implicit: {
            enabled: false,
            confluence: {
              enabled: true,
              timeoutMs: 4000,
            },
          },
        },
      }),
      'utf8',
    );

    const runRes = await runSessionEnrich({
      sessionId,
      vaultDir,
      eventsFile,
      configPath: cfgPath,
      stages: ['calendar', 'glossary'],
      noLink: true,
      fetchImpl: mockConfluenceFetch,
      env: {
        ...process.env,
        CONFLUENCE_URL: 'https://wiki.example.invalid/wiki/',
        CONFLUENCE_USERNAME: 'alex@example.com',
        CONFLUENCE_API_TOKEN: 'secret-conf-token-xyz',
      },
    });
    assert.equal(runRes.status, 'done');
    assert.equal(seenRequests.length, 1);
    assert.match(seenRequests[0].url, /^https:\/\/wiki\.example\.invalid\/wiki\/rest\/api\/search\?cql=/);
    const expectedBasic = Buffer.from('alex@example.com:secret-conf-token-xyz', 'utf8').toString('base64');
    assert.equal(seenRequests[0].init.headers.Authorization, `Basic ${expectedBasic}`);

    const glossaryOut = JSON.parse(
      await fsp.readFile(path.join(artifactsDir, `${sessionId}-glossary.json`), 'utf8'),
    );
    const matchedNames = new Set(glossaryOut.matches.map((m) => m.canonical));
    assert.ok(matchedNames.has('eIPP'), `Expected eIPP match in ${JSON.stringify(glossaryOut.matches)}`);
    assert.ok(matchedNames.has('SRR'), `Expected SRR match in ${JSON.stringify(glossaryOut.matches)}`);
    assert.equal(matchedNames.has('How it works'), false);
    assert.equal(matchedNames.has('Talk About'), false);
    assert.equal(matchedNames.has('Port Already in Use'), false);
    assert.equal(JSON.stringify(glossaryOut).includes('secret-conf-token-xyz'), false);
  });
});
