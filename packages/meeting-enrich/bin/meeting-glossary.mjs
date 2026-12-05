#!/usr/bin/env node
import fsp from 'node:fs/promises';
import process from 'node:process';

import { loadEnrichConfig } from '../src/config.mjs';
import {
  DEFAULT_MAX_MATCHES,
  buildOrLoadGlossaryIndex,
  learnConfusionPair,
  listGlossaryEntries,
  matchTranscriptGlossary,
  writeFileAtomic,
} from '../src/glossary/index.mjs';
import { readTranscriptInput } from '../src/input.mjs';
import { formatEnrichError } from '../src/providers/errors.mjs';
import { CalendarV1Schema } from '../src/schemas/calendar.mjs';

function printMainHelp() {
  process.stdout.write(`meeting-glossary - ARPAbet phonetic & PanPhon articulatory glossary matcher

Usage:
  meeting-glossary <subcommand> [options]

Subcommands:
  match     Match transcript utterances against dictionaries, calendar terms, and confusion pairs
  learn     Record a heard -> canonical override in confusion-pairs.json (score 1.0)
  list      List indexed dictionary terms and learned confusion pairs
  help      Show help for a subcommand

Options:
  -h, --help      Show help

Examples:
  meeting-glossary match --in session-transcript.json --json
  meeting-glossary match --in - --calendar calendar.v1.json --out glossary.v1.json
  meeting-glossary learn "ack me" ACME --note "ACME Telemetry Engine" --json
  meeting-glossary list --config ~/.config/meeting-enrich/config.json --json
`);
}

function printSubcommandHelp(sub) {
  if (sub === 'match') {
    process.stdout.write(`Usage:
  meeting-glossary match [options]

Options:
  --in <file|->            Input transcript JSON path or "-" for stdin (default: "-")
  --calendar <file>        Optional calendar.v1.json for attendee/title/description terms
  --dict <file>            Optional extra dictionary file (.xml, .json, .tsv); repeatable
  --config <path>          Path to meeting-enrich config.json
  --max-matches <n>        Maximum distinct matches to emit (1..40, default: 40)
  --out <file>             Write glossary.v1 JSON to file
  --json                   Print glossary.v1 JSON to stdout
  -h, --help               Show this help

Examples:
  meeting-glossary match --in transcript.json --json
  cat transcript.json | meeting-glossary match --in - --calendar calendar.v1.json --out glossary.v1.json
  meeting-glossary match --in transcript.json --dict ./terms.xml --max-matches 20 --json
`);
    return;
  }

  if (sub === 'learn') {
    process.stdout.write(`Usage:
  meeting-glossary learn <heard> <canonical> [options]

Arguments:
  <heard>                  Spoken/ASR phrase as heard in transcripts (e.g. "ack me")
  <canonical>              Canonical term to resolve to (e.g. "ACME")

Options:
  --note <str>             Optional description or context note
  --config <path>          Path to meeting-enrich config.json
  --json                   Print JSON result to stdout
  -h, --help               Show this help

Examples:
  meeting-glossary learn "ack me" ACME --note "ACME Telemetry Engine"
  meeting-glossary learn "fast wreck" FastReq --json
`);
    return;
  }

  if (sub === 'list') {
    process.stdout.write(`Usage:
  meeting-glossary list [options]

Options:
  --calendar <file>        Optional calendar.v1.json to include extracted terms
  --dict <file>            Optional extra dictionary file (.xml, .json, .tsv); repeatable
  --config <path>          Path to meeting-enrich config.json
  --json                   Print JSON output to stdout
  -h, --help               Show this help

Examples:
  meeting-glossary list --json
  meeting-glossary list --calendar calendar.v1.json --config ~/.config/meeting-enrich/config.json
`);
    return;
  }

  printMainHelp();
}

function parseFlags(argv) {
  const positionals = [];
  const opts = {
    inPath: '-',
    calendarPath: '',
    configPath: '',
    outPath: '',
    note: '',
    maxMatches: DEFAULT_MAX_MATCHES,
    dicts: [],
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--in') {
      opts.inPath = argv[++i] ?? '';
      if (!opts.inPath) throw new Error('--in requires a file path or "-"');
    } else if (arg === '--calendar') {
      opts.calendarPath = argv[++i] ?? '';
      if (!opts.calendarPath) throw new Error('--calendar requires a file path');
    } else if (arg === '--config') {
      opts.configPath = argv[++i] ?? '';
      if (!opts.configPath) throw new Error('--config requires a file path');
    } else if (arg === '--out') {
      opts.outPath = argv[++i] ?? '';
      if (!opts.outPath) throw new Error('--out requires a file path');
    } else if (arg === '--note') {
      opts.note = argv[++i] ?? '';
    } else if (arg === '--dict') {
      const dictPath = argv[++i] ?? '';
      if (!dictPath) throw new Error('--dict requires a file path');
      opts.dicts.push({ type: 'auto', path: dictPath });
    } else if (arg === '--max-matches') {
      const raw = argv[++i];
      const num = Number.parseInt(raw, 10);
      if (!Number.isFinite(num) || num < 1 || num > DEFAULT_MAX_MATCHES) {
        throw new Error(`--max-matches must be an integer between 1 and ${DEFAULT_MAX_MATCHES}`);
      }
      opts.maxMatches = num;
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      positionals.push(arg);
    }
  }

  return { positionals, opts };
}

async function readCalendarFile(calendarPath) {
  if (!calendarPath) return null;
  const raw = await fsp.readFile(calendarPath, 'utf8');
  const parsed = JSON.parse(raw);
  return CalendarV1Schema.parse(parsed);
}

async function runMatch(argv) {
  const { positionals, opts } = parseFlags(argv);
  if (opts.help) {
    printSubcommandHelp('match');
    return;
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments for match: ${positionals.join(' ')}`);
  }

  const { config, configPath } = await loadEnrichConfig({
    configPath: opts.configPath || undefined,
  });
  const calendar = await readCalendarFile(opts.calendarPath);
  const transcript = await readTranscriptInput(opts.inPath);
  const sources = [...(config.glossary?.sources || []), ...opts.dicts];

  const index = await buildOrLoadGlossaryIndex({
    config,
    configPath,
    sources,
    calendar,
    transcript,
  });

  const result = matchTranscriptGlossary(transcript, index, {
    maxMatches: opts.maxMatches,
  });

  const serialized = `${JSON.stringify(result, null, 2)}\n`;
  if (opts.outPath) {
    await writeFileAtomic(opts.outPath, serialized);
    if (opts.json) {
      process.stdout.write(serialized);
    } else {
      process.stderr.write(
        `Wrote ${result.matches.length} glossary matches (${result.totalIndexed} indexed) to ${opts.outPath}\n`,
      );
    }
    return;
  }

  process.stdout.write(serialized);
}

async function runLearn(argv) {
  const { positionals, opts } = parseFlags(argv);
  if (opts.help) {
    printSubcommandHelp('learn');
    return;
  }
  if (positionals.length < 2) {
    throw new Error('learn requires <heard> and <canonical> arguments. Run "meeting-glossary learn --help".');
  }
  const [heard, canonical, ...extra] = positionals;
  if (extra.length > 0) {
    throw new Error(`Unexpected extra arguments for learn: ${extra.join(' ')}`);
  }

  const res = await learnConfusionPair({
    heard,
    canonical,
    note: opts.note,
    configPath: opts.configPath || undefined,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Saved confusion pair: "${res.pair.heard}" -> "${res.pair.canonical}" (${res.totalPairs} total in ${res.path})\n`,
    );
  }
}

async function runList(argv) {
  const { positionals, opts } = parseFlags(argv);
  if (opts.help) {
    printSubcommandHelp('list');
    return;
  }
  if (positionals.length > 0) {
    throw new Error(`Unexpected positional arguments for list: ${positionals.join(' ')}`);
  }

  const { config, configPath } = await loadEnrichConfig({
    configPath: opts.configPath || undefined,
  });
  const calendar = await readCalendarFile(opts.calendarPath);
  const sources = [...(config.glossary?.sources || []), ...opts.dicts];
  const res = await listGlossaryEntries({
    configPath,
    sources,
    calendar,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  process.stdout.write(
    `Indexed terms (${res.totalTerms}):\n` +
      res.terms
        .map(
          (t) =>
            `  - ${t.canonical}${t.abbreviation ? ` (${t.abbreviation})` : ''}${t.definition ? `: ${t.definition}` : ''}`,
        )
        .join('\n') +
      '\n',
  );
  process.stdout.write(
    `\nConfusion pairs (${res.totalConfusionPairs}) [${res.confusionPairsPath}]:\n` +
      res.confusionPairs
        .map((p) => `  - "${p.heard}" -> ${p.canonical}${p.note ? ` (${p.note})` : ''}`)
        .join('\n') +
      '\n',
  );
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 0 || args[0] === '-h' || args[0] === '--help') {
    printMainHelp();
    return;
  }

  const sub = args[0];
  const rest = args.slice(1);

  if (sub === 'help') {
    printSubcommandHelp(rest[0]);
    return;
  }
  if (sub === 'match') {
    await runMatch(rest);
    return;
  }
  if (sub === 'learn') {
    await runLearn(rest);
    return;
  }
  if (sub === 'list') {
    await runList(rest);
    return;
  }

  throw new Error(`Unknown subcommand: ${sub}. Run "meeting-glossary --help" for usage.`);
}

main().catch((err) => {
  console.error(`meeting-glossary error: ${formatEnrichError(err)}`);
  process.exitCode = 1;
});
