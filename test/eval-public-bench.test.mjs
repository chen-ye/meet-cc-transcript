import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { normalizeTranscriptInput } from '../packages/meeting-enrich/src/input.mjs';
import {
  buildIsolatedEnrichConfig,
  convertAmiMeetingToCanonical,
  convertExtractiveMeetingToCanonical,
  detectMalformedMarkdownArtifacts,
  parseAmiAbssummXml,
  parseAmiExtsummAndSummlink,
  parseAmiMeetingsXml,
  parseCliArgs,
  parseSummarySections,
  scoreEvaluationRun,
  scoreMeetingOutput,
  selectStratifiedExtractiveMeetings,
} from '../scripts/eval-public-bench.mjs';

const execFileAsync = promisify(execFile);
const SCRIPT_PATH = fileURLToPath(new URL('../scripts/eval-public-bench.mjs', import.meta.url));

test('parseCliArgs handles subcommands, defaults, and rejects invalid flags', () => {
  const def = parseCliArgs([], { homeDir: '/tmp/home' });
  assert.equal(def.command, 'all');
  assert.equal(def.dataset, 'all');
  assert.equal(def.split, 'test');
  assert.equal(def.limit, 5);
  assert.equal(def.mode, 'asr');
  assert.equal(def.cacheDir, path.resolve('/tmp/home/.cache/meet-transcript-eval'));
  assert.equal(def.outDir, path.resolve('/tmp/home/.cache/meet-transcript-eval/runs/latest'));

  const custom = parseCliArgs(
    [
      'fetch',
      '--dataset', 'extractive',
      '--hf-config', 'ami',
      '--split', 'validation',
      '--limit', '3',
      '--mode', 'clean',
      '--out-dir', '/tmp/custom-out',
      '--model', 'custom:test-model',
      '--dry-run',
      '--json',
    ],
    { homeDir: '/tmp/home' },
  );
  assert.equal(custom.command, 'fetch');
  assert.equal(custom.dataset, 'extractive');
  assert.equal(custom.hfConfig, 'ami');
  assert.equal(custom.split, 'validation');
  assert.equal(custom.limit, 3);
  assert.equal(custom.mode, 'clean');
  assert.equal(custom.outDir, path.resolve('/tmp/custom-out'));
  assert.equal(custom.model, 'custom:test-model');
  assert.equal(custom.dryRun, true);
  assert.equal(custom.json, true);

  assert.throws(() => parseCliArgs(['bogus']), /Unknown command/);
  assert.throws(() => parseCliArgs(['--dataset', 'nope']), /Invalid --dataset/);
  assert.throws(() => parseCliArgs(['--limit', '-1']), /Invalid --limit/);
});

test('AMI XML adapter parses ASR words/segments, abssumm, extsumm, summlink, and validates against normalizeTranscriptInput', () => {
  const meetingsXml = `<?xml version="1.0" encoding="UTF-8"?>
<nite:root>
  <meeting nite:id="meet_99" type="scenario" observation="SYN100a" dateOnly="12-03-2006" startTime="14h30" duration="600" seen_type="none">
    <speaker nite:id="SYN100a_1" nxt_agent="A" role="PM"/>
    <speaker nite:id="SYN100a_2" nxt_agent="B" role="UI"/>
  </meeting>
</nite:root>`;

  const meetingsMap = parseAmiMeetingsXml(meetingsXml);
  const meta = meetingsMap.get('SYN100a');
  assert.ok(meta);
  assert.deepEqual(meta.speakerRoles, { A: 'PM', B: 'UI' });

  const asrWordsA = `<nite:root>
    <sil nite:id="SYN100a.A.sil0" starttime="1.0" endtime="1.2"/>
    <w nite:id="SYN100a.A.aw1" starttime="1.2" endtime="1.6">We&#39;ll</w>
    <w nite:id="SYN100a.A.aw2" starttime="1.6" endtime="2.1">use</w>
    <w nite:id="SYN100a.A.aw3" starttime="2.1" endtime="2.7">rubber</w>
    <w nite:id="SYN100a.A.aw4" starttime="2.7" endtime="3.2">buttons</w>
    <sil nite:id="SYN100a.A.sil5" starttime="3.2" endtime="3.4"/>
  </nite:root>`;
  const asrSegsA = `<nite:root>
    <segment nite:id="SYN100a.A.asg.1">
      <nite:child href="SYN100a.A.words.xml#id(SYN100a.A.sil0)..id(SYN100a.A.sil5)"/>
    </segment>
  </nite:root>`;

  const asrWordsB = `<nite:root>
    <w nite:id="SYN100a.B.aw1" starttime="5.0" endtime="5.4">I&#39;ll</w>
    <w nite:id="SYN100a.B.aw2" starttime="5.4" endtime="5.9">draft</w>
    <w nite:id="SYN100a.B.aw3" starttime="5.9" endtime="6.3">the</w>
    <w nite:id="SYN100a.B.aw4" starttime="6.3" endtime="6.9">layout</w>
  </nite:root>`;
  const asrSegsB = `<nite:root>
    <segment nite:id="SYN100a.B.asg.1">
      <nite:child href="SYN100a.B.words.xml#SYN100a.B.aw1"/>
      <nite:child href="SYN100a.B.words.xml#SYN100a.B.aw2"/>
      <nite:child href="SYN100a.B.words.xml#SYN100a.B.aw3"/>
      <nite:child href="SYN100a.B.words.xml#SYN100a.B.aw4"/>
    </segment>
  </nite:root>`;

  const manWordsA = `<nite:root>
    <w nite:id="SYN100a.A.words0" starttime="1.15" endtime="1.5">We&#39;ll</w>
    <w nite:id="SYN100a.A.words1" starttime="1.5" endtime="2.0">use</w>
    <w nite:id="SYN100a.A.words2" starttime="2.0" endtime="2.6">rubber</w>
    <w nite:id="SYN100a.A.words3" starttime="2.6" endtime="3.1">buttons</w>
    <w nite:id="SYN100a.A.words4" starttime="3.1" endtime="3.1" punc="true">.</w>
  </nite:root>`;
  const manDaA = `<nite:root>
    <dact nite:id="SYN100a.A.dialog-act.s1.1">
      <nite:child href="SYN100a.A.words.xml#id(SYN100a.A.words0)..id(SYN100a.A.words4)"/>
    </dact>
  </nite:root>`;

  const abssummXml = `<nite:root>
    <abstract nite:id="abs.1">
      <sentence nite:id="SYN100a.s.1">The team selected rubber buttons for the casing.</sentence>
    </abstract>
    <actions nite:id="act.1">
      <sentence nite:id="SYN100a.s.2">The UI designer will draft the layout.</sentence>
    </actions>
    <decisions nite:id="dec.1">
      <sentence nite:id="SYN100a.s.3">NA.</sentence>
    </decisions>
    <problems nite:id="prob.1">
      <sentence nite:id="SYN100a.s.4">None.</sentence>
    </problems>
  </nite:root>`;

  const extsummXml = `<nite:root>
    <extsumm>
      <nite:child href="SYN100a.A.dialog-act.xml#id(SYN100a.A.dialog-act.s1.1)"/>
    </extsumm>
  </nite:root>`;

  const summlinkXml = `<nite:root>
    <summlink>
      <nite:pointer role="extractive" href="SYN100a.A.dialog-act.xml#id(SYN100a.A.dialog-act.s1.1)"/>
      <nite:pointer role="abstractive" href="SYN100a.abssumm.xml#id(SYN100a.s.1)"/>
    </summlink>
  </nite:root>`;

  const parsedAbs = parseAmiAbssummXml(abssummXml);
  assert.equal(parsedAbs.abstract.length, 1);
  assert.equal(parsedAbs.actions.length, 1);
  assert.equal(parsedAbs.decisions.length, 0);
  assert.equal(parsedAbs.problems.length, 0);

  const parsedLinks = parseAmiExtsummAndSummlink(extsummXml, summlinkXml);
  assert.equal(parsedLinks.extractiveDactIds.has('SYN100a.A.dialog-act.s1.1'), true);

  const { transcript, groundTruth } = convertAmiMeetingToCanonical({
    meetingId: 'SYN100a',
    mode: 'asr',
    meetingMeta: meta,
    speakerStreams: [
      {
        speaker: 'A',
        segmentsXml: asrSegsA,
        wordsXml: asrWordsA,
        manualDialogActXml: manDaA,
        manualWordsXml: manWordsA,
      },
      {
        speaker: 'B',
        segmentsXml: asrSegsB,
        wordsXml: asrWordsB,
      },
    ],
    abssummXml,
    extsummXml,
    summlinkXml,
  });

  assert.equal(transcript.utterances.length, 2);
  assert.equal(transcript.utterances[0].text, "We'll use rubber buttons");
  assert.equal(transcript.utterances[1].text, "I'll draft the layout");

  const normalized = normalizeTranscriptInput(transcript);
  assert.equal(normalized.sourceFormat, 'meet-sink');
  assert.equal(normalized.utterances[0].utteranceId, 'u001');
  assert.deepEqual(groundTruth.importantUtteranceIds, ['u001']);
  assert.equal(groundTruth.actionItems[0].text, 'The UI designer will draft the layout.');
});

test('Extractive adapter handles ASR/clean modes, owner/deadline spans, hard negatives, and stratification', () => {
  const rows = [
    {
      note_id: 'hn-00001',
      source: 'synthetic_hn',
      meeting_type: 'stakeholder_update',
      domain: 'product',
      sentence_id: 0,
      speaker: 'Alex Rivera',
      sentence_text: 'Because legal decided last month we stop offering unlimited liability.',
      sentence_text_asr: 'because legal decided last month we stop offering unlimited liability',
      importance: 0,
      zone: 'discussion',
      segment_id: 'hn-reported_elsewhere-011-v2',
      family_id: 'hn-reported_elsewhere-011',
      hard_negative: true,
      token_count: 10,
      spans: [],
    },
    {
      note_id: 'hn-00001',
      source: 'synthetic_hn',
      meeting_type: 'stakeholder_update',
      domain: 'product',
      sentence_id: 1,
      speaker: 'Sam Lee',
      sentence_text: "We'll announce the price increase in the newsletter.",
      sentence_text_asr: "we'll announce the price increase in the newsletter",
      importance: 0,
      zone: 'decision',
      segment_id: 'hn-reversed_decision-010-v2',
      family_id: 'hn-reversed_decision-010',
      hard_negative: true,
      token_count: 8,
      spans: [],
    },
    {
      note_id: 'hn-00001',
      source: 'synthetic_hn',
      meeting_type: 'stakeholder_update',
      domain: 'product',
      sentence_id: 2,
      speaker: 'Alex Rivera',
      sentence_text: 'Right, account managers tell their customers first, then the newsletter.',
      sentence_text_asr: 'right account managers tell their customers first then the newsletter',
      importance: 1,
      zone: 'decision',
      segment_id: 'hn-reversed_decision-010-v2',
      family_id: 'hn-reversed_decision-010',
      hard_negative: true,
      token_count: 10,
      spans: [],
    },
    {
      note_id: 'hn-00001',
      source: 'synthetic_hn',
      meeting_type: 'stakeholder_update',
      domain: 'product',
      sentence_id: 3,
      speaker: 'Sam Lee',
      sentence_text: 'Joaquín sends the reminder by October 17.',
      sentence_text_asr: 'joaquin sends the reminder by october 17',
      importance: 1,
      zone: 'action_item',
      segment_id: 'act-001',
      family_id: 'act-001',
      hard_negative: false,
      token_count: 7,
      spans: [
        { start: 0, end: 7, role: 'owner' },
        { start: 29, end: 40, role: 'deadline' },
      ],
    },
  ];

  const { transcript, groundTruth } = convertExtractiveMeetingToCanonical({
    noteId: 'hn-00001',
    hfConfig: 'synthetic',
    split: 'test',
    mode: 'asr',
    rows,
  });

  assert.equal(transcript.utterances[0].text, 'because legal decided last month we stop offering unlimited liability');
  const normalized = normalizeTranscriptInput(transcript);
  assert.equal(normalized.utterances.length, 4);

  assert.equal(groundTruth.decisions.length, 1);
  assert.equal(groundTruth.decisions[0].utteranceId, 'u003');
  assert.equal(groundTruth.actionItems.length, 1);
  assert.equal(groundTruth.actionItems[0].owner, 'Joaquín');
  assert.equal(groundTruth.actionItems[0].deadline, 'October 17');
  assert.equal(groundTruth.hardNegatives.length, 2);
  assert.deepEqual(groundTruth.hardNegatives[1].siblingPositiveIds, ['u003']);

  const stratified = selectStratifiedExtractiveMeetings(
    ['add-1', 'add-2', 'syn-1', 'syn-2', 'hn-1', 'hn-2'],
    4,
  );
  assert.deepEqual(stratified, ['hn-1', 'syn-1', 'add-1', 'hn-2']);
});

test('scoreMeetingOutput measures citations, malformed artifacts, owner attribution, hard-negative leaks, and grounding', () => {
  const groundTruth = {
    dataset: 'extractive',
    meetingId: 'hn-00001',
    mode: 'asr',
    decisions: [
      {
        utteranceId: 'u003',
        text: 'Right, account managers tell their customers first, then the newsletter.',
      },
    ],
    actionItems: [
      {
        utteranceId: 'u004',
        text: 'Joaquín sends the reminder by October 17.',
        owner: 'Joaquín',
        deadline: 'October 17',
      },
    ],
    hardNegatives: [
      {
        utteranceId: 'u001',
        familyId: 'hn-reported_elsewhere-011',
        text: 'Because legal decided last month we stop offering unlimited liability.',
        siblingPositiveIds: [],
        siblingPositiveTexts: [],
      },
      {
        utteranceId: 'u002',
        familyId: 'hn-reversed_decision-010',
        text: "We'll announce the price increase in the newsletter.",
        siblingPositiveIds: ['u003'],
        siblingPositiveTexts: [
          'Right, account managers tell their customers first, then the newsletter.',
        ],
      },
    ],
    importantUtteranceIds: ['u003', 'u004'],
  };

  const goodMinutes = {
    sections: [
      {
        heading: 'Outcomes',
        items: [
          { speaker: 'Alex Rivera', modality: 'decision', owner: null, text: 'Account managers tell customers before newsletter', utteranceIds: ['u003'] },
          { speaker: 'Sam Lee', modality: 'action', owner: 'Joaquín', text: 'Send reminder by October 17', utteranceIds: ['u004'] },
        ],
      },
    ],
  };

  const goodSummary = `### Summary
Team aligned on customer communication order [10:00 ^u003].

### Decisions
- Account managers will notify customers first, followed by the newsletter [10:00 ^u003].

### Action Items
- [ ] **Joaquin**: Send the reminder by October 17 [10:00 ^u004]
`;

  const goodScore = scoreMeetingOutput({
    groundTruth,
    minutes: goodMinutes,
    summaryMarkdown: goodSummary,
    summarizeResult: { meta: { validCitations: ['u003', 'u004'], droppedCitations: [] } },
    transcript: { utterances: [{}, {}, {}, {}] },
  });

  assert.equal(goodScore.hygiene.validCitationsCount, 2);
  assert.equal(goodScore.hygiene.droppedCitationsCount, 0);
  assert.equal(goodScore.hygiene.malformedCitationCount, 0);
  assert.equal(goodScore.hygiene.malformedCheckboxCount, 0);
  assert.equal(goodScore.hygiene.speakerNullRate, 0);
  assert.equal(goodScore.extraction.decisionRecall, 1);
  assert.equal(goodScore.extraction.actionRecall, 1);
  assert.equal(goodScore.extraction.summaryOwnerAccuracy, 1);
  assert.equal(goodScore.extraction.minutesOwnerAccuracy, 1);
  assert.equal(goodScore.hardNegatives.falsePositiveRate, 0);
  assert.equal(goodScore.grounding.citationGroundingPrecision, 1);

  const badSummary = `### Summary
Notes [[^u001].

### Decisions
- Legal decided last month we stop offering unlimited liability [10:00 ^u001].

### Action Items
- [ ] ] **Sam Lee**: Send reminder by October 17 [10:00 ^u004]
`;
  const badMinutes = {
    sections: [
      {
        heading: 'Other',
        items: [
          { speaker: null, modality: 'statement', owner: null, text: 'Something', utteranceIds: ['u001'] },
        ],
      },
    ],
  };

  const artifacts = detectMalformedMarkdownArtifacts(badSummary);
  assert.equal(artifacts.malformedCitations.length, 1);
  assert.equal(artifacts.malformedCheckboxes.length, 1);

  const parsedSections = parseSummarySections(badSummary);
  assert.equal(parsedSections.decisions.length, 1);

  const badScore = scoreMeetingOutput({
    groundTruth,
    minutes: badMinutes,
    summaryMarkdown: badSummary,
    summarizeResult: { meta: { validCitations: ['u001', 'u004'], droppedCitations: ['u999'] } },
    transcript: { utterances: [{}, {}, {}, {}] },
  });

  assert.equal(badScore.hygiene.droppedCitationsCount, 1);
  assert.equal(badScore.hygiene.malformedCitationCount, 1);
  assert.equal(badScore.hygiene.malformedCheckboxCount, 1);
  assert.equal(badScore.hygiene.speakerNullRate, 1);
  assert.equal(badScore.hardNegatives.leakedCount, 1);
  assert.equal(badScore.hardNegatives.falsePositiveRate, 0.5);
  assert.equal(badScore.extraction.summaryOwnerAccuracy, 0);
});

test('buildIsolatedEnrichConfig isolates vault/sink paths and score CLI writes scorecard.{json,md}', async () => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = await fsp.mkdtemp(path.join(realTmp, 'eval-bench-test-'));
  try {
    const baseCfgPath = path.join(tmpDir, 'base-config.json');
    await fsp.writeFile(
      baseCfgPath,
      JSON.stringify({
        vaultDir: '/should/not/be/used',
        sinkConfigPath: '/should/not/be/used/sink.json',
        providers: {
          custom: {
            myprov: { baseURL: 'http://127.0.0.1:9999/v1', apiKey: '$TEST_KEY' },
          },
        },
      }),
      'utf8',
    );

    const isolated = await buildIsolatedEnrichConfig({
      baseConfigPath: baseCfgPath,
      isolatedDir: path.join(tmpDir, 'iso'),
      model: 'myprov:fast',
      preset: 'auto',
    });
    const writtenCfg = JSON.parse(await fsp.readFile(isolated.configPath, 'utf8'));
    assert.equal(writtenCfg.vaultDir, path.join(tmpDir, 'iso', 'vault'));
    assert.equal(fs.existsSync(writtenCfg.sinkConfigPath), false);
    assert.equal(writtenCfg.providers.custom.myprov.baseURL, 'http://127.0.0.1:9999/v1');
    assert.equal(writtenCfg.minutes.model, 'myprov:fast');
    assert.equal(writtenCfg.summarize.model, 'myprov:fast');

    const outDir = path.join(tmpDir, 'out');
    const mDir = path.join(outDir, 'meetings', 'extractive', 'syn-test-1');
    await fsp.mkdir(mDir, { recursive: true });
    await fsp.writeFile(
      path.join(mDir, 'groundTruth.json'),
      JSON.stringify({
        dataset: 'extractive',
        meetingId: 'syn-test-1',
        mode: 'asr',
        decisions: [{ utteranceId: 'u001', text: 'Ship v2 on Friday.' }],
        actionItems: [],
        hardNegatives: [],
        importantUtteranceIds: ['u001'],
      }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(mDir, 'minutes.v1.json'),
      JSON.stringify({
        sections: [
          {
            heading: 'Decisions',
            items: [{ speaker: 'Alex', modality: 'decision', owner: null, text: 'Ship v2 on Friday', utteranceIds: ['u001'] }],
          },
        ],
      }),
      'utf8',
    );
    await fsp.writeFile(
      path.join(mDir, 'summary.md'),
      '### Summary\nShip v2 [10:00 ^u001].\n\n### Decisions\n- Ship v2 on Friday [10:00 ^u001].\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(mDir, 'summarize-result.json'),
      JSON.stringify({ meta: { validCitations: ['u001'], droppedCitations: [] } }),
      'utf8',
    );

    const { stdout } = await execFileAsync(process.execPath, [
      SCRIPT_PATH,
      'score',
      '--out-dir',
      outDir,
      '--json',
    ]);
    const scorecard = JSON.parse(stdout);
    assert.equal(scorecard.overall.meetings, 1);
    assert.equal(scorecard.overall.extraction.decisionRecall, 1);
    assert.equal(fs.existsSync(path.join(outDir, 'scorecard.json')), true);
    assert.equal(fs.existsSync(path.join(outDir, 'scorecard.md')), true);

    const directScore = await scoreEvaluationRun(outDir);
    assert.equal(directScore.overall.meetings, 1);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test('scoreMeetingOutput and scorecard.{json,md} compute +/-2 decisionUtteranceOverlap and actionUtteranceOverlap for AMI groundTruth', async () => {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = await fsp.mkdtemp(path.join(realTmp, 'eval-ami-overlap-'));
  try {
    const groundTruth = {
      dataset: 'ami',
      meetingId: 'ES2004a',
      mode: 'asr',
      decisions: [
        { id: 'd1', text: 'Use kinetic battery and rubber buttons.' },
        { id: 'd2', text: 'Target selling price is 25 euros.' },
      ],
      actionItems: [
        { id: 'a1', text: 'Industrial designer will work on internal components.', owner: null, deadline: null },
        { id: 'a2', text: 'Marketing will survey user preferences.', owner: null, deadline: null },
      ],
      hardNegatives: [],
      importantUtteranceIds: ['u010', 'u025', 'u050', 'u080'],
      decisionUtteranceIds: ['u010', 'u050'],
      actionUtteranceIds: ['u025', 'u080'],
    };

    // Predict u012 (+/-2 of u010 -> hit), u040 (not within +/-2 of u050 -> miss) => 0.5 decisionUtteranceOverlap
    // Predict u024 (+/-2 of u025 -> hit), u079 (+/-2 of u080 -> hit) => 1.0 actionUtteranceOverlap
    const summaryMarkdown = [
      '### Summary',
      '%% mt:begin summary %%',
      'Team selected kinetic battery and delegated follow-ups [10:00 ^u010].',
      '%% mt:end summary %%',
      '',
      '### Decisions',
      '%% mt:begin decisions %%',
      '- Use kinetic battery and rubber buttons [10:01 ^u012].',
      '- Discussed packaging options [10:04 ^u040].',
      '%% mt:end decisions %%',
      '',
      '### Action Items',
      '%% mt:begin action-items %%',
      '- [ ] **Industrial Designer**: Work on internal components [10:02 ^u024]',
      '- [ ] **Marketing**: Survey user preferences [10:08 ^u079]',
      '%% mt:end action-items %%',
    ].join('\n');

    const score = scoreMeetingOutput({
      groundTruth,
      summaryMarkdown,
      summarizeResult: { meta: { validCitations: ['u010', 'u012', 'u024', 'u040', 'u079'], droppedCitations: [] } },
      transcript: { utterances: Array.from({ length: 90 }, () => ({})) },
    });

    assert.equal(score.grounding.decisionUtteranceCount, 2);
    assert.equal(score.grounding.coveredDecisionUtteranceCount, 1);
    assert.equal(score.grounding.decisionUtteranceOverlap, 0.5);
    assert.equal(score.grounding.actionUtteranceCount, 2);
    assert.equal(score.grounding.coveredActionUtteranceCount, 2);
    assert.equal(score.grounding.actionUtteranceOverlap, 1);

    // Ensure %% mt:begin/end %% markers were NOT counted as decision items
    const parsed = parseSummarySections(summaryMarkdown);
    assert.equal(parsed.decisions.length, 2);
    assert.equal(parsed.actionItems.length, 2);

    const mDir = path.join(tmpDir, 'meetings', 'ami', 'ES2004a');
    await fsp.mkdir(mDir, { recursive: true });
    await fsp.writeFile(path.join(mDir, 'groundTruth.json'), JSON.stringify(groundTruth), 'utf8');
    await fsp.writeFile(path.join(mDir, 'summary.md'), summaryMarkdown, 'utf8');
    const scorecard = await scoreEvaluationRun(tmpDir);
    assert.equal(scorecard.overall.grounding.decisionUtteranceOverlap, 0.5);
    assert.equal(scorecard.overall.grounding.actionUtteranceOverlap, 1);
    assert.equal(scorecard.byDataset.ami.grounding.decisionUtteranceOverlap, 0.5);
    assert.equal(scorecard.byDataset.ami.grounding.actionUtteranceOverlap, 1);

    const md = await fsp.readFile(path.join(tmpDir, 'scorecard.md'), 'utf8');
    assert.match(md, /Dec Utt Overlap \(\+\/-2\)/);
    assert.match(md, /Act Utt Overlap \(\+\/-2\)/);
    assert.match(md, /50\.0%/);
    assert.match(md, /100\.0%/);
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
