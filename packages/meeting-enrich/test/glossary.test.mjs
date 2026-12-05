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
