#!/usr/bin/env node

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const MINUTES_BIN = path.join(REPO_ROOT, 'packages', 'meeting-enrich', 'bin', 'meeting-minutes.mjs');
const SUMMARIZE_BIN = path.join(REPO_ROOT, 'packages', 'meeting-enrich', 'bin', 'meeting-summarize.mjs');

export const AMI_AUTO_ZIP_URL =
  'https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_auto_1.5.1.zip';
export const AMI_MANUAL_ZIP_URL =
  'https://groups.inf.ed.ac.uk/ami/AMICorpusAnnotations/ami_public_manual_1.6.2.zip';
export const HF_DATASET_ID = 'Jvachier/meeting-notes-extractive-v1';
export const HF_ROWS_BASE_URL = 'https://datasets-server.huggingface.co/rows';

export const CANONICAL_AMI_TEST_IDS = Object.freeze([
  'ES2004a', 'ES2004b', 'ES2004c', 'ES2004d',
  'ES2014a', 'ES2014b', 'ES2014c', 'ES2014d',
  'IS1009a', 'IS1009b', 'IS1009c', 'IS1009d',
  'TS3003a', 'TS3003b', 'TS3003c', 'TS3003d',
  'TS3007a', 'TS3007b', 'TS3007c', 'TS3007d',
]);

const VALID_COMMANDS = new Set(['all', 'fetch', 'run', 'score']);
const VALID_DATASETS = new Set(['ami', 'extractive', 'all']);
const VALID_SPLITS = new Set(['test', 'validation', 'train']);
const VALID_MODES = new Set(['asr', 'clean']);
const VALID_HF_CONFIGS = new Set(['synthetic', 'ami']);
const VALID_CITATION_STYLES = new Set(['standalone', 'obsidian', 'auto']);

const EMPTY_ABSSUMM_RE = /^(?:n\/?a|none|nothing|nil|null|-+|\.+)\.?$/i;

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'by', 'from', 'as', 'into', 'out', 'up', 'down', 'over', 'about', 'it', 'its', 'they',
  'them', 'their', 'we', 'our', 'us', 'you', 'your', 'he', 'him', 'his', 'she', 'her', 'i', 'me',
  'my', 'do', 'does', 'did', 'will', 'would', 'should', 'could', 'can', 'may', 'might', 'must',
  'have', 'has', 'had', 'so', 'not', 'no', 'yes', 'yeah', 'yep', 'oh', 'ok', 'okay', 'um', 'uh',
  'just', 'also', 'very', 'more', 'some', 'any', 'all', 'there', 'here', 'what', 'when', 'where',
  'which', 'who', 'how', 'why', 'going', 'gonna', 'need', 'needs', 'make', 'made', 'get', 'got',
]);

export function printHelp(out = (line) => process.stdout.write(`${line}\n`)) {
  out(`eval-public-bench - Public benchmark adapter & evaluation harness for meet-transcript

Usage:
  node scripts/eval-public-bench.mjs [command] [options]
  npm run bench:public -- [command] [options]

Commands:
  all                        Fetch/convert, run meeting-minutes + meeting-summarize, and score (default)
  fetch                      Download/cache datasets and convert meetings to transcript.json + groundTruth.json
  run                        Fetch/convert and execute pipeline (honors --dry-run)
  score                      Score existing outputs under --out-dir and write scorecard.{json,md}

Options:
  --dataset <name>           Dataset: ami | extractive | all (default: all)
  --hf-config <name>         HuggingFace config for extractive: synthetic | ami (default: synthetic)
  --split <name>             Dataset split: test | validation | train (default: test)
  --limit <n>                Max meetings per dataset, 0 for all (default: 5)
  --mode <mode>              Transcript source: asr | clean (default: asr)
  --cache-dir <dir>          Dataset download cache dir (default: ~/.cache/meet-transcript-eval)
  --out-dir <dir>            Output run directory (default: <cache-dir>/runs/latest)
  --config <file>            Base meeting-enrich config.json (copied into isolated temp config)
  --model <provider:model>   Override model spec for both minutes & summarize
  --minutes-model <spec>     Override Stage 1 meeting-minutes model spec
  --summarize-model <spec>   Override Stage 2 meeting-summarize model spec
  --preset <name>            Summarize preset: auto | standup | 1on1 | review | interview (default: auto)
  --citation-style <style>   Citation style: standalone | obsidian | auto (default: standalone)
  --concurrency <n>          Parallel meetings during run (default: 1)
  --dry-run                  Prepare fixtures & isolated config without running LLM inference
  --json                     Print machine-readable JSON summary to stdout
  -h, --help                 Show this help text

Examples:
  node scripts/eval-public-bench.mjs fetch --dataset all --split test --limit 5 --mode asr
  node scripts/eval-public-bench.mjs --dataset extractive --limit 5 --mode asr --dry-run --json
  node scripts/eval-public-bench.mjs --dataset ami --limit 5 --config ~/.config/meeting-enrich/config.json --model custom:my-model
  node scripts/eval-public-bench.mjs score --out-dir ~/.cache/meet-transcript-eval/runs/latest --json`);
}

function requireNextArg(argv, index, flag) {
  if (index + 1 >= argv.length) {
    throw new Error(`Option ${flag} requires a value`);
  }
  return argv[index + 1];
}

export function expandHomePath(inputPath, homeDir = os.homedir()) {
  if (typeof inputPath !== 'string') return '';
  const trimmed = inputPath.trim();
  if (!trimmed) return '';
  const home = path.resolve(homeDir || os.homedir());
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.resolve(home, trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

export function parseCliArgs(argv, { homeDir = os.homedir() } = {}) {
  const defaultCacheDir = path.join(path.resolve(homeDir), '.cache', 'meet-transcript-eval');
  const opts = {
    command: 'all',
    dataset: 'all',
    hfConfig: 'synthetic',
    split: 'test',
    limit: 5,
    mode: 'asr',
    cacheDir: defaultCacheDir,
    outDir: '',
    configPath: '',
    model: '',
    minutesModel: '',
    summarizeModel: '',
    preset: 'auto',
    citationStyle: 'standalone',
    concurrency: 1,
    dryRun: false,
    json: false,
    help: false,
  };

  let idx = 0;
  if (argv.length > 0 && !argv[0].startsWith('-')) {
    const cmd = argv[0].trim().toLowerCase();
    if (!VALID_COMMANDS.has(cmd)) {
      throw new Error(`Unknown command "${argv[0]}". Expected: all | fetch | run | score.`);
    }
    opts.command = cmd;
    idx = 1;
  }

  for (let i = idx; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--dataset') {
      const val = requireNextArg(argv, i, arg).trim().toLowerCase();
      i += 1;
      if (!VALID_DATASETS.has(val)) {
        throw new Error(`Invalid --dataset "${val}": expected ami, extractive, or all`);
      }
      opts.dataset = val;
    } else if (arg === '--hf-config') {
      const val = requireNextArg(argv, i, arg).trim().toLowerCase();
      i += 1;
      if (!VALID_HF_CONFIGS.has(val)) {
        throw new Error(`Invalid --hf-config "${val}": expected synthetic or ami`);
      }
      opts.hfConfig = val;
    } else if (arg === '--split') {
      const val = requireNextArg(argv, i, arg).trim().toLowerCase();
      i += 1;
      if (!VALID_SPLITS.has(val)) {
        throw new Error(`Invalid --split "${val}": expected test, validation, or train`);
      }
      opts.split = val;
    } else if (arg === '--limit') {
      const raw = requireNextArg(argv, i, arg).trim();
      i += 1;
      const val = Number.parseInt(raw, 10);
      if (!Number.isInteger(val) || val < 0) {
        throw new Error(`Invalid --limit "${raw}": expected a non-negative integer`);
      }
      opts.limit = val;
    } else if (arg === '--mode') {
      const val = requireNextArg(argv, i, arg).trim().toLowerCase();
      i += 1;
      if (!VALID_MODES.has(val)) {
        throw new Error(`Invalid --mode "${val}": expected asr or clean`);
      }
      opts.mode = val;
    } else if (arg === '--cache-dir') {
      opts.cacheDir = expandHomePath(requireNextArg(argv, i, arg), homeDir);
      i += 1;
    } else if (arg === '--out-dir') {
      opts.outDir = expandHomePath(requireNextArg(argv, i, arg), homeDir);
      i += 1;
    } else if (arg === '--config') {
      opts.configPath = expandHomePath(requireNextArg(argv, i, arg), homeDir);
      i += 1;
    } else if (arg === '--model') {
      opts.model = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--minutes-model') {
      opts.minutesModel = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--summarize-model') {
      opts.summarizeModel = requireNextArg(argv, i, arg).trim();
      i += 1;
    } else if (arg === '--preset') {
      opts.preset = requireNextArg(argv, i, arg).trim().toLowerCase();
      i += 1;
    } else if (arg === '--citation-style') {
      const val = requireNextArg(argv, i, arg).trim().toLowerCase();
      i += 1;
      if (!VALID_CITATION_STYLES.has(val)) {
        throw new Error(`Invalid --citation-style "${val}": expected standalone, obsidian, or auto`);
      }
      opts.citationStyle = val;
    } else if (arg === '--concurrency') {
      const raw = requireNextArg(argv, i, arg).trim();
      i += 1;
      const val = Number.parseInt(raw, 10);
      if (!Number.isInteger(val) || val < 1 || val > 16) {
        throw new Error(`Invalid --concurrency "${raw}": expected integer 1..16`);
      }
      opts.concurrency = val;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  if (!opts.outDir) {
    opts.outDir = path.join(opts.cacheDir, 'runs', 'latest');
  }

  return opts;
}

export function formatUtteranceId(index) {
  return `u${String(index + 1).padStart(3, '0')}`;
}

export function formatLocalHms(ms) {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${min}:${ss}`;
}

async function writeFileAtomic(targetPath, content) {
  const absPath = path.resolve(targetPath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
    await fsp.rename(tmpPath, absPath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  return absPath;
}

export function decodeXmlEntities(str) {
  if (typeof str !== 'string' || !str) return '';
  return str
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function parseXmlAttrs(attrStr) {
  const attrs = {};
  if (typeof attrStr !== 'string' || !attrStr) return attrs;
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(attrStr)) !== null) {
    attrs[m[1]] = decodeXmlEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

export function parseNiteHref(href) {
  if (typeof href !== 'string' || !href.trim()) return null;
  const hashIdx = href.indexOf('#');
  const file = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const frag = (hashIdx >= 0 ? href.slice(hashIdx + 1) : '').trim();
  if (!frag) return null;
  const idMatches = [...frag.matchAll(/id\(([^)]+)\)/g)].map((m) => m[1]);
  if (idMatches.length > 0) {
    return {
      file,
      startId: idMatches[0],
      endId: idMatches[1] || idMatches[0],
    };
  }
  const bareParts = frag.split('..').map((s) => s.trim()).filter(Boolean);
  if (bareParts.length === 0) return null;
  return {
    file,
    startId: bareParts[0],
    endId: bareParts[1] || bareParts[0],
  };
}

export function parseAmiWordsXml(xml) {
  const order = [];
  const byId = new Map();
  if (typeof xml !== 'string' || !xml) {
    return { order, byId };
  }

  const tagRe = /<(w|sil|vocalsound|disfmarker|gap|pause)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
  let m;
  while ((m = tagRe.exec(xml)) !== null) {
    const tag = m[1];
    const attrs = parseXmlAttrs(m[2]);
    const id = attrs['nite:id'] || attrs.id || '';
    if (!id) continue;
    const startSec = attrs.starttime !== undefined ? Number.parseFloat(attrs.starttime) : NaN;
    const endSec = attrs.endtime !== undefined ? Number.parseFloat(attrs.endtime) : NaN;
    const text = tag === 'w' ? decodeXmlEntities(m[3] || '').trim() : '';
    const entry = {
      id,
      index: order.length,
      tag,
      startSec: Number.isFinite(startSec) ? startSec : null,
      endSec: Number.isFinite(endSec) ? endSec : null,
      punc: attrs.punc === 'true',
      text,
    };
    order.push(id);
    byId.set(id, entry);
  }
  return { order, byId };
}

function joinAmiWordTokens(wordEntries) {
  let out = '';
  for (const w of wordEntries) {
    if (!w.text) continue;
    const isPunct = w.punc || /^[.,!?;:%)\]]+$/.test(w.text);
    const isLeadingAttach = /^['’](?:s|t|re|ve|ll|d|m)$/i.test(w.text) || /^n['’]t$/i.test(w.text);
    if (!out) {
      out = w.text;
    } else if (isPunct || isLeadingAttach || out.endsWith('(') || out.endsWith('[')) {
      out += w.text;
    } else {
      out += ` ${w.text}`;
    }
  }
  return out.trim();
}

export function sliceNiteRange(wordsParsed, startId, endId) {
  if (!wordsParsed || !wordsParsed.byId) return null;
  const startNode = wordsParsed.byId.get(startId);
  const endNode = wordsParsed.byId.get(endId || startId);
  if (!startNode || !endNode) return null;

  const lo = Math.min(startNode.index, endNode.index);
  const hi = Math.max(startNode.index, endNode.index);

  const wordTokens = [];
  let minStart = Infinity;
  let maxEnd = -Infinity;

  for (let i = lo; i <= hi; i += 1) {
    const entry = wordsParsed.byId.get(wordsParsed.order[i]);
    if (!entry) continue;
    if (entry.tag === 'w' && entry.text) {
      wordTokens.push(entry);
      if (entry.startSec !== null && entry.startSec < minStart) minStart = entry.startSec;
      if (entry.endSec !== null && entry.endSec > maxEnd) maxEnd = entry.endSec;
    }
  }

  if (wordTokens.length === 0) return null;

  if (!Number.isFinite(minStart) || !Number.isFinite(maxEnd)) {
    for (let i = lo; i <= hi; i += 1) {
      const entry = wordsParsed.byId.get(wordsParsed.order[i]);
      if (!entry) continue;
      if (entry.startSec !== null && entry.startSec < minStart) minStart = entry.startSec;
      if (entry.endSec !== null && entry.endSec > maxEnd) maxEnd = entry.endSec;
    }
  }

  const text = joinAmiWordTokens(wordTokens);
  if (!text) return null;

  return {
    text,
    startSec: Number.isFinite(minStart) ? minStart : 0,
    endSec: Number.isFinite(maxEnd) ? maxEnd : (Number.isFinite(minStart) ? minStart : 0),
  };
}

function parseNiteContainerChildren(xml, tagName, wordsParsed, speaker) {
  const items = [];
  if (typeof xml !== 'string' || !xml) return items;
  const blockRe = new RegExp(`<${tagName}\\b([^>]*)>([\\s\\S]*?)<\\/${tagName}>`, 'g');
  let m;
  while ((m = blockRe.exec(xml)) !== null) {
    const attrs = parseXmlAttrs(m[1]);
    const id = attrs['nite:id'] || attrs.id || '';
    const body = m[2];
    const children = [];
    for (const cm of body.matchAll(/<nite:child\b([^>]*)\/?>/g)) {
      const cAttrs = parseXmlAttrs(cm[1]);
      const parsedHref = parseNiteHref(cAttrs.href || '');
      if (parsedHref) children.push(parsedHref);
    }

    const texts = [];
    let minStart = Infinity;
    let maxEnd = -Infinity;
    for (const child of children) {
      const sliced = sliceNiteRange(wordsParsed, child.startId, child.endId);
      if (!sliced) continue;
      texts.push(sliced.text);
      if (sliced.startSec < minStart) minStart = sliced.startSec;
      if (sliced.endSec > maxEnd) maxEnd = sliced.endSec;
    }

    const fallbackStart =
      attrs.transcriber_start !== undefined ? Number.parseFloat(attrs.transcriber_start) : NaN;
    const fallbackEnd =
      attrs.transcriber_end !== undefined ? Number.parseFloat(attrs.transcriber_end) : NaN;

    const text = texts.join(' ').trim();
    if (!text) continue;

    items.push({
      id,
      speaker,
      startSec: Number.isFinite(minStart) ? minStart : (Number.isFinite(fallbackStart) ? fallbackStart : 0),
      endSec: Number.isFinite(maxEnd) ? maxEnd : (Number.isFinite(fallbackEnd) ? fallbackEnd : 0),
      text,
    });
  }
  return items;
}

export function parseAmiSegmentsXml(xml, wordsParsed, speaker) {
  return parseNiteContainerChildren(xml, 'segment', wordsParsed, speaker);
}

export function parseAmiDialogActsXml(xml, wordsParsed, speaker) {
  const byId = new Map();
  const list = parseNiteContainerChildren(xml, 'dact', wordsParsed, speaker);
  for (const item of list) {
    if (item.id) byId.set(item.id, item);
  }
  return byId;
}

function extractSentencesFromSection(xml, tagName) {
  const out = [];
  const secRe = new RegExp(`<${tagName}\\b[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'g');
  for (const secMatch of xml.matchAll(secRe)) {
    const body = secMatch[1];
    for (const sMatch of body.matchAll(/<sentence\b([^>]*)>([\s\S]*?)<\/sentence>/g)) {
      const attrs = parseXmlAttrs(sMatch[1]);
      const id = attrs['nite:id'] || attrs.id || '';
      const text = decodeXmlEntities(sMatch[2]).replace(/\s+/g, ' ').trim();
      if (!text) continue;
      out.push({ id, text });
    }
  }
  return out;
}

export function parseAmiAbssummXml(xml) {
  if (typeof xml !== 'string' || !xml) {
    return { abstract: [], decisions: [], actions: [], problems: [] };
  }
  const abstract = extractSentencesFromSection(xml, 'abstract');
  const decisions = extractSentencesFromSection(xml, 'decisions').filter(
    (s) => !EMPTY_ABSSUMM_RE.test(s.text),
  );
  const actions = extractSentencesFromSection(xml, 'actions').filter(
    (s) => !EMPTY_ABSSUMM_RE.test(s.text),
  );
  const problems = extractSentencesFromSection(xml, 'problems').filter(
    (s) => !EMPTY_ABSSUMM_RE.test(s.text),
  );
  return { abstract, decisions, actions, problems };
}

export function parseAmiExtsummAndSummlink(extsummXml, summlinkXml) {
  const extractiveDactIds = new Set();
  const dactToAbstractiveIds = new Map();

  if (typeof extsummXml === 'string' && extsummXml) {
    for (const cm of extsummXml.matchAll(/<nite:child\b([^>]*)\/?>/g)) {
      const attrs = parseXmlAttrs(cm[1]);
      const parsed = parseNiteHref(attrs.href || '');
      if (!parsed) continue;
      const startM = /^(.*\.dialog-act\.[^.]+\.)(\d+)$/.exec(parsed.startId);
      const endM = /^(.*\.dialog-act\.[^.]+\.)(\d+)$/.exec(parsed.endId);
      if (startM && endM && startM[1] === endM[1]) {
        const lo = Number.parseInt(startM[2], 10);
        const hi = Number.parseInt(endM[2], 10);
        for (let n = Math.min(lo, hi); n <= Math.max(lo, hi); n += 1) {
          extractiveDactIds.add(`${startM[1]}${n}`);
        }
      } else {
        extractiveDactIds.add(parsed.startId);
        if (parsed.endId) extractiveDactIds.add(parsed.endId);
      }
    }
  }

  if (typeof summlinkXml === 'string' && summlinkXml) {
    for (const sl of summlinkXml.matchAll(/<summlink\b[^>]*>([\s\S]*?)<\/summlink>/g)) {
      const body = sl[1];
      let extId = '';
      let absId = '';
      for (const ptr of body.matchAll(/<nite:pointer\b([^>]*)\/?>/g)) {
        const attrs = parseXmlAttrs(ptr[1]);
        const parsed = parseNiteHref(attrs.href || '');
        if (!parsed) continue;
        if (attrs.role === 'extractive') extId = parsed.startId;
        if (attrs.role === 'abstractive') absId = parsed.startId;
      }
      if (extId) {
        extractiveDactIds.add(extId);
        if (absId) {
          if (!dactToAbstractiveIds.has(extId)) {
            dactToAbstractiveIds.set(extId, new Set());
          }
          dactToAbstractiveIds.get(extId).add(absId);
        }
      }
    }
  }

  return { extractiveDactIds, dactToAbstractiveIds };
}

function parseAmiDateStartMs(dateOnly, startTimeStr) {
  const dm = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(dateOnly || '').trim());
  const tm = /^(\d{1,2})h(\d{2})$/.exec(String(startTimeStr || '').trim());
  if (!dm) return Date.UTC(2005, 0, 1, 10, 0, 0);
  const day = Number.parseInt(dm[1], 10);
  const month = Number.parseInt(dm[2], 10) - 1;
  const year = Number.parseInt(dm[3], 10);
  const hour = tm ? Number.parseInt(tm[1], 10) : 10;
  const min = tm ? Number.parseInt(tm[2], 10) : 0;
  return Date.UTC(year, month, day, hour, min, 0);
}

export function parseAmiMeetingsXml(xml) {
  const byObservation = new Map();
  if (typeof xml !== 'string' || !xml) return byObservation;
  for (const m of xml.matchAll(/<meeting\b([^>]*)>([\s\S]*?)<\/meeting>/g)) {
    const attrs = parseXmlAttrs(m[1]);
    const obs = attrs.observation || '';
    if (!obs) continue;
    const speakerRoles = {};
    for (const sp of m[2].matchAll(/<speaker\b([^>]*)\/?>/g)) {
      const sAttrs = parseXmlAttrs(sp[1]);
      if (sAttrs.nxt_agent && sAttrs.role) {
        speakerRoles[sAttrs.nxt_agent] = sAttrs.role;
      }
    }
    byObservation.set(obs, {
      observation: obs,
      type: attrs.type || 'scenario',
      seenType: attrs.seen_type || 'none',
      startTimeMs: parseAmiDateStartMs(attrs.dateOnly, attrs.startTime),
      durationSec: attrs.duration ? Number.parseFloat(attrs.duration) : null,
      speakerRoles,
    });
  }
  return byObservation;
}

function findBestAlignedUtterance(targetStartSec, targetEndSec, speaker, rawUtterances) {
  if (rawUtterances.length === 0) return null;
  let bestIdx = -1;
  let bestScore = -Infinity;

  const targetMid = (targetStartSec + targetEndSec) / 2;

  for (let i = 0; i < rawUtterances.length; i += 1) {
    const u = rawUtterances[i];
    const overlap = Math.min(targetEndSec, u.endSec) - Math.max(targetStartSec, u.startSec);
    const sameSpeakerBonus = speaker && u.speaker === speaker ? 0.5 : 0;
    if (overlap > 0) {
      const score = overlap + sameSpeakerBonus;
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
  }

  if (bestIdx >= 0) return bestIdx;

  // Fallback: nearest utterance within 3.0s
  let nearestIdx = -1;
  let nearestDist = Infinity;
  for (let i = 0; i < rawUtterances.length; i += 1) {
    const u = rawUtterances[i];
    const uMid = (u.startSec + u.endSec) / 2;
    const dist = Math.abs(uMid - targetMid) - (speaker && u.speaker === speaker ? 0.25 : 0);
    if (dist < nearestDist && Math.abs(uMid - targetMid) <= 3.0) {
      nearestDist = dist;
      nearestIdx = i;
    }
  }
  return nearestIdx >= 0 ? nearestIdx : null;
}

function sortUid(a, b) {
  return Number.parseInt(a.slice(1), 10) - Number.parseInt(b.slice(1), 10);
}

/**
 * Convert one AMI meeting from XML files into canonical meet-transcript JSON + groundTruth JSON.
 * speakerStreams: Array<{ speaker, segmentsXml, wordsXml, manualDialogActXml?, manualWordsXml? }>
 */
export function convertAmiMeetingToCanonical({
  meetingId,
  mode = 'asr',
  meetingMeta = null,
  speakerStreams = [],
  abssummXml = '',
  extsummXml = '',
  summlinkXml = '',
}) {
  const baseStartMs = meetingMeta?.startTimeMs || Date.UTC(2005, 0, 1, 10, 0, 0);
  const rawSegments = [];
  const dactMap = new Map();

  for (const stream of speakerStreams) {
    const speaker = stream.speaker;
    if (stream.segmentsXml && stream.wordsXml) {
      const wordsParsed = parseAmiWordsXml(stream.wordsXml);
      const segs = parseAmiSegmentsXml(stream.segmentsXml, wordsParsed, speaker);
      rawSegments.push(...segs);
    }
    if (stream.manualDialogActXml && stream.manualWordsXml) {
      const manualWordsParsed = parseAmiWordsXml(stream.manualWordsXml);
      const dacts = parseAmiDialogActsXml(stream.manualDialogActXml, manualWordsParsed, speaker);
      for (const [k, v] of dacts) {
        dactMap.set(k, v);
      }
    }
  }

  rawSegments.sort((a, b) => {
    if (a.startSec !== b.startSec) return a.startSec - b.startSec;
    if (a.endSec !== b.endSec) return a.endSec - b.endSec;
    return String(a.speaker).localeCompare(String(b.speaker));
  });

  const utterances = rawSegments.map((seg) => {
    const startMs = baseStartMs + Math.round(seg.startSec * 1000);
    const endMs = baseStartMs + Math.round(seg.endSec * 1000);
    return {
      speaker: seg.speaker,
      timestamp: formatLocalHms(startMs),
      text: seg.text,
      startMs,
      endMs,
    };
  });

  const lastUpdated =
    utterances.length > 0 ? utterances[utterances.length - 1].endMs : baseStartMs;

  const transcript = {
    sessionId: `ami_${meetingId}_${mode}`,
    meetingCode: meetingId,
    title: `AMI ${meetingId} (${mode.toUpperCase()})`,
    startTime: baseStartMs,
    lastUpdated,
    utterances,
  };

  const abssumm = parseAmiAbssummXml(abssummXml);
  const { extractiveDactIds, dactToAbstractiveIds } = parseAmiExtsummAndSummlink(
    extsummXml,
    summlinkXml,
  );

  const absCategoryById = new Map();
  for (const s of abssumm.decisions) if (s.id) absCategoryById.set(s.id, 'decision');
  for (const s of abssumm.actions) if (s.id) absCategoryById.set(s.id, 'action');
  for (const s of abssumm.problems) if (s.id) absCategoryById.set(s.id, 'problem');
  for (const s of abssumm.abstract) if (s.id) absCategoryById.set(s.id, 'abstract');

  const importantUtterances = [];
  const importantUtteranceIdSet = new Set();
  const decisionUtteranceIdSet = new Set();
  const actionUtteranceIdSet = new Set();

  for (const dactId of extractiveDactIds) {
    const dact = dactMap.get(dactId);
    if (!dact) continue;
    const alignedIdx = findBestAlignedUtterance(
      dact.startSec,
      dact.endSec,
      dact.speaker,
      rawSegments,
    );
    if (alignedIdx === null) continue;
    const utteranceId = formatUtteranceId(alignedIdx);
    const absRefs = [...(dactToAbstractiveIds.get(dactId) || [])];
    const categories = [...new Set(absRefs.map((id) => absCategoryById.get(id)).filter(Boolean))];
    importantUtteranceIdSet.add(utteranceId);
    if (categories.includes('decision')) decisionUtteranceIdSet.add(utteranceId);
    if (categories.includes('action')) actionUtteranceIdSet.add(utteranceId);
    importantUtterances.push({
      utteranceId,
      index: alignedIdx,
      speaker: dact.speaker,
      startSec: dact.startSec,
      endSec: dact.endSec,
      dactId,
      manualText: dact.text,
      abstractiveRefs: absRefs,
      categories,
    });
  }

  const groundTruth = {
    dataset: 'ami',
    meetingId,
    mode,
    speakerRoles: meetingMeta?.speakerRoles || {},
    abstract: abssumm.abstract,
    decisions: abssumm.decisions.map((d) => ({
      id: d.id,
      text: d.text,
    })),
    actionItems: abssumm.actions.map((a) => ({
      id: a.id,
      text: a.text,
      owner: null,
      deadline: null,
    })),
    problems: abssumm.problems,
    hardNegatives: [],
    importantUtteranceIds: [...importantUtteranceIdSet].toSorted(sortUid),
    decisionUtteranceIds: [...decisionUtteranceIdSet].toSorted(sortUid),
    actionUtteranceIds: [...actionUtteranceIdSet].toSorted(sortUid),
    importantUtterances,
  };

  return { transcript, groundTruth };
}

function extractSpanSlices(sentenceText, spans, role) {
  if (typeof sentenceText !== 'string' || !Array.isArray(spans)) return [];
  const out = [];
  for (const sp of spans) {
    if (!sp || sp.role !== role) continue;
    const start = Number(sp.start);
    const end = Number(sp.end);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start) continue;
    const slice = sentenceText.slice(start, end).trim();
    if (slice) out.push(slice);
  }
  return out;
}

/**
 * Convert one Jvachier/meeting-notes-extractive-v1 meeting into canonical transcript + groundTruth.
 */
export function convertExtractiveMeetingToCanonical({
  noteId,
  hfConfig = 'synthetic',
  split = 'test',
  mode = 'asr',
  rows = [],
  notesRow = null,
}) {
  const sorted = [...rows].toSorted((a, b) => (a.sentence_id ?? 0) - (b.sentence_id ?? 0));
  const baseStartMs = Date.UTC(2026, 0, 15, 10, 0, 0);
  let cursorMs = baseStartMs;

  const utterances = [];
  const siblingPositivesBySegment = new Map();

  for (let i = 0; i < sorted.length; i += 1) {
    const row = sorted[i];
    const utteranceId = formatUtteranceId(i);
    if (row.importance === 1 && row.segment_id) {
      if (!siblingPositivesBySegment.has(row.segment_id)) {
        siblingPositivesBySegment.set(row.segment_id, []);
      }
      siblingPositivesBySegment.get(row.segment_id).push({
        utteranceId,
        text: row.sentence_text || '',
        asrText: row.sentence_text_asr || '',
      });
    }
  }

  const decisions = [];
  const actionItems = [];
  const hardNegatives = [];
  const importantUtteranceIds = [];

  for (let i = 0; i < sorted.length; i += 1) {
    const row = sorted[i];
    const utteranceId = formatUtteranceId(i);
    const text =
      mode === 'asr'
        ? (row.sentence_text_asr || row.sentence_text || '').trim()
        : (row.sentence_text || row.sentence_text_asr || '').trim();
    const tokenCount = Number.isFinite(row.token_count)
      ? row.token_count
      : text.split(/\s+/).filter(Boolean).length;
    const durMs = Math.max(2000, tokenCount * 400 + 1500);
    const startMs = cursorMs;
    const endMs = cursorMs + durMs;
    cursorMs = endMs + 500;

    utterances.push({
      speaker: row.speaker || 'Speaker',
      timestamp: formatLocalHms(startMs),
      text: text || '...',
      startMs,
      endMs,
    });

    const isPositive = row.importance === 1;
    const isHardNeg = Boolean(row.hard_negative) && row.importance === 0;

    if (isPositive) {
      importantUtteranceIds.push(utteranceId);
      if (row.zone === 'decision') {
        decisions.push({
          utteranceId,
          index: i,
          speaker: row.speaker || null,
          text: row.sentence_text || text,
          asrText: row.sentence_text_asr || text,
          segmentId: row.segment_id || null,
          familyId: row.family_id || null,
        });
      } else if (row.zone === 'action_item') {
        const owners = extractSpanSlices(row.sentence_text, row.spans, 'owner');
        const deadlines = extractSpanSlices(row.sentence_text, row.spans, 'deadline');
        actionItems.push({
          utteranceId,
          index: i,
          speaker: row.speaker || null,
          text: row.sentence_text || text,
          asrText: row.sentence_text_asr || text,
          owner: owners[0] || null,
          owners,
          deadline: deadlines[0] || null,
          deadlines,
          segmentId: row.segment_id || null,
          familyId: row.family_id || null,
        });
      }
    } else if (isHardNeg) {
      const siblings = row.segment_id
        ? siblingPositivesBySegment.get(row.segment_id) || []
        : [];
      hardNegatives.push({
        utteranceId,
        index: i,
        speaker: row.speaker || null,
        zone: row.zone || 'discussion',
        segmentId: row.segment_id || null,
        familyId: row.family_id || null,
        text: row.sentence_text || text,
        asrText: row.sentence_text_asr || text,
        siblingPositiveIds: siblings.map((s) => s.utteranceId),
        siblingPositiveTexts: siblings.map((s) => s.text),
      });
    }
  }

  const meetingType = sorted[0]?.meeting_type || notesRow?.meeting_type || 'meeting';
  const lastUpdated =
    utterances.length > 0 ? utterances[utterances.length - 1].endMs : baseStartMs;

  const transcript = {
    sessionId: `extractive_${hfConfig}_${noteId}_${mode}`,
    meetingCode: noteId,
    title: `${noteId} (${meetingType}, ${mode.toUpperCase()})`,
    startTime: baseStartMs,
    lastUpdated,
    utterances,
  };

  const groundTruth = {
    dataset: 'extractive',
    hfConfig,
    split,
    meetingId: noteId,
    meetingType,
    domain: sorted[0]?.domain || null,
    source: sorted[0]?.source || notesRow?.source || null,
    mode,
    decisions,
    actionItems,
    hardNegatives,
    importantUtteranceIds,
    notesMeta: notesRow
      ? {
          summaryAbstract: notesRow.summary_abstract || null,
          summaryDecisions: notesRow.summary_decisions || null,
          summaryActions: notesRow.summary_actions || null,
          summaryProblems: notesRow.summary_problems || null,
        }
      : null,
  };

  return { transcript, groundTruth };
}

export function selectStratifiedExtractiveMeetings(noteIds, limit) {
  if (!limit || limit <= 0 || noteIds.length <= limit) return [...noteIds];
  const buckets = new Map();
  for (const id of noteIds) {
    const prefix = String(id).split('-')[0] || 'other';
    if (!buckets.has(prefix)) buckets.set(prefix, []);
    buckets.get(prefix).push(id);
  }
  const order = ['hn', 'syn', 'add'];
  const extraPrefixes = [...buckets.keys()].filter((k) => !order.includes(k)).toSorted();
  const keys = [...order.filter((k) => buckets.has(k)), ...extraPrefixes];

  const selected = [];
  let cursor = 0;
  while (selected.length < limit) {
    let added = false;
    for (const k of keys) {
      const list = buckets.get(k);
      if (cursor < list.length) {
        selected.push(list[cursor]);
        added = true;
        if (selected.length >= limit) break;
      }
    }
    if (!added) break;
    cursor += 1;
  }
  return selected;
}

async function fetchWithRetry(url, fetchFn = fetch, { retries = 6, timeoutMs = 120000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let retryAfterMs = 0;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetchFn(url, { signal: controller.signal });
        if (res.status === 429 || res.status >= 500) {
          const ra = res.headers?.get?.('retry-after');
          const raSec = ra ? Number.parseFloat(ra) : NaN;
          if (Number.isFinite(raSec) && raSec > 0) {
            retryAfterMs = Math.min(30000, Math.ceil(raSec * 1000));
          }
          throw new Error(`HTTP ${res.status} from ${url}`);
        }
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          const err = new Error(`HTTP ${res.status} from ${url}: ${body.slice(0, 200)}`);
          err.noRetry = true;
          throw err;
        }
        return res;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastErr = err;
      if (err?.noRetry || attempt === retries) break;
      const delayMs = retryAfterMs || Math.min(20000, 1000 * (2 ** attempt));
      await new Promise((r) => setTimeout(r, delayMs));
    }
  }
  throw lastErr;
}

async function downloadFileCached(url, destPath, fetchFn = fetch) {
  try {
    const stat = await fsp.stat(destPath);
    if (stat.isFile() && stat.size > 0) {
      return destPath;
    }
  } catch {
    // Not cached yet
  }
  await fsp.mkdir(path.dirname(destPath), { recursive: true });
  const res = await fetchWithRetry(url, fetchFn, { timeoutMs: 300000 });
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpPath = `${destPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fsp.writeFile(tmpPath, buf);
    await fsp.rename(tmpPath, destPath);
  } catch (err) {
    await fsp.unlink(tmpPath).catch(() => {});
    throw err;
  }
  return destPath;
}

async function unzipList(zipPath) {
  const { stdout } = await execFileAsync('unzip', ['-Z1', zipPath], { maxBuffer: 32 * 1024 * 1024 });
  return stdout.split('\n').map((s) => s.trim()).filter(Boolean);
}

async function unzipTextEntry(zipPath, entryPath) {
  const { stdout } = await execFileAsync('unzip', ['-p', zipPath, entryPath], {
    maxBuffer: 32 * 1024 * 1024,
  });
  return stdout;
}

async function fetchAmiCorpusMeetings({ cacheDir, split, limit, mode, fetchFn = fetch }) {
  const amiDir = path.join(cacheDir, 'ami');
  const manualZipPath = path.join(amiDir, 'ami_public_manual_1.6.2.zip');
  const autoZipPath = path.join(amiDir, 'ami_public_auto_1.5.1.zip');

  await downloadFileCached(AMI_MANUAL_ZIP_URL, manualZipPath, fetchFn);
  if (mode === 'asr') {
    await downloadFileCached(AMI_AUTO_ZIP_URL, autoZipPath, fetchFn);
  }

  const manualEntries = new Set(await unzipList(manualZipPath));
  const autoEntries = mode === 'asr' ? new Set(await unzipList(autoZipPath)) : new Set();

  const meetingsXml = await unzipTextEntry(manualZipPath, 'corpusResources/meetings.xml');
  const meetingsById = parseAmiMeetingsXml(meetingsXml);

  let candidateIds;
  if (split === 'test') {
    candidateIds = CANONICAL_AMI_TEST_IDS.filter((id) => manualEntries.has(`abstractive/${id}.abssumm.xml`));
  } else if (split === 'validation') {
    candidateIds = [...meetingsById.values()]
      .filter((m) => m.seenType === 'development' && manualEntries.has(`abstractive/${m.observation}.abssumm.xml`))
      .map((m) => m.observation);
  } else {
    candidateIds = [...meetingsById.values()]
      .filter((m) => m.seenType === 'training' && manualEntries.has(`abstractive/${m.observation}.abssumm.xml`))
      .map((m) => m.observation);
  }

  const selectedIds = limit > 0 ? candidateIds.slice(0, limit) : candidateIds;
  const speakers = ['A', 'B', 'C', 'D', 'E'];
  const converted = [];

  for (const meetingId of selectedIds) {
    const abssummXml = await unzipTextEntry(manualZipPath, `abstractive/${meetingId}.abssumm.xml`);
    const extsummEntry = `extractive/${meetingId}.extsumm.xml`;
    const summlinkEntry = `extractive/${meetingId}.summlink.xml`;
    const extsummXml = manualEntries.has(extsummEntry)
      ? await unzipTextEntry(manualZipPath, extsummEntry)
      : '';
    const summlinkXml = manualEntries.has(summlinkEntry)
      ? await unzipTextEntry(manualZipPath, summlinkEntry)
      : '';

    const speakerStreams = [];
    for (const spk of speakers) {
      const segEntry =
        mode === 'asr'
          ? `ASR/ASR_AS_CTM_v1.0_feb07/${meetingId}.${spk}.segments.xml`
          : `segments/${meetingId}.${spk}.segments.xml`;
      const wordsEntry =
        mode === 'asr'
          ? `ASR/ASR_AS_CTM_v1.0_feb07/${meetingId}.${spk}.words.xml`
          : `words/${meetingId}.${spk}.words.xml`;
      const activeZip = mode === 'asr' ? autoZipPath : manualZipPath;
      const activeSet = mode === 'asr' ? autoEntries : manualEntries;

      const daEntry = `dialogueActs/${meetingId}.${spk}.dialog-act.xml`;
      const manWordsEntry = `words/${meetingId}.${spk}.words.xml`;

      const hasAudioSegs = activeSet.has(segEntry) && activeSet.has(wordsEntry);
      const hasManDa = manualEntries.has(daEntry) && manualEntries.has(manWordsEntry);
      if (!hasAudioSegs && !hasManDa) continue;

      const [segmentsXml, wordsXml, manualDialogActXml, manualWordsXml] = await Promise.all([
        hasAudioSegs ? unzipTextEntry(activeZip, segEntry) : Promise.resolve(''),
        hasAudioSegs ? unzipTextEntry(activeZip, wordsEntry) : Promise.resolve(''),
        hasManDa ? unzipTextEntry(manualZipPath, daEntry) : Promise.resolve(''),
        hasManDa ? unzipTextEntry(manualZipPath, manWordsEntry) : Promise.resolve(''),
      ]);

      speakerStreams.push({
        speaker: spk,
        segmentsXml,
        wordsXml,
        manualDialogActXml,
        manualWordsXml,
      });
    }

    const { transcript, groundTruth } = convertAmiMeetingToCanonical({
      meetingId,
      mode,
      meetingMeta: meetingsById.get(meetingId) || null,
      speakerStreams,
      abssummXml,
      extsummXml,
      summlinkXml,
    });
    converted.push({ dataset: 'ami', meetingId, transcript, groundTruth });
  }

  return converted;
}

async function fetchHfRowsConfigSplit({ config, split, cacheFilePath, maxRows = Infinity, fetchFn = fetch }) {
  try {
    const raw = await fsp.readFile(cacheFilePath, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    if (lines.length > 0) {
      return lines.map((line) => JSON.parse(line));
    }
  } catch {
    // Not cached yet
  }

  const pageSize = 100;
  const firstUrl = `${HF_ROWS_BASE_URL}?dataset=${encodeURIComponent(HF_DATASET_ID)}&config=${encodeURIComponent(config)}&split=${encodeURIComponent(split)}&offset=0&length=${pageSize}`;
  const firstRes = await fetchWithRetry(firstUrl, fetchFn);
  const firstJson = await firstRes.json();
  const totalRows = Math.min(Number(firstJson.num_rows_total || 0), maxRows);
  const collected = new Map();
  for (const r of firstJson.rows || []) {
    collected.set(r.row_idx, r.row);
  }

  const offsets = [];
  for (let off = pageSize; off < totalRows; off += pageSize) {
    offsets.push(off);
  }

  const concurrency = 2;
  let cursor = 0;
  async function worker() {
    while (cursor < offsets.length) {
      const idx = cursor;
      cursor += 1;
      const off = offsets[idx];
      const url = `${HF_ROWS_BASE_URL}?dataset=${encodeURIComponent(HF_DATASET_ID)}&config=${encodeURIComponent(config)}&split=${encodeURIComponent(split)}&offset=${off}&length=${pageSize}`;
      const res = await fetchWithRetry(url, fetchFn);
      const data = await res.json();
      for (const r of data.rows || []) {
        collected.set(r.row_idx, r.row);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, offsets.length) }, () => worker()));

  const ordered = [...collected.entries()]
    .toSorted((a, b) => a[0] - b[0])
    .map(([, row]) => row);

  if (ordered.length >= Number(firstJson.num_rows_total || 0)) {
    const jsonl = `${ordered.map((r) => JSON.stringify(r)).join('\n')}\n`;
    await writeFileAtomic(cacheFilePath, jsonl);
  }

  return ordered;
}

async function fetchExtractiveMeetings({ cacheDir, hfConfig, split, limit, mode, fetchFn = fetch }) {
  const extDir = path.join(cacheDir, 'extractive');
  const notesCache = path.join(extDir, `${hfConfig}_notes-${split}.jsonl`);
  const rowsCache = path.join(extDir, `${hfConfig}-${split}.jsonl`);

  const notesRows = await fetchHfRowsConfigSplit({
    config: `${hfConfig}_notes`,
    split,
    cacheFilePath: notesCache,
    fetchFn,
  });
  const notesById = new Map();
  const orderedNoteIds = [];
  for (const nr of notesRows) {
    if (nr?.note_id && !notesById.has(nr.note_id)) {
      notesById.set(nr.note_id, nr);
      orderedNoteIds.push(nr.note_id);
    }
  }

  const sentenceRows = await fetchHfRowsConfigSplit({
    config: hfConfig,
    split,
    cacheFilePath: rowsCache,
    maxRows: split === 'train' && limit > 0 ? Math.max(5000, limit * 250) : Infinity,
    fetchFn,
  });

  const rowsByNote = new Map();
  for (const row of sentenceRows) {
    if (!row?.note_id) continue;
    if (!rowsByNote.has(row.note_id)) {
      rowsByNote.set(row.note_id, []);
    }
    rowsByNote.get(row.note_id).push(row);
  }

  const availableIds = orderedNoteIds.filter((id) => rowsByNote.has(id));
  for (const id of rowsByNote.keys()) {
    if (!availableIds.includes(id)) availableIds.push(id);
  }

  const selectedIds = selectStratifiedExtractiveMeetings(availableIds, limit);
  return selectedIds.map((noteId) => {
    const { transcript, groundTruth } = convertExtractiveMeetingToCanonical({
      noteId,
      hfConfig,
      split,
      mode,
      rows: rowsByNote.get(noteId) || [],
      notesRow: notesById.get(noteId) || null,
    });
    return { dataset: 'extractive', meetingId: noteId, transcript, groundTruth };
  });
}

// ============================================================================
// Scoring & Verification Helpers
// ============================================================================

export function normalizeFold(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

export function stripMarkdownAndCitations(text) {
  return String(text || '')
    .replace(/\[\[[^\]\n#]+#\^u\d+\|[^\]\n]+\]\]/g, ' ')
    .replace(/\[\d{1,2}:\d{2}(?::\d{2})?\s+\^u\d+\]/g, ' ')
    .replace(/\[\s*(?:\^+u\d+(?:\s*,\s*\^+u\d+)*)\s*\]/gi, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]\n]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeContent(text) {
  const cleaned = normalizeFold(stripMarkdownAndCitations(text))
    .replace(/[^a-z0-9\s]/g, ' ')
    .trim();
  if (!cleaned) return [];
  return cleaned
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !STOPWORDS.has(tok));
}

export function extractCitationIdsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const ids = [];
  const seen = new Set();
  const re = /(?:\[\[[^\]\n#]+#\^(u\d+)\|[^\]\n]+\]\]|\[\d{1,2}:\d{2}(?::\d{2})?\s+\^(u\d+)\]|\^(u\d+)\b)/gi;
  let m;
  while ((m = re.exec(text)) !== null) {
    const id = (m[1] || m[2] || m[3] || '').toLowerCase();
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

export function detectMalformedMarkdownArtifacts(markdown) {
  const text = typeof markdown === 'string' ? markdown : '';
  const malformedCitations = [];
  const malformedCheckboxes = [];

  const badCitationPatterns = [
    /\[\[\^u\d+[^\]]*\](?!\])/gi,
    /(?<!\[)\[\^u\d+\]\]/gi,
    /(?<!\[)\[\s*\^u\d+(?:\s*,\s*\^?u\d+)*\s*\](?!\])/gi,
    /(?<!\[)\[\s*u\d+(?:\s*,\s*u\d+)*\s*\](?!\])/gi,
  ];
  for (const re of badCitationPatterns) {
    for (const m of text.matchAll(re)) {
      malformedCitations.push(m[0]);
    }
  }

  const badCheckboxRe = /^([ \t]*-\s+\[\s*[xX ]?\s*\]\s*\]|[ \t]*-\s+\[\s*-\s+\[\s*[xX ]?\s*\])/gm;
  for (const m of text.matchAll(badCheckboxRe)) {
    malformedCheckboxes.push(m[0].trim());
  }

  return {
    malformedCitations,
    malformedCheckboxes,
  };
}

export function parseSummarySections(markdown) {
  const result = {
    summary: [],
    decisions: [],
    actionItems: [],
    keyTopics: [],
    relatedContext: [],
  };
  if (typeof markdown !== 'string' || !markdown.trim()) return result;

  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  let section = 'summary';

  for (const line of lines) {
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      const heading = h3[1].toLowerCase();
      if (heading.includes('decision')) section = 'decisions';
      else if (heading.includes('action')) section = 'actionItems';
      else if (heading.includes('topic')) section = 'keyTopics';
      else if (heading.includes('related')) section = 'relatedContext';
      else if (heading.includes('summary')) section = 'summary';
      else section = 'other';
      continue;
    }

    const trimmed = line.trim();
    if (
      !trimmed ||
      /^---+$/.test(trimmed) ||
      /^See \[\[.*Detailed Minutes/.test(trimmed) ||
      /^%%\s*mt:(?:begin|end)\s+[a-z0-9-]+\s*%%$/i.test(trimmed)
    ) {
      continue;
    }

    if (section === 'decisions') {
      const bm = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
      const body = bm ? bm[1].trim() : (!/^####\s+/.test(trimmed) ? trimmed : '');
      if (body) {
        result.decisions.push({
          raw: line,
          text: stripMarkdownAndCitations(body),
          citationIds: extractCitationIdsFromText(body),
          tokens: tokenizeContent(body),
        });
      }
    } else if (section === 'actionItems') {
      const cb = /^-\s+\[([ xX])\]\s+(.+)$/.exec(trimmed);
      const bm = !cb ? /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed) : null;
      const body = cb ? cb[2].trim() : bm ? bm[1].trim() : '';
      if (!body) continue;

      let owner = null;
      let taskPart = body;
      const boldOwner = /^\*\*([^*:\n]+)\*\*\s*:\s*(.+)$/.exec(body);
      const plainOwner = !boldOwner ? /^([A-Z][A-Za-z0-9 .'-]{1,40})\s*:\s*(.+)$/.exec(body) : null;
      if (boldOwner) {
        owner = boldOwner[1].trim();
        taskPart = boldOwner[2].trim();
      } else if (plainOwner) {
        owner = plainOwner[1].trim();
        taskPart = plainOwner[2].trim();
      }
      if (owner && /^unassigned$/i.test(owner)) {
        owner = null;
      }

      result.actionItems.push({
        raw: line,
        committed: Boolean(cb),
        checked: cb ? cb[1].toLowerCase() === 'x' : false,
        owner,
        text: stripMarkdownAndCitations(taskPart),
        fullText: stripMarkdownAndCitations(body),
        citationIds: extractCitationIdsFromText(body),
        tokens: tokenizeContent(taskPart),
        allTokens: tokenizeContent(body),
      });
    } else if (section === 'keyTopics') {
      const bm = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(trimmed);
      if (bm) {
        result.keyTopics.push({
          raw: line,
          text: stripMarkdownAndCitations(bm[1]),
          citationIds: extractCitationIdsFromText(bm[1]),
          tokens: tokenizeContent(bm[1]),
        });
      }
    } else if (section === 'summary') {
      result.summary.push(trimmed);
    }
  }

  return result;
}

function computeTokenRecallAndF1(goldTokens, predTokens) {
  if (goldTokens.length === 0 || predTokens.length === 0) return { recall: 0, f1: 0, shared: 0 };
  const goldSet = new Set(goldTokens);
  const predSet = new Set(predTokens);
  let shared = 0;
  for (const tok of goldSet) {
    if (predSet.has(tok)) shared += 1;
  }
  const recall = shared / goldSet.size;
  const f1 = (2 * shared) / (goldSet.size + predSet.size);
  return { recall, f1, shared };
}

function ownersMatch(expectedOwner, predictedOwner) {
  if (!expectedOwner || !predictedOwner) return false;
  const expNorm = normalizeFold(expectedOwner).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  const predNorm = normalizeFold(predictedOwner).replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!expNorm || !predNorm) return false;
  if (expNorm === predNorm) return true;
  const expToks = expNorm.split(' ').filter((t) => t.length >= 2 && !STOPWORDS.has(t));
  const predToks = new Set(predNorm.split(' ').filter((t) => t.length >= 2 && !STOPWORDS.has(t)));
  if (expToks.length === 0 || predToks.size === 0) return false;
  return expToks.every((t) => predToks.has(t));
}

function parseUtteranceIndex(uid) {
  const m = /^u(\d+)$/i.exec(String(uid || '').trim());
  return m ? Number.parseInt(m[1], 10) - 1 : null;
}

export function scoreMeetingOutput({
  groundTruth,
  minutes = null,
  summaryMarkdown = '',
  summarizeResult = null,
  transcript = null,
}) {
  const sections = parseSummarySections(summaryMarkdown);
  const artifacts = detectMalformedMarkdownArtifacts(summaryMarkdown);

  const extractedCitations = extractCitationIdsFromText(summaryMarkdown);
  const validCitations = Array.isArray(summarizeResult?.meta?.validCitations)
    ? [...new Set(summarizeResult.meta.validCitations)]
    : extractedCitations;
  const droppedCitations = Array.isArray(summarizeResult?.meta?.droppedCitations)
    ? [...new Set(summarizeResult.meta.droppedCitations)]
    : [];

  // 1. Minutes speaker:null rate
  let minutesTotalItems = 0;
  let minutesSpeakerNull = 0;
  let minutesNonAsideItems = 0;
  let minutesNonAsideSpeakerNull = 0;
  const minutesItemsFlat = [];

  for (const sec of minutes?.sections || []) {
    for (const item of sec?.items || []) {
      minutesTotalItems += 1;
      if (item.speaker === null || item.speaker === undefined || item.speaker === '') {
        minutesSpeakerNull += 1;
      }
      if (item.modality !== 'aside') {
        minutesNonAsideItems += 1;
        if (item.speaker === null || item.speaker === undefined || item.speaker === '') {
          minutesNonAsideSpeakerNull += 1;
        }
      }
      minutesItemsFlat.push(item);
    }
  }

  const speakerNullRate = minutesTotalItems > 0 ? minutesSpeakerNull / minutesTotalItems : null;
  const nonAsideSpeakerNullRate =
    minutesNonAsideItems > 0 ? minutesNonAsideSpeakerNull / minutesNonAsideItems : null;

  // 2. Decision extraction recall (threshold 0.35 + mean best recall)
  const gtDecisions = Array.isArray(groundTruth?.decisions) ? groundTruth.decisions : [];
  let decisionMatched = 0;
  let decisionRecallSum = 0;
  const decisionMatches = [];

  for (const gt of gtDecisions) {
    const gTokens = tokenizeContent(gt.text);
    let best = { recall: 0, f1: 0, predText: null };
    for (const pred of sections.decisions) {
      const score = computeTokenRecallAndF1(gTokens, pred.tokens);
      if (score.recall > best.recall || (score.recall === best.recall && score.f1 > best.f1)) {
        best = { recall: score.recall, f1: score.f1, predText: pred.text };
      }
    }
    const hit = best.recall >= 0.35;
    if (hit) decisionMatched += 1;
    decisionRecallSum += best.recall;
    decisionMatches.push({ gtText: gt.text, bestRecall: best.recall, hit, predText: best.predText });
  }

  // 3. Action Item extraction recall & Owner attribution accuracy
  const gtActions = Array.isArray(groundTruth?.actionItems) ? groundTruth.actionItems : [];
  let actionMatched = 0;
  let actionRecallSum = 0;
  let ownerEvalCount = 0;
  let summaryOwnerMatches = 0;
  let minutesOwnerMatches = 0;
  const actionMatches = [];

  for (const gt of gtActions) {
    const gTokens = tokenizeContent(gt.text);
    let best = { recall: 0, f1: 0, pred: null };
    for (const pred of sections.actionItems) {
      const score = computeTokenRecallAndF1(gTokens, pred.allTokens || pred.tokens);
      if (score.recall > best.recall || (score.recall === best.recall && score.f1 > best.f1)) {
        best = { recall: score.recall, f1: score.f1, pred };
      }
    }
    const hit = best.recall >= 0.35;
    if (hit) actionMatched += 1;
    actionRecallSum += best.recall;

    let summaryOwnerCorrect = null;
    let minutesOwnerCorrect = null;
    if (gt.owner) {
      ownerEvalCount += 1;
      summaryOwnerCorrect = Boolean(best.pred && ownersMatch(gt.owner, best.pred.owner));
      if (summaryOwnerCorrect) summaryOwnerMatches += 1;

      const matchingMinItems = minutesItemsFlat.filter((it) => {
        if (gt.utteranceId && Array.isArray(it.utteranceIds) && it.utteranceIds.includes(gt.utteranceId)) {
          return true;
        }
        return computeTokenRecallAndF1(gTokens, tokenizeContent(it.text)).recall >= 0.4;
      });
      minutesOwnerCorrect = matchingMinItems.some((it) => ownersMatch(gt.owner, it.owner));
      if (minutesOwnerCorrect) minutesOwnerMatches += 1;
    }

    actionMatches.push({
      gtText: gt.text,
      gtOwner: gt.owner || null,
      bestRecall: best.recall,
      hit,
      predOwner: best.pred?.owner || null,
      predText: best.pred?.fullText || null,
      summaryOwnerCorrect,
      minutesOwnerCorrect,
    });
  }

  // 4. Hard-Negative Suppression (leaked into ### Decisions or committed - [ ] ### Action Items)
  const gtHardNegs = Array.isArray(groundTruth?.hardNegatives) ? groundTruth.hardNegatives : [];
  const committedLines = [
    ...sections.decisions.map((d) => ({ section: 'Decisions', ...d })),
    ...sections.actionItems
      .filter((a) => a.committed)
      .map((a) => ({ section: 'Action Items', ...a, tokens: a.allTokens || a.tokens })),
  ];

  const leakedHardNegatives = [];
  for (const hn of gtHardNegs) {
    const siblingTokens = new Set();
    for (const st of hn.siblingPositiveTexts || []) {
      for (const tok of tokenizeContent(st)) siblingTokens.add(tok);
    }
    const siblingIds = new Set(hn.siblingPositiveIds || []);
    const allHnTokens = tokenizeContent(hn.text);
    const distinctiveHnTokens = allHnTokens.filter((t) => !siblingTokens.has(t));
    const evalTokens =
      distinctiveHnTokens.length >= 2 ? distinctiveHnTokens : (siblingTokens.size === 0 ? allHnTokens : []);

    let leakReason = null;
    let leakedLine = null;

    for (const line of committedLines) {
      if (hn.utteranceId && line.citationIds.includes(hn.utteranceId)) {
        const citesSiblingCorrection = line.citationIds.some((id) => siblingIds.has(id));
        if (!citesSiblingCorrection) {
          leakReason = 'direct_citation';
          leakedLine = line.raw.trim();
          break;
        }
      }
      if (evalTokens.length >= 3) {
        const { recall, shared } = computeTokenRecallAndF1(evalTokens, line.tokens);
        if (shared >= 3 && recall >= 0.55) {
          leakReason = `content_overlap(${shared}/${evalTokens.length})`;
          leakedLine = line.raw.trim();
          break;
        }
      }
    }

    if (leakReason) {
      leakedHardNegatives.push({
        utteranceId: hn.utteranceId,
        familyId: hn.familyId || null,
        text: hn.text,
        reason: leakReason,
        leakedLine,
      });
    }
  }

  // 5. Evidence / Citation Grounding within +/- 2 turns of ground-truth important utterances
  const importantIds = Array.isArray(groundTruth?.importantUtteranceIds)
    ? groundTruth.importantUtteranceIds
    : [];
  const importantIndices = importantIds
    .map(parseUtteranceIndex)
    .filter((n) => Number.isInteger(n));
  const citedIndices = validCitations
    .map((id) => ({ id, idx: parseUtteranceIndex(id) }))
    .filter((x) => Number.isInteger(x.idx));

  let alignedCitedCount = 0;
  for (const cited of citedIndices) {
    const aligned = importantIndices.some((impIdx) => Math.abs(cited.idx - impIdx) <= 2);
    if (aligned) alignedCitedCount += 1;
  }

  let coveredImportantCount = 0;
  for (const impIdx of importantIndices) {
    const covered = citedIndices.some((cited) => Math.abs(cited.idx - impIdx) <= 2);
    if (covered) coveredImportantCount += 1;
  }

  const citationGroundingPrecision =
    citedIndices.length > 0 ? alignedCitedCount / citedIndices.length : null;
  const importantTurnCoverage =
    importantIndices.length > 0 ? coveredImportantCount / importantIndices.length : null;

  // 6. Decision & Action utterance-ID overlap within +/- 2 turns (AMI decisionUtteranceIds / actionUtteranceIds)
  const gtDecisionUtteranceIds = Array.isArray(groundTruth?.decisionUtteranceIds)
    ? groundTruth.decisionUtteranceIds
    : gtDecisions.map((d) => d?.utteranceId).filter(Boolean);
  const gtActionUtteranceIds = Array.isArray(groundTruth?.actionUtteranceIds)
    ? groundTruth.actionUtteranceIds
    : gtActions.map((a) => a?.utteranceId).filter(Boolean);

  const gtDecisionIndices = gtDecisionUtteranceIds
    .map(parseUtteranceIndex)
    .filter((n) => Number.isInteger(n));
  const gtActionIndices = gtActionUtteranceIds
    .map(parseUtteranceIndex)
    .filter((n) => Number.isInteger(n));

  const hasSummaryText = typeof summaryMarkdown === 'string' && summaryMarkdown.trim().length > 0;
  const predDecisionIds = hasSummaryText
    ? sections.decisions.flatMap((d) => d.citationIds || [])
    : minutesItemsFlat
        .filter((it) => it?.modality === 'decision')
        .flatMap((it) => it.utteranceIds || []);
  const predActionIds = hasSummaryText
    ? sections.actionItems.flatMap((a) => a.citationIds || [])
    : minutesItemsFlat
        .filter((it) => it?.modality === 'action')
        .flatMap((it) => it.utteranceIds || []);

  const predDecisionIndices = [...new Set(predDecisionIds)]
    .map(parseUtteranceIndex)
    .filter((n) => Number.isInteger(n));
  const predActionIndices = [...new Set(predActionIds)]
    .map(parseUtteranceIndex)
    .filter((n) => Number.isInteger(n));

  let coveredDecisionUtteranceCount = 0;
  for (const gtIdx of gtDecisionIndices) {
    if (predDecisionIndices.some((predIdx) => Math.abs(predIdx - gtIdx) <= 2)) {
      coveredDecisionUtteranceCount += 1;
    }
  }
  let coveredActionUtteranceCount = 0;
  for (const gtIdx of gtActionIndices) {
    if (predActionIndices.some((predIdx) => Math.abs(predIdx - gtIdx) <= 2)) {
      coveredActionUtteranceCount += 1;
    }
  }

  const decisionUtteranceOverlap =
    gtDecisionIndices.length > 0 ? coveredDecisionUtteranceCount / gtDecisionIndices.length : null;
  const actionUtteranceOverlap =
    gtActionIndices.length > 0 ? coveredActionUtteranceCount / gtActionIndices.length : null;

  return {
    dataset: groundTruth?.dataset || 'unknown',
    meetingId: groundTruth?.meetingId || 'unknown',
    mode: groundTruth?.mode || 'asr',
    utteranceCount: Array.isArray(transcript?.utterances) ? transcript.utterances.length : null,
    hygiene: {
      validCitationsCount: validCitations.length,
      droppedCitationsCount: droppedCitations.length,
      droppedCitations,
      malformedCitationCount: artifacts.malformedCitations.length,
      malformedCitations: artifacts.malformedCitations,
      malformedCheckboxCount: artifacts.malformedCheckboxes.length,
      malformedCheckboxes: artifacts.malformedCheckboxes,
      minutesTotalItems,
      minutesSpeakerNull,
      speakerNullRate,
      minutesNonAsideItems,
      minutesNonAsideSpeakerNull,
      nonAsideSpeakerNullRate,
    },
    extraction: {
      decisionCount: gtDecisions.length,
      decisionMatched,
      decisionRecall: gtDecisions.length > 0 ? decisionMatched / gtDecisions.length : null,
      decisionMeanTokenRecall: gtDecisions.length > 0 ? decisionRecallSum / gtDecisions.length : null,
      actionCount: gtActions.length,
      actionMatched,
      actionRecall: gtActions.length > 0 ? actionMatched / gtActions.length : null,
      actionMeanTokenRecall: gtActions.length > 0 ? actionRecallSum / gtActions.length : null,
      ownerEvalCount,
      summaryOwnerMatches,
      summaryOwnerAccuracy: ownerEvalCount > 0 ? summaryOwnerMatches / ownerEvalCount : null,
      minutesOwnerMatches,
      minutesOwnerAccuracy: ownerEvalCount > 0 ? minutesOwnerMatches / ownerEvalCount : null,
      decisionMatches,
      actionMatches,
    },
    hardNegatives: {
      count: gtHardNegs.length,
      leakedCount: leakedHardNegatives.length,
      falsePositiveRate: gtHardNegs.length > 0 ? leakedHardNegatives.length / gtHardNegs.length : null,
      suppressionRate:
        gtHardNegs.length > 0 ? 1 - leakedHardNegatives.length / gtHardNegs.length : null,
      leaked: leakedHardNegatives,
    },
    grounding: {
      importantTurnCount: importantIndices.length,
      citedTurnCount: citedIndices.length,
      alignedCitedCount,
      citationGroundingPrecision,
      coveredImportantCount,
      importantTurnCoverage,
      decisionUtteranceCount: gtDecisionIndices.length,
      coveredDecisionUtteranceCount,
      decisionUtteranceOverlap,
      actionUtteranceCount: gtActionIndices.length,
      coveredActionUtteranceCount,
      actionUtteranceOverlap,
    },
  };
}

function ratio(num, den) {
  return den > 0 ? num / den : null;
}

function meanOf(values) {
  const valid = values.filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (valid.length === 0) return null;
  return valid.reduce((a, b) => a + b, 0) / valid.length;
}

function summarizeGroup(items) {
  let validCitationsTotal = 0;
  let droppedCitationsTotal = 0;
  let malformedCitationTotal = 0;
  let malformedCheckboxTotal = 0;
  let minutesTotalItems = 0;
  let minutesSpeakerNull = 0;
  let minutesNonAsideItems = 0;
  let minutesNonAsideSpeakerNull = 0;

  let decisionCount = 0;
  let decisionMatched = 0;
  let actionCount = 0;
  let actionMatched = 0;
  let ownerEvalCount = 0;
  let summaryOwnerMatches = 0;
  let minutesOwnerMatches = 0;

  let hardNegativeCount = 0;
  let hardNegativeLeaks = 0;

  let citedTurnCount = 0;
  let alignedCitedCount = 0;
  let importantTurnCount = 0;
  let coveredImportantCount = 0;
  let decisionUtteranceCount = 0;
  let coveredDecisionUtteranceCount = 0;
  let actionUtteranceCount = 0;
  let coveredActionUtteranceCount = 0;

  for (const s of items) {
    validCitationsTotal += s.hygiene.validCitationsCount;
    droppedCitationsTotal += s.hygiene.droppedCitationsCount;
    malformedCitationTotal += s.hygiene.malformedCitationCount;
    malformedCheckboxTotal += s.hygiene.malformedCheckboxCount;
    minutesTotalItems += s.hygiene.minutesTotalItems;
    minutesSpeakerNull += s.hygiene.minutesSpeakerNull;
    minutesNonAsideItems += s.hygiene.minutesNonAsideItems;
    minutesNonAsideSpeakerNull += s.hygiene.minutesNonAsideSpeakerNull;

    decisionCount += s.extraction.decisionCount;
    decisionMatched += s.extraction.decisionMatched;
    actionCount += s.extraction.actionCount;
    actionMatched += s.extraction.actionMatched;
    ownerEvalCount += s.extraction.ownerEvalCount;
    summaryOwnerMatches += s.extraction.summaryOwnerMatches;
    minutesOwnerMatches += s.extraction.minutesOwnerMatches;

    hardNegativeCount += s.hardNegatives.count;
    hardNegativeLeaks += s.hardNegatives.leakedCount;

    citedTurnCount += s.grounding.citedTurnCount;
    alignedCitedCount += s.grounding.alignedCitedCount;
    importantTurnCount += s.grounding.importantTurnCount;
    coveredImportantCount += s.grounding.importantTurnCoverage !== null ? s.grounding.coveredImportantCount : 0;
    decisionUtteranceCount += s.grounding.decisionUtteranceCount || 0;
    coveredDecisionUtteranceCount += s.grounding.coveredDecisionUtteranceCount || 0;
    actionUtteranceCount += s.grounding.actionUtteranceCount || 0;
    coveredActionUtteranceCount += s.grounding.coveredActionUtteranceCount || 0;
  }

  return {
    meetings: items.length,
    hygiene: {
      validCitationsTotal,
      droppedCitationsTotal,
      malformedCitationTotal,
      malformedCheckboxTotal,
      minutesTotalItems,
      minutesSpeakerNull,
      speakerNullRate: ratio(minutesSpeakerNull, minutesTotalItems),
      nonAsideSpeakerNullRate: ratio(minutesNonAsideSpeakerNull, minutesNonAsideItems),
    },
    extraction: {
      decisionCount,
      decisionMatched,
      decisionRecall: ratio(decisionMatched, decisionCount),
      decisionMeanTokenRecall: meanOf(items.map((x) => x.extraction.decisionMeanTokenRecall)),
      actionCount,
      actionMatched,
      actionRecall: ratio(actionMatched, actionCount),
      actionMeanTokenRecall: meanOf(items.map((x) => x.extraction.actionMeanTokenRecall)),
      ownerEvalCount,
      summaryOwnerMatches,
      summaryOwnerAccuracy: ratio(summaryOwnerMatches, ownerEvalCount),
      minutesOwnerMatches,
      minutesOwnerAccuracy: ratio(minutesOwnerMatches, ownerEvalCount),
    },
    hardNegatives: {
      count: hardNegativeCount,
      leakedCount: hardNegativeLeaks,
      falsePositiveRate: ratio(hardNegativeLeaks, hardNegativeCount),
      suppressionRate: hardNegativeCount > 0 ? 1 - hardNegativeLeaks / hardNegativeCount : null,
    },
    grounding: {
      citedTurnCount,
      alignedCitedCount,
      citationGroundingPrecision: ratio(alignedCitedCount, citedTurnCount),
      importantTurnCount,
      coveredImportantCount,
      importantTurnCoverage: ratio(coveredImportantCount, importantTurnCount),
      decisionUtteranceCount,
      coveredDecisionUtteranceCount,
      decisionUtteranceOverlap: ratio(coveredDecisionUtteranceCount, decisionUtteranceCount),
      actionUtteranceCount,
      coveredActionUtteranceCount,
      actionUtteranceOverlap: ratio(coveredActionUtteranceCount, actionUtteranceCount),
    },
  };
}

function fmtPct(val) {
  return typeof val === 'number' && Number.isFinite(val) ? `${(val * 100).toFixed(1)}%` : 'n/a';
}

export function renderScorecardMarkdown(scorecard) {
  const lines = [
    '# Public Benchmark Scorecard',
    '',
    `- Generated: ${scorecard.generatedAt}`,
    `- Meetings scored: ${scorecard.overall.meetings}`,
    '',
    '## Aggregate Metrics',
    '',
    '| Scope | Meetings | Valid Cites | Dropped Cites | Malformed Cites | Malformed Checkboxes | Speaker Null Rate | Decision Recall | Action Recall | Owner Acc | Hard-Neg FP Rate | Citation Grounding (+/-2) | Dec Utt Overlap (+/-2) | Act Utt Overlap (+/-2) |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  ];

  const rows = [
    ['overall', scorecard.overall],
    ...Object.entries(scorecard.byDataset || {}),
  ];

  for (const [name, g] of rows) {
    lines.push(
      `| ${name} | ${g.meetings} | ${g.hygiene.validCitationsTotal} | ${g.hygiene.droppedCitationsTotal} | ${g.hygiene.malformedCitationTotal} | ${g.hygiene.malformedCheckboxTotal} | ${fmtPct(g.hygiene.speakerNullRate)} | ${fmtPct(g.extraction.decisionRecall)} | ${fmtPct(g.extraction.actionRecall)} | ${fmtPct(g.extraction.summaryOwnerAccuracy)} | ${fmtPct(g.hardNegatives.falsePositiveRate)} | ${fmtPct(g.grounding.citationGroundingPrecision)} | ${fmtPct(g.grounding.decisionUtteranceOverlap)} | ${fmtPct(g.grounding.actionUtteranceOverlap)} |`,
    );
  }

  lines.push('', '## Per-Meeting Breakdown', '');
  lines.push(
    '| Dataset | Meeting | Mode | Valid Cites | Dropped | Malformed | Null Spk | Dec Recall | Act Recall | Owner Acc | HN FP | Grounding (+/-2) | Dec Utt (+/-2) | Act Utt (+/-2) |',
  );
  lines.push('|---|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');

  for (const m of scorecard.meetings || []) {
    const malformed = m.hygiene.malformedCitationCount + m.hygiene.malformedCheckboxCount;
    lines.push(
      `| ${m.dataset} | ${m.meetingId} | ${m.mode} | ${m.hygiene.validCitationsCount} | ${m.hygiene.droppedCitationsCount} | ${malformed} | ${fmtPct(m.hygiene.speakerNullRate)} | ${fmtPct(m.extraction.decisionRecall)} | ${fmtPct(m.extraction.actionRecall)} | ${fmtPct(m.extraction.summaryOwnerAccuracy)} | ${fmtPct(m.hardNegatives.falsePositiveRate)} | ${fmtPct(m.grounding.citationGroundingPrecision)} | ${fmtPct(m.grounding.decisionUtteranceOverlap)} | ${fmtPct(m.grounding.actionUtteranceOverlap)} |`,
    );
  }

  const leakedItems = (scorecard.meetings || []).flatMap((m) =>
    (m.hardNegatives.leaked || []).map((l) => ({ meetingId: m.meetingId, ...l })),
  );
  if (leakedItems.length > 0) {
    lines.push('', '## Hard-Negative Leaks', '');
    for (const l of leakedItems) {
      lines.push(`- **${l.meetingId}** (${l.utteranceId}, ${l.reason}): ${l.leakedLine}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

async function readJsonIfExists(filePath) {
  try {
    const raw = await fsp.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readTextIfExists(filePath) {
  try {
    return await fsp.readFile(filePath, 'utf8');
  } catch {
    return '';
  }
}

export async function scoreEvaluationRun(outDir) {
  const meetingsRoot = path.join(outDir, 'meetings');
  const meetingScores = [];

  let datasetDirs = [];
  try {
    datasetDirs = (await fsp.readdir(meetingsRoot, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .toSorted();
  } catch {
    datasetDirs = [];
  }

  for (const ds of datasetDirs) {
    const dsDir = path.join(meetingsRoot, ds);
    const meetingDirs = (await fsp.readdir(dsDir, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .toSorted();

    for (const mid of meetingDirs) {
      const mDir = path.join(dsDir, mid);
      const groundTruth = await readJsonIfExists(path.join(mDir, 'groundTruth.json'));
      if (!groundTruth) continue;
      const transcript = await readJsonIfExists(path.join(mDir, 'transcript.json'));
      const minutes = await readJsonIfExists(path.join(mDir, 'minutes.v1.json'));
      const summaryMarkdown = await readTextIfExists(path.join(mDir, 'summary.md'));
      const summarizeResult = await readJsonIfExists(path.join(mDir, 'summarize-result.json'));

      if (!minutes && !summaryMarkdown) continue;

      meetingScores.push(
        scoreMeetingOutput({
          groundTruth,
          transcript,
          minutes,
          summaryMarkdown,
          summarizeResult,
        }),
      );
    }
  }

  const byDataset = {};
  for (const ds of [...new Set(meetingScores.map((m) => m.dataset))].toSorted()) {
    byDataset[ds] = summarizeGroup(meetingScores.filter((m) => m.dataset === ds));
  }

  const scorecard = {
    schemaVersion: 'public-bench-scorecard.v1',
    generatedAt: new Date().toISOString(),
    outDir,
    overall: summarizeGroup(meetingScores),
    byDataset,
    meetings: meetingScores,
  };

  await writeFileAtomic(path.join(outDir, 'scorecard.json'), `${JSON.stringify(scorecard, null, 2)}\n`);
  await writeFileAtomic(path.join(outDir, 'scorecard.md'), renderScorecardMarkdown(scorecard));

  return scorecard;
}

// ============================================================================
// Runner & Orchestration
// ============================================================================

export async function buildIsolatedEnrichConfig({
  baseConfigPath = '',
  isolatedDir,
  model = '',
  minutesModel = '',
  summarizeModel = '',
  preset = 'auto',
}) {
  let baseCfg = {};
  if (baseConfigPath) {
    const raw = await fsp.readFile(baseConfigPath, 'utf8');
    baseCfg = JSON.parse(raw);
  }

  const vaultDir = path.join(isolatedDir, 'vault');
  const cacheDir = path.join(isolatedDir, 'cache');
  const artifactsDir = path.join(vaultDir, 'Meetings', '_artifacts');
  await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
  await fsp.mkdir(artifactsDir, { recursive: true });
  await fsp.mkdir(cacheDir, { recursive: true });

  const effectiveMinutesModel = minutesModel || model || baseCfg?.minutes?.model || 'local:default';
  const effectiveSummarizeModel =
    summarizeModel || model || baseCfg?.summarize?.model || 'local:default';

  const isolatedCfg = {
    ...baseCfg,
    sinkUrl: 'http://127.0.0.1:0',
    sinkConfigPath: path.join(isolatedDir, 'nonexistent-sink-config.json'),
    vaultDir,
    meetingsSubdir: 'Meetings',
    artifactsSubdir: 'Meetings/_artifacts',
    cacheDir,
    minutes: {
      ...baseCfg.minutes,
      model: effectiveMinutesModel,
    },
    summarize: {
      ...baseCfg.summarize,
      model: effectiveSummarizeModel,
      preset: preset || baseCfg?.summarize?.preset || 'auto',
    },
  };

  const configOutPath = path.join(isolatedDir, 'enrich-config.json');
  await writeFileAtomic(configOutPath, `${JSON.stringify(isolatedCfg, null, 2)}\n`);
  return { configPath: configOutPath, vaultDir, cacheDir, artifactsDir };
}

async function runSingleMeetingPipeline(item, opts, isolated) {
  const mDir = path.join(opts.outDir, 'meetings', item.dataset, item.meetingId);
  const transcriptPath = path.join(mDir, 'transcript.json');
  const minutesJsonPath = path.join(mDir, 'minutes.v1.json');
  const minutesMdPath = path.join(mDir, 'minutes.md');
  const summaryMdPath = path.join(mDir, 'summary.md');
  const summarizeResultPath = path.join(mDir, 'summarize-result.json');
  const runMetaPath = path.join(mDir, 'run-meta.json');

  const minutesArgs = [
    MINUTES_BIN,
    '--in', transcriptPath,
    '--preset', opts.preset,
    '--citation-style', opts.citationStyle,
    '--config', isolated.configPath,
    '--out', minutesJsonPath,
    '--out-md', minutesMdPath,
    '--json',
  ];
  const minModel = opts.minutesModel || opts.model;
  if (minModel) minutesArgs.push('--model', minModel);

  const summarizeArgs = [
    SUMMARIZE_BIN,
    '--in', transcriptPath,
    '--minutes', minutesJsonPath,
    '--preset', opts.preset,
    '--citation-style', opts.citationStyle,
    '--config', isolated.configPath,
    '--artifacts-dir', mDir,
    '--out-md', summaryMdPath,
    '--force',
    '--allow-overwrite-edited',
    '--json',
  ];
  const sumModel = opts.summarizeModel || opts.model;
  if (sumModel) summarizeArgs.push('--model', sumModel);

  if (opts.dryRun) {
    const dryMeta = {
      status: 'dry_run',
      dataset: item.dataset,
      meetingId: item.meetingId,
      utterances: item.transcript.utterances.length,
      minutesCommand: [process.execPath, ...minutesArgs],
      summarizeCommand: [process.execPath, ...summarizeArgs],
    };
    await writeFileAtomic(runMetaPath, `${JSON.stringify(dryMeta, null, 2)}\n`);
    return dryMeta;
  }

  const startedAt = Date.now();
  const minStart = Date.now();
  await execFileAsync(process.execPath, minutesArgs, {
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MEETING_ENRICH_CONFIG: isolated.configPath },
  });
  const minutesMs = Date.now() - minStart;

  const sumStart = Date.now();
  const sumRes = await execFileAsync(process.execPath, summarizeArgs, {
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, MEETING_ENRICH_CONFIG: isolated.configPath },
  });
  const summarizeMs = Date.now() - sumStart;

  await writeFileAtomic(summarizeResultPath, sumRes.stdout);

  const runMeta = {
    status: 'ok',
    dataset: item.dataset,
    meetingId: item.meetingId,
    utterances: item.transcript.utterances.length,
    minutesMs,
    summarizeMs,
    totalMs: Date.now() - startedAt,
  };
  await writeFileAtomic(runMetaPath, `${JSON.stringify(runMeta, null, 2)}\n`);
  return runMeta;
}

export async function runBenchmarkCli(argv = process.argv.slice(2), { fetchFn = fetch } = {}) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    printHelp();
    return 0;
  }

  if (opts.command === 'score') {
    const scorecard = await scoreEvaluationRun(opts.outDir);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(scorecard, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[eval-public-bench] Scored ${scorecard.overall.meetings} meeting(s) -> ${path.join(opts.outDir, 'scorecard.md')}\n`,
      );
    }
    return 0;
  }

  const prepared = [];
  if (opts.dataset === 'ami' || opts.dataset === 'all') {
    const amiItems = await fetchAmiCorpusMeetings({
      cacheDir: opts.cacheDir,
      split: opts.split,
      limit: opts.limit,
      mode: opts.mode,
      fetchFn,
    });
    prepared.push(...amiItems);
  }
  if (opts.dataset === 'extractive' || opts.dataset === 'all') {
    const extItems = await fetchExtractiveMeetings({
      cacheDir: opts.cacheDir,
      hfConfig: opts.hfConfig,
      split: opts.split,
      limit: opts.limit,
      mode: opts.mode,
      fetchFn,
    });
    prepared.push(...extItems);
  }

  for (const item of prepared) {
    const mDir = path.join(opts.outDir, 'meetings', item.dataset, item.meetingId);
    await writeFileAtomic(
      path.join(mDir, 'transcript.json'),
      `${JSON.stringify(item.transcript, null, 2)}\n`,
    );
    await writeFileAtomic(
      path.join(mDir, 'groundTruth.json'),
      `${JSON.stringify(item.groundTruth, null, 2)}\n`,
    );
  }

  const manifest = {
    schemaVersion: 'public-bench-manifest.v1',
    generatedAt: new Date().toISOString(),
    command: opts.command,
    dataset: opts.dataset,
    hfConfig: opts.hfConfig,
    split: opts.split,
    limit: opts.limit,
    mode: opts.mode,
    dryRun: opts.dryRun,
    outDir: opts.outDir,
    meetings: prepared.map((item) => ({
      dataset: item.dataset,
      meetingId: item.meetingId,
      utteranceCount: item.transcript.utterances.length,
      decisions: item.groundTruth.decisions.length,
      actionItems: item.groundTruth.actionItems.length,
      hardNegatives: item.groundTruth.hardNegatives.length,
      importantUtterances: item.groundTruth.importantUtteranceIds.length,
    })),
  };
  await writeFileAtomic(path.join(opts.outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  if (opts.command === 'fetch') {
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[eval-public-bench] Fetched & converted ${prepared.length} meeting(s) into ${opts.outDir}\n`,
      );
    }
    return 0;
  }

  const isolated = await buildIsolatedEnrichConfig({
    baseConfigPath: opts.configPath,
    isolatedDir: path.join(opts.outDir, 'isolated'),
    model: opts.model,
    minutesModel: opts.minutesModel,
    summarizeModel: opts.summarizeModel,
    preset: opts.preset,
  });

  const runResults = [];
  let cursor = 0;
  async function worker() {
    while (cursor < prepared.length) {
      const idx = cursor;
      cursor += 1;
      const item = prepared[idx];
      if (!opts.json) {
        process.stderr.write(
          `[eval-public-bench] (${idx + 1}/${prepared.length}) ${opts.dryRun ? 'Dry-run' : 'Running'} ${item.dataset}/${item.meetingId} (${item.transcript.utterances.length} utterances)...\n`,
        );
      }
      const res = await runSingleMeetingPipeline(item, opts, isolated);
      runResults[idx] = res;
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(opts.concurrency, Math.max(1, prepared.length)) }, () => worker()),
  );

  if (opts.dryRun) {
    const dryReport = {
      ok: true,
      dryRun: true,
      outDir: opts.outDir,
      isolatedConfigPath: isolated.configPath,
      manifest,
      runs: runResults,
    };
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(dryReport, null, 2)}\n`);
    } else {
      process.stdout.write(
        `[eval-public-bench] Dry-run complete (${runResults.length} meeting(s) prepared, isolated config at ${isolated.configPath}).\n`,
      );
    }
    return 0;
  }

  const scorecard = await scoreEvaluationRun(opts.outDir);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, dryRun: false, runs: runResults, scorecard }, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[eval-public-bench] Completed ${runResults.length} meeting(s). Scorecard written to ${path.join(opts.outDir, 'scorecard.md')}\n`,
    );
  }
  return 0;
}

function isMainEntrypoint() {
  if (typeof process.argv[1] !== 'string' || !process.argv[1]) return false;
  try {
    const realEntry = fs.realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(realEntry).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainEntrypoint()) {
  runBenchmarkCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(`[eval-public-bench] ERROR: ${err?.message || err}`);
      process.exitCode = 1;
    });
}
