import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import yaml from 'yaml';

import { expandHomePath, resolveEnrichConfigPath } from '../config.mjs';
import {
  COMMON_ENGLISH_WORDS,
  isCommonEnglishWord,
  isStandardEnglishWord,
} from './phonetics.mjs';

const execFileAsync = promisify(execFile);

function decodeXmlEntities(str) {
  return str
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function extractXmlTagText(block, tagNames) {
  for (const tag of tagNames) {
    const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
    const m = re.exec(block);
    if (m) {
      const cleaned = decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim();
      if (cleaned) return cleaned;
    }
  }
  return null;
}

function extractXmlTagAll(block, tagName) {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, 'gi');
  const out = [];
  let m;
  while ((m = re.exec(block)) !== null) {
    const cleaned = decodeXmlEntities(m[1]).replace(/\s+/g, ' ').trim();
    if (cleaned) out.push(cleaned);
  }
  return out;
}

const VALID_SOURCE_TIERS = new Set(['explicit', 'session-implicit', 'broad-implicit']);
const VALID_ENTITY_TYPES = new Set(['brand', 'person', 'place', 'term']);

export const SOURCE_TIER_RANK = Object.freeze({
  explicit: 3,
  'session-implicit': 2,
  'broad-implicit': 1,
});

export const ENTITY_TYPE_RANK = Object.freeze({
  brand: 3,
  person: 3,
  place: 2,
  term: 1,
});

export function normalizeTermEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const canonicalRaw =
    raw.canonical ?? raw.term ?? raw.name ?? raw.title ?? raw.word ?? raw.abbreviation ?? raw.abbr;
  const canonical = typeof canonicalRaw === 'string' ? canonicalRaw.trim() : '';
  if (!canonical) return null;

  const abbrRaw = raw.abbreviation ?? raw.abbr ?? raw.acronym ?? null;
  const abbreviation =
    typeof abbrRaw === 'string' && abbrRaw.trim() && abbrRaw.trim() !== canonical
      ? abbrRaw.trim()
      : null;

  const defRaw = raw.definition ?? raw.def ?? raw.description ?? raw.meaning ?? null;
  const definition = typeof defRaw === 'string' && defRaw.trim() ? defRaw.trim() : null;

  const aliases = [];
  if (Array.isArray(raw.aliases)) {
    for (const a of raw.aliases) {
      if (typeof a === 'string' && a.trim()) aliases.push(a.trim());
    }
  } else if (typeof raw.aliases === 'string' && raw.aliases.trim()) {
    for (const a of raw.aliases.split(/[,;|]/)) {
      if (a.trim()) aliases.push(a.trim());
    }
  }

  const sourceTier = VALID_SOURCE_TIERS.has(raw.sourceTier) ? raw.sourceTier : 'explicit';
  const entityType = VALID_ENTITY_TYPES.has(raw.entityType) ? raw.entityType : 'term';

  return {
    canonical,
    abbreviation,
    definition,
    aliases,
    sourceTier,
    entityType,
  };
}

/**
 * Parse XML dictionary containing `<DictionaryTerm>` (or `<entry>`) nodes with
 * `<term>`/`<canonical>`, `<abbreviation>`, `<definition>` children.
 */
export function parseXmlDictionary(xmlText) {
  if (typeof xmlText !== 'string' || !xmlText.trim()) return [];
  const terms = [];
  const blockRe = /<(DictionaryTerm|entry|termEntry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = blockRe.exec(xmlText)) !== null) {
    const block = m[2];
    const term = extractXmlTagText(block, ['canonical', 'term', 'name', 'title']);
    const abbreviation = extractXmlTagText(block, ['abbreviation', 'abbr', 'acronym', 'short']);
    const definition = extractXmlTagText(block, ['definition', 'def', 'description', 'meaning']);
    const aliases = extractXmlTagAll(block, 'alias');
    const normalized = normalizeTermEntry({
      canonical: term || abbreviation,
      abbreviation: term ? abbreviation : null,
      definition,
      aliases,
    });
    if (normalized) terms.push(normalized);
  }
  return terms;
}

/**
 * Parse JSON dictionary (array, `{ terms | entries | glossary | items }`, or
 * `{ key: definition }` map).
 */
export function parseJsonDictionary(jsonText) {
  const parsed = typeof jsonText === 'string' ? JSON.parse(jsonText) : jsonText;
  if (!parsed) return [];

  if (Array.isArray(parsed)) {
    return parsed.map(normalizeTermEntry).filter(Boolean);
  }

  if (typeof parsed === 'object') {
    const arr =
      (Array.isArray(parsed.terms) && parsed.terms) ||
      (Array.isArray(parsed.entries) && parsed.entries) ||
      (Array.isArray(parsed.glossary) && parsed.glossary) ||
      (Array.isArray(parsed.items) && parsed.items);
    if (arr) {
      return arr.map(normalizeTermEntry).filter(Boolean);
    }

    const entries = [];
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') {
        const entry = normalizeTermEntry({ canonical: k, definition: v });
        if (entry) entries.push(entry);
      } else if (v && typeof v === 'object') {
        const entry = normalizeTermEntry({ canonical: k, ...v });
        if (entry) entries.push(entry);
      }
    }
    return entries;
  }

  return [];
}

/**
 * Parse TSV dictionary (`term\tdefinition` or `term\tabbreviation\tdefinition[\taliases]`).
 */
export function parseTsvDictionary(tsvText) {
  if (typeof tsvText !== 'string' || !tsvText.trim()) return [];
  const lines = tsvText.split(/\r?\n/);
  const terms = [];
  let headerParsed = false;
  let colMap = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const cols = rawLine.split('\t').map((c) => c.trim());

    if (!headerParsed) {
      headerParsed = true;
      const lowerCols = cols.map((c) => c.toLowerCase());
      if (
        lowerCols.some((c) =>
          ['term', 'canonical', 'name', 'abbreviation', 'definition'].includes(c),
        )
      ) {
        colMap = {
          canonical: lowerCols.findIndex((c) => ['canonical', 'term', 'name'].includes(c)),
          abbreviation: lowerCols.findIndex((c) => ['abbreviation', 'abbr', 'acronym'].includes(c)),
          definition: lowerCols.findIndex((c) =>
            ['definition', 'def', 'description'].includes(c),
          ),
          aliases: lowerCols.findIndex((c) => ['aliases', 'alias'].includes(c)),
        };
        continue;
      }
    }

    let entry;
    if (colMap) {
      entry = normalizeTermEntry({
        canonical: colMap.canonical >= 0 ? cols[colMap.canonical] : cols[0],
        abbreviation: colMap.abbreviation >= 0 ? cols[colMap.abbreviation] : null,
        definition: colMap.definition >= 0 ? cols[colMap.definition] : null,
        aliases: colMap.aliases >= 0 ? cols[colMap.aliases] : undefined,
      });
    } else if (cols.length === 1) {
      entry = normalizeTermEntry({ canonical: cols[0] });
    } else if (cols.length === 2) {
      entry = normalizeTermEntry({ canonical: cols[0], definition: cols[1] });
    } else {
      entry = normalizeTermEntry({
        canonical: cols[0],
        abbreviation: cols[1] || null,
        definition: cols[2] || null,
        aliases: cols[3] || undefined,
      });
    }
    if (entry) terms.push(entry);
  }

  return terms;
}

export function parseDictionaryText(text, format = 'auto') {
  const fmt = typeof format === 'string' ? format.trim().toLowerCase() : 'auto';
  if (fmt === 'xml') return parseXmlDictionary(text);
  if (fmt === 'json') return parseJsonDictionary(text);
  if (fmt === 'tsv') return parseTsvDictionary(text);

  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (!trimmed) return [];
  if (trimmed.startsWith('<')) return parseXmlDictionary(trimmed);
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return parseJsonDictionary(trimmed);
  return parseTsvDictionary(trimmed);
}

function inferFileFormat(filePath, explicitFormat) {
  if (explicitFormat && explicitFormat !== 'auto') return explicitFormat.toLowerCase();
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.xml') return 'xml';
  if (ext === '.json') return 'json';
  if (ext === '.tsv') return 'tsv';
  return 'auto';
}

export async function runCommandSource(source, { env = process.env } = {}) {
  const timeout =
    typeof source.timeoutMs === 'number' && source.timeoutMs > 0 ? source.timeoutMs : 15000;
  const maxBuffer = 16 * 1024 * 1024;
  let stdout = '';

  if (Array.isArray(source.args)) {
    const res = await execFileAsync(source.command, source.args, {
      timeout,
      maxBuffer,
      env,
    });
    stdout = res.stdout;
  } else {
    const shellBin = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
    const shellArgs = process.platform === 'win32' ? ['/c', source.command] : ['-c', source.command];
    const res = await execFileAsync(shellBin, shellArgs, {
      timeout,
      maxBuffer,
      env,
    });
    stdout = res.stdout;
  }

  const terms = parseDictionaryText(stdout, source.format || 'auto');
  const contentSha = crypto.createHash('sha256').update(stdout, 'utf8').digest('hex');
  return { terms, contentSha };
}

const CALENDAR_ACRONYM_STOPWORDS = new Set([
  'HTTPS',
  'HTTP',
  'URL',
  'UTC',
  'GMT',
  'PST',
  'PDT',
  'EST',
  'EDT',
  'CST',
  'CDT',
  'MST',
  'MDT',
  'AM',
  'PM',
  'ID',
  'PIN',
  'TEL',
  'US',
  'UK',
  'EU',
  'OK',
  'FYI',
  'RSVP',
  'RE',
  'FW',
]);

/**
 * Extract attendee/organizer names and domain acronyms/technical identifiers
 * from a `calendar.v1` object.
 */
export function extractCalendarTerms(calendar) {
  if (!calendar || typeof calendar !== 'object') return [];
  const terms = [];

  if (calendar.organizer && typeof calendar.organizer.name === 'string' && calendar.organizer.name.trim()) {
    const email = calendar.organizer.email ? ` (${calendar.organizer.email})` : '';
    terms.push(
      normalizeTermEntry({
        canonical: calendar.organizer.name.trim(),
        definition: `Meeting organizer${email}`,
        entityType: 'person',
      }),
    );
  }

  if (Array.isArray(calendar.attendees)) {
    for (const att of calendar.attendees) {
      if (att && typeof att.name === 'string' && att.name.trim()) {
        const email = att.email ? ` (${att.email})` : '';
        terms.push(
          normalizeTermEntry({
            canonical: att.name.trim(),
            definition: `Meeting attendee${email}`,
            entityType: 'person',
          }),
        );
      }
    }
  }

  const textBlobs = [calendar.title, calendar.description].filter(
    (s) => typeof s === 'string' && s.trim(),
  );
  const tokenRe = /\b([A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|[A-Z][A-Z0-9]{1,9}|[a-z][A-Z][A-Za-z0-9]{1,20})\b/g;
  for (const blob of textBlobs) {
    // Strip URLs before scanning tokens
    const stripped = blob.replace(/https?:\/\/\S+/gi, ' ');
    let m;
    while ((m = tokenRe.exec(stripped)) !== null) {
      const tok = m[1];
      if (CALENDAR_ACRONYM_STOPWORDS.has(tok.toUpperCase())) continue;
      terms.push(
        normalizeTermEntry({
          canonical: tok,
          abbreviation: /^[A-Z0-9-]{2,10}$/.test(tok) ? tok : null,
          definition: 'Term from calendar event metadata',
        }),
      );
    }
  }

  return terms.filter(Boolean);
}

export function mergeGlossaryTerms(termGroups) {
  const byKey = new Map();
  for (const group of termGroups) {
    if (!Array.isArray(group)) continue;
    for (const raw of group) {
      const entry = normalizeTermEntry(raw);
      if (!entry) continue;
      if (entry.sourceTier !== 'explicit' && isAllEnglishImplicitPhrase(entry.canonical)) {
        continue;
      }
      const key = entry.canonical.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          canonical: entry.canonical,
          abbreviation: entry.abbreviation,
          definition: entry.definition,
          aliases: [...new Set(entry.aliases)],
          sourceTier: entry.sourceTier,
          entityType: entry.entityType,
        });
      } else {
        if (SOURCE_TIER_RANK[entry.sourceTier] > SOURCE_TIER_RANK[existing.sourceTier]) {
          existing.sourceTier = entry.sourceTier;
          // Prefer canonical casing from higher-trust source when upgrading
          existing.canonical = entry.canonical;
        }
        if (ENTITY_TYPE_RANK[entry.entityType] > ENTITY_TYPE_RANK[existing.entityType]) {
          existing.entityType = entry.entityType;
        }
        if (!existing.abbreviation && entry.abbreviation) {
          existing.abbreviation = entry.abbreviation;
        }
        if (!existing.definition && entry.definition) {
          existing.definition = entry.definition;
        }
        for (const a of entry.aliases) {
          if (!existing.aliases.includes(a)) existing.aliases.push(a);
        }
      }
    }
  }
  return Array.from(byKey.values());
}

export function resolveConfusionPairsPath({
  config,
  configPath,
  confusionPairsPath,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (typeof confusionPairsPath === 'string' && confusionPairsPath.trim()) {
    return expandHomePath(confusionPairsPath, homeDir);
  }
  const envPairsPath =
    env &&
    typeof env.MEETING_ENRICH_CONFUSION_PAIRS === 'string' &&
    env.MEETING_ENRICH_CONFUSION_PAIRS.trim()
      ? env.MEETING_ENRICH_CONFUSION_PAIRS.trim()
      : '';
  if (envPairsPath) {
    return expandHomePath(envPairsPath, homeDir);
  }
  if (typeof config?.glossary?.confusionPairsPath === 'string' && config.glossary.confusionPairsPath.trim()) {
    return expandHomePath(config.glossary.confusionPairsPath, homeDir);
  }
  if (typeof config?.confusionPairsPath === 'string' && config.confusionPairsPath.trim()) {
    return expandHomePath(config.confusionPairsPath, homeDir);
  }
  const resolvedConfig = resolveEnrichConfigPath({ configPath, env, homeDir });
  return path.join(path.dirname(resolvedConfig), 'confusion-pairs.json');
}

export async function loadConfusionPairs(options = {}) {
  const pairsPath = resolveConfusionPairsPath(options);
  try {
    const rawText = await fsp.readFile(pairsPath, 'utf8');
    const sha256 = crypto.createHash('sha256').update(rawText, 'utf8').digest('hex');
    if (!rawText.trim()) {
      return { path: pairsPath, exists: true, sha256, pairs: [] };
    }
    const parsed = JSON.parse(rawText);
    let rawPairs;
    if (Array.isArray(parsed)) {
      rawPairs = parsed;
    } else if (parsed && typeof parsed === 'object' && Array.isArray(parsed.pairs)) {
      rawPairs = parsed.pairs;
    } else {
      throw new Error('confusion-pairs.json must be an array or { pairs: [] }');
    }

    const pairs = rawPairs
      .filter((p) => p && typeof p.heard === 'string' && typeof p.canonical === 'string')
      .map((p) => ({
        heard: p.heard.trim(),
        canonical: p.canonical.trim(),
        note: typeof p.note === 'string' && p.note.trim() ? p.note.trim() : null,
        updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : null,
      }))
      .filter((p) => p.heard && p.canonical);

    return { path: pairsPath, exists: true, sha256, pairs };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        path: pairsPath,
        exists: false,
        sha256: crypto.createHash('sha256').update('', 'utf8').digest('hex'),
        pairs: [],
      };
    }
    throw new Error(`Failed to load confusion pairs from ${pairsPath}: ${err.message}`, {
      cause: err,
    });
  }
}

const learnLocks = new Map();

function withLearnLock(filePath, fn) {
  const key = path.resolve(filePath);
  const prev = learnLocks.get(key) || Promise.resolve();
  const next = prev.then(fn, fn);
  const cleanup = next.finally(() => {
    if (learnLocks.get(key) === cleanup) {
      learnLocks.delete(key);
    }
  });
  learnLocks.set(key, cleanup);
  return next;
}

export async function writeFileAtomic(filePath, content) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmpPath, content, 'utf8');
    await fsp.rename(tmpPath, filePath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

export function validateConfusionPairInput({ heard, canonical, note = '' }) {
  if (typeof heard !== 'string') {
    throw new Error('heard must be a non-empty string');
  }
  const cleanHeard = heard.trim();
  if (!cleanHeard || cleanHeard.length > 200 || /[\0\r\n]/.test(cleanHeard)) {
    throw new Error('heard must be a non-empty single-line string (<= 200 chars)');
  }

  if (typeof canonical !== 'string') {
    throw new Error('canonical must be a non-empty string');
  }
  const cleanCanonical = canonical.trim();
  if (!cleanCanonical || cleanCanonical.length > 200 || /[\0\r\n]/.test(cleanCanonical)) {
    throw new Error('canonical must be a non-empty single-line string (<= 200 chars)');
  }

  let cleanNote = '';
  if (note !== undefined && note !== null) {
    if (typeof note !== 'string') {
      throw new Error('note must be a string');
    }
    if (note.includes('\0')) {
      throw new Error('note contains invalid NUL byte');
    }
    cleanNote = note.trim();
    if (cleanNote.length > 500) {
      throw new Error('note exceeds 500 characters');
    }
  }

  return { heard: cleanHeard, canonical: cleanCanonical, note: cleanNote };
}

export async function learnConfusionPair({
  heard,
  canonical,
  note = '',
  config,
  configPath,
  confusionPairsPath,
  env = process.env,
  homeDir = os.homedir(),
  now = () => Date.now(),
}) {
  const validated = validateConfusionPairInput({ heard, canonical, note });
  const pairsPath = resolveConfusionPairsPath({
    config,
    configPath,
    confusionPairsPath,
    env,
    homeDir,
  });

  return await withLearnLock(pairsPath, async () => {
    let doc = { version: 1, pairs: [] };
    try {
      const rawPairs = await fsp.readFile(pairsPath, 'utf8');
      if (rawPairs.trim()) {
        const existing = JSON.parse(rawPairs);
        if (Array.isArray(existing)) {
          doc = { version: 1, pairs: [...existing] };
        } else if (existing && typeof existing === 'object' && Array.isArray(existing.pairs)) {
          doc = { ...existing, pairs: [...existing.pairs] };
        } else {
          throw new Error('confusion-pairs.json must be an array or { pairs: [] }');
        }
      }
    } catch (err) {
      if (!err || err.code !== 'ENOENT') {
        throw err;
      }
    }

    const entry = {
      heard: validated.heard,
      canonical: validated.canonical,
      ...(validated.note ? { note: validated.note } : {}),
      updatedAt: new Date(now()).toISOString(),
    };

    const heardKey = validated.heard.toLowerCase();
    const idx = doc.pairs.findIndex(
      (p) => p && typeof p.heard === 'string' && p.heard.trim().toLowerCase() === heardKey,
    );
    if (idx >= 0) {
      doc.pairs[idx] = entry;
    } else {
      doc.pairs.push(entry);
    }

    await writeFileAtomic(pairsPath, `${JSON.stringify(doc, null, 2)}\n`);
    return {
      ok: true,
      path: pairsPath,
      pair: entry,
      totalPairs: doc.pairs.length,
    };
  });
}

const MAX_VAULT_NOTES = 500;
const MAX_NOTE_BYTES = 64 * 1024;
const MAX_WORKSPACE_ROOTS = 10;
const MAX_REPOS_PER_ROOT = 20;
const MAX_HEADINGS_PER_REPO = 30;
const VAULT_IDF_MAX_DOC_RATIO = 0.18;

const SKIP_DIR_NAMES = new Set([
  '.git',
  '.obsidian',
  '.trash',
  '.cache',
  'node_modules',
  '_artifacts',
  'dist',
  'build',
  'target',
]);

const GENERIC_VAULT_HEADINGS = new Set([
  'summary',
  'decisions',
  'action items',
  'key topics',
  'related context',
  'notes',
  'transcript',
  'minutes',
  'asides',
  'references',
  'agenda',
  'overview',
  'follow-ups',
  'follow ups',
  'open questions',
  'participants',
  'attendees',
  'untitled',
  'meeting',
  'meetings',
  'daily note',
]);

const GENERIC_VAULT_TAGS = new Set([
  'meeting',
  'meetings',
  'note',
  'notes',
  'daily',
  'todo',
  'work',
  'personal',
]);

const GENERIC_REPO_NAMES = new Set([
  'tmp',
  'temp',
  'src',
  'app',
  'apps',
  'repo',
  'repos',
  'workspace',
  'workspaces',
  'vault',
  'test',
  'tests',
  'work',
  'projects',
  'public',
  'private',
  'code',
  'docs',
]);

const GENERIC_REPO_HEADINGS = new Set([
  'installation',
  'install',
  'usage',
  'license',
  'contributing',
  'overview',
  'getting started',
  'configuration',
  'config',
  'development',
  'testing',
  'tests',
  'table of contents',
  'api',
  'references',
  'changelog',
  'faq',
  'quickstart',
  'quick start',
  'prerequisites',
  'requirements',
  'troubleshooting',
  'architecture',
  'examples',
  'commands',
]);

function normalizePathSet(excludePaths = []) {
  const out = new Set();
  for (const p of Array.isArray(excludePaths) ? excludePaths : []) {
    if (typeof p === 'string' && p.trim()) {
      out.add(path.resolve(p.trim()));
    }
  }
  return out;
}

function isExcludedPath(absPath, excludeSet) {
  if (!excludeSet || excludeSet.size === 0) return false;
  const resolved = path.resolve(absPath);
  for (const ex of excludeSet) {
    if (resolved === ex || resolved.startsWith(`${ex}${path.sep}`)) {
      return true;
    }
  }
  return false;
}

export async function scanVaultNoteFiles(
  vaultDir,
  { excludePaths = [], maxNotes = MAX_VAULT_NOTES } = {},
) {
  if (typeof vaultDir !== 'string' || !vaultDir.trim()) {
    return { vaultDir: '', files: [] };
  }
  const rootAbs = path.resolve(vaultDir.trim());
  const excludeSet = normalizePathSet(excludePaths);
  const files = [];

  async function walk(dirAbs) {
    if (files.length >= maxNotes) return;
    let entries;
    try {
      entries = await fsp.readdir(dirAbs, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (files.length >= maxNotes) break;
      const fullPath = path.join(dirAbs, entry.name);
      if (isExcludedPath(fullPath, excludeSet)) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIR_NAMES.has(entry.name) || entry.name.startsWith('.')) continue;
        await walk(fullPath);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        try {
          const st = await fsp.stat(fullPath);
          files.push({
            absPath: fullPath,
            relPath: path.relative(rootAbs, fullPath).split(path.sep).join('/'),
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        } catch {
          // Ignore unreadable file
        }
      }
    }
  }

  await walk(rootAbs);
  files.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { vaultDir: rootAbs, files };
}

function cleanVaultNoteTitle(relPath) {
  const base = path.basename(relPath, path.extname(relPath)).trim();
  const stripped = base
    .replace(/^\d{4}-\d{2}-\d{2}(?:[\sT_]+\d{4})?\s+/, '')
    .trim();
  if (!stripped) return '';
  const lower = stripped.toLowerCase();
  if (
    GENERIC_VAULT_HEADINGS.has(lower) ||
    lower === 'ready to join?' ||
    lower === 'ready to join' ||
    lower.startsWith('meet - ') ||
    /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i.test(stripped)
  ) {
    return '';
  }
  return stripped;
}

function splitFrontmatterAndBody(rawText) {
  const normalized = String(rawText || '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized };
  }
  const endIdx = normalized.indexOf('\n---', 4);
  if (endIdx === -1) {
    return { frontmatter: {}, body: normalized };
  }
  const yamlText = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 4).replace(/^\n+/, '');
  let frontmatter = {};
  try {
    const parsed = yaml.parse(yamlText);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      frontmatter = parsed;
    }
  } catch {
    frontmatter = {};
  }
  return { frontmatter, body };
}

function toStringArray(val) {
  if (Array.isArray(val)) {
    return val.map((v) => (typeof v === 'string' ? v.trim() : '')).filter(Boolean);
  }
  if (typeof val === 'string' && val.trim()) {
    return val
      .split(/[,;]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function cleanMarkdownHeading(raw) {
  return String(raw || '')
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`~]+/g, '')
    .replace(/\s+#+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractFirstSubstantiveSnippet(body) {
  const lines = String(body || '').split('\n');
  const collected = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (collected.length > 0) break;
      continue;
    }
    if (line.startsWith('#') || line.startsWith('```') || line === '---') {
      if (collected.length > 0) break;
      continue;
    }
    if (/^[-*+]\s*(?:\[\s?[xX]?\s?\]\s*)?$/.test(line)) continue;
    if (/^\[\[.*_artifacts\/.*\]\]$/.test(line)) continue;
    const cleaned = line
      .replace(/^[-*+]\s+(?:\[\s?[xX]?\s?\]\s*)?/, '')
      .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned || cleaned.length < 12) continue;
    collected.push(cleaned);
    if (collected.join(' ').length >= 160) break;
  }
  const text = collected.join(' ').trim();
  if (!text) return '';
  return text.length > 180 ? `${text.slice(0, 177).trimEnd()}...` : text;
}

const TITLE_CASE_MINOR_WORDS = new Set([
  'a',
  'an',
  'the',
  'and',
  'but',
  'or',
  'nor',
  'for',
  'yet',
  'so',
  'at',
  'by',
  'from',
  'in',
  'into',
  'of',
  'on',
  'onto',
  'to',
  'via',
  'with',
  'as',
]);

/**
 * Return true when a multi-word phrase consists solely of common/standard English
 * prose words (e.g. "How it works", "Talk About", "Port Already in Use") rather than
 * acronyms, non-English identifiers, or Title-Case domain proper nouns ("Model Context Protocol",
 * "Atlas Sync", "Raft Consensus").
 */
export function isAllEnglishImplicitPhrase(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!/\s/.test(trimmed)) return false;
  const tokens = trimmed.split(/[^A-Za-z0-9]+/).filter(Boolean);
  if (tokens.length < 2) return false;
  if (!tokens.every((tok) => /^[A-Za-z]+$/.test(tok))) return false;
  if (tokens.some((tok) => tok.length >= 2 && tok === tok.toUpperCase())) {
    return false;
  }

  const allCommonCore = tokens.every((tok) => COMMON_ENGLISH_WORDS.has(tok.toLowerCase()));
  if (allCommonCore) return true;

  const allStandardEnglish = tokens.every(
    (tok) => isCommonEnglishWord(tok) || isStandardEnglishWord(tok),
  );
  if (!allStandardEnglish) return false;

  const rawWords = trimmed.split(/\s+/).filter(Boolean);
  return rawWords.some((w) => {
    const clean = w.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
    return Boolean(clean) && /^[a-z]/.test(clean) && !TITLE_CASE_MINOR_WORDS.has(clean.toLowerCase());
  });
}

function isAcceptableImplicitTerm(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (trimmed.length < 2 || trimmed.length > 80) return false;
  if (/^\d+(?:[.,:/-]\d+)*$/.test(trimmed)) return false;
  const lower = trimmed.toLowerCase();
  if (GENERIC_VAULT_HEADINGS.has(lower)) return false;
  if (isAllEnglishImplicitPhrase(trimmed)) return false;
  if (!/\s/.test(trimmed) && trimmed === lower && isCommonEnglishWord(lower)) {
    return false;
  }
  return /[A-Za-z]/.test(trimmed);
}

function tokenizeSearchText(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((tok) => tok.length >= 2 && !isCommonEnglishWord(tok));
}

async function parseVaultNote(fileInfo) {
  let rawText = '';
  try {
    const rawBuf = await fsp.readFile(fileInfo.absPath);
    rawText = rawBuf.subarray(0, MAX_NOTE_BYTES).toString('utf8');
  } catch {
    return null;
  }

  const { frontmatter, body } = splitFrontmatterAndBody(rawText);
  const title = cleanVaultNoteTitle(fileInfo.relPath);
  const snippet =
    typeof frontmatter.summary === 'string' && frontmatter.summary.trim()
      ? frontmatter.summary.trim()
      : typeof frontmatter.description === 'string' && frontmatter.description.trim()
        ? frontmatter.description.trim()
        : extractFirstSubstantiveSnippet(body);

  const recurringEventId =
    typeof frontmatter.recurring_event_id === 'string' && frontmatter.recurring_event_id.trim()
      ? frontmatter.recurring_event_id.trim()
      : typeof frontmatter.recurringEventId === 'string' && frontmatter.recurringEventId.trim()
        ? frontmatter.recurringEventId.trim()
        : null;

  const noteAttendees = [
    ...toStringArray(frontmatter.attendees),
    ...toStringArray(frontmatter.participants),
  ];

  const terms = [];
  const seenKeys = new Set();
  const pushTerm = (rawTerm) => {
    if (!rawTerm || !isAcceptableImplicitTerm(rawTerm.canonical)) return;
    const k = rawTerm.canonical.toLowerCase();
    if (seenKeys.has(k)) return;
    seenKeys.add(k);
    terms.push({
      ...rawTerm,
      sourceTier: 'broad-implicit',
    });
  };

  if (title) {
    const aliases = toStringArray(frontmatter.aliases).filter(isAcceptableImplicitTerm);
    const isSingleCap = !/\s/.test(title) && /^[A-Z]/.test(title);
    pushTerm({
      canonical: title,
      aliases,
      definition: snippet || null,
      entityType: isSingleCap ? 'brand' : 'term',
    });
  }

  for (const alias of toStringArray(frontmatter.aliases)) {
    pushTerm({
      canonical: alias,
      definition: snippet || (title ? `Alias for ${title}` : null),
      entityType: !/\s/.test(alias) && /^[A-Z]/.test(alias) ? 'brand' : 'term',
    });
  }

  for (const proj of [
    ...toStringArray(frontmatter.project),
    ...toStringArray(frontmatter.projects),
  ]) {
    pushTerm({
      canonical: proj,
      definition: snippet || null,
      entityType: 'brand',
    });
  }

  for (const rawTag of toStringArray(frontmatter.tags)) {
    const cleanTag = rawTag.replace(/^#/, '').trim();
    if (!cleanTag || GENERIC_VAULT_TAGS.has(cleanTag.toLowerCase())) continue;
    pushTerm({
      canonical: cleanTag,
      definition: null,
      entityType: 'term',
    });
  }

  for (const person of noteAttendees) {
    pushTerm({
      canonical: person,
      definition: title ? `Participant in ${title}` : null,
      entityType: 'person',
    });
  }

  const headings = [];
  const headingRe = /^#{1,4}\s+(.+)$/gm;
  let hm;
  while ((hm = headingRe.exec(body)) !== null) {
    const clean = cleanMarkdownHeading(hm[1]);
    if (!clean || GENERIC_VAULT_HEADINGS.has(clean.toLowerCase())) continue;
    headings.push(clean);
    pushTerm({
      canonical: clean,
      definition: headings.length === 1 && snippet ? snippet : null,
      entityType: !/\s/.test(clean) && /^[A-Z][A-Za-z0-9-]+$/.test(clean) ? 'brand' : 'term',
    });
  }

  const wikiRe = /\[\[([^\]\n]+)\]\]/g;
  let wm;
  while ((wm = wikiRe.exec(body)) !== null) {
    const rawTarget = wm[1];
    if (rawTarget.includes('_artifacts/') || rawTarget.includes('#^u')) continue;
    const [targetPart, aliasPart] = rawTarget.split('|');
    const targetNoAnchor = (targetPart || '').split('#')[0].trim();
    const baseName = targetNoAnchor ? path.basename(targetNoAnchor) : '';
    if (baseName) {
      pushTerm({
        canonical: baseName,
        definition: null,
        entityType: !/\s/.test(baseName) && /^[A-Z][A-Za-z0-9-]+$/.test(baseName) ? 'brand' : 'term',
      });
    }
    if (aliasPart && aliasPart.trim() && aliasPart.trim() !== baseName) {
      pushTerm({
        canonical: aliasPart.trim(),
        definition: baseName ? `Linked to ${baseName}` : null,
        entityType: 'term',
      });
    }
  }

  const excerptBody = body
    .replace(/^#{1,6}\s+.*$/gm, '')
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 450);

  return {
    relPath: fileInfo.relPath,
    title,
    snippet,
    recurringEventId,
    attendees: noteAttendees,
    headings,
    excerptBody,
    searchTokens: tokenizeSearchText([title, headings.join(' '), body.slice(0, 4000)].join(' ')),
    terms,
  };
}

function buildSearchQueryTokens({ calendar = null, transcript = null } = {}) {
  const parts = [];
  if (calendar?.title) parts.push(calendar.title);
  if (calendar?.description) parts.push(calendar.description.slice(0, 500));
  if (transcript?.title) parts.push(transcript.title);
  if (Array.isArray(transcript?.utterances)) {
    for (const u of transcript.utterances.slice(0, 40)) {
      if (typeof u?.text === 'string') parts.push(u.text);
    }
  }
  return [...new Set(tokenizeSearchText(parts.join(' ')))].slice(0, 40);
}

function extractNoteBodyIdentifiers(text, noteTitle) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [];
  const re =
    /\b([A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|[A-Z][A-Z0-9]{1,9}|[a-z][A-Z][A-Za-z0-9]{1,20}|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{0,20})\b/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const tok = m[1];
    if (CALENDAR_ACRONYM_STOPWORDS.has(tok.toUpperCase())) continue;
    out.push({
      canonical: tok,
      abbreviation: /^[A-Z0-9-]{2,10}$/.test(tok) ? tok : null,
      definition: noteTitle ? `From matched note ${noteTitle}` : null,
      sourceTier: 'session-implicit',
      entityType: 'brand',
    });
  }
  return out;
}

export async function extractVaultImplicitContext({
  vaultDir,
  excludePaths = [],
  calendar = null,
  transcript = null,
  maxMatchedNotes = 5,
  maxNotes = MAX_VAULT_NOTES,
} = {}) {
  const { files } = await scanVaultNoteFiles(vaultDir, { excludePaths, maxNotes });
  if (files.length === 0) {
    return { broadTerms: [], sessionTerms: [], matchedNotes: [], totalNotes: 0 };
  }

  const parsedNotes = [];
  for (const f of files) {
    const parsed = await parseVaultNote(f);
    if (parsed) parsedNotes.push(parsed);
  }
  const totalNotes = parsedNotes.length;
  if (totalNotes === 0) {
    return { broadTerms: [], sessionTerms: [], matchedNotes: [], totalNotes: 0 };
  }

  // Document frequency across notes for IDF filtering
  const termDocFreq = new Map();
  const tokenDocFreq = new Map();
  let totalSearchLen = 0;
  for (const note of parsedNotes) {
    const seenTerms = new Set(note.terms.map((t) => t.canonical.toLowerCase()));
    for (const k of seenTerms) {
      termDocFreq.set(k, (termDocFreq.get(k) || 0) + 1);
    }
    const seenToks = new Set(note.searchTokens);
    for (const tok of seenToks) {
      tokenDocFreq.set(tok, (tokenDocFreq.get(tok) || 0) + 1);
    }
    totalSearchLen += note.searchTokens.length;
  }

  const isIdfAllowed = (canonical) => {
    const df = termDocFreq.get(canonical.toLowerCase()) || 0;
    if (totalNotes >= 5 && df >= 2 && df / totalNotes > VAULT_IDF_MAX_DOC_RATIO) {
      return false;
    }
    return true;
  };

  // Match top-N prior notes by recurringEventId, attendees, and BM25
  const matchedNotes = [];
  const matchedRelPaths = new Set();
  if (maxMatchedNotes > 0 && (calendar || transcript)) {
    const calRecId =
      typeof calendar?.recurringEventId === 'string' && calendar.recurringEventId.trim()
        ? calendar.recurringEventId.trim()
        : '';
    const attendeeSignals = new Set();
    for (const att of calendar?.attendees || []) {
      if (att?.self) continue;
      if (att?.name) attendeeSignals.add(att.name.trim().toLowerCase());
      if (att?.email) attendeeSignals.add(att.email.trim().toLowerCase());
    }
    for (const spk of transcript?.speakers || []) {
      if (typeof spk === 'string' && spk.trim()) attendeeSignals.add(spk.trim().toLowerCase());
    }

    const queryTokens = buildSearchQueryTokens({ calendar, transcript });
    const avgDl = Math.max(1, totalSearchLen / totalNotes);
    const k1 = 1.2;
    const b = 0.75;

    const scored = [];
    for (const note of parsedNotes) {
      let score = 0;
      const reasons = [];

      if (calRecId && note.recurringEventId && note.recurringEventId === calRecId) {
        score += 10;
        reasons.push('recurringEventId');
      }

      const noteAttLower = new Set(note.attendees.map((a) => a.toLowerCase()));
      let sharedAtt = 0;
      for (const sig of attendeeSignals) {
        if (noteAttLower.has(sig) || (sig.length >= 4 && note.excerptBody.toLowerCase().includes(sig))) {
          sharedAtt += 1;
        }
      }
      if (sharedAtt > 0) {
        score += sharedAtt * 3;
        reasons.push('attendees');
      }

      if (queryTokens.length > 0 && note.searchTokens.length > 0) {
        const tfMap = new Map();
        for (const tok of note.searchTokens) {
          tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
        }
        let bm25 = 0;
        let matchedToks = 0;
        const dl = note.searchTokens.length;
        for (const q of queryTokens) {
          const tf = tfMap.get(q) || 0;
          if (tf === 0) continue;
          matchedToks += 1;
          const df = tokenDocFreq.get(q) || 0;
          const idf = Math.log(1 + (totalNotes - df + 0.5) / (df + 0.5));
          bm25 += idf * ((tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * dl) / avgDl)));
        }
        if (bm25 > 0 && matchedToks > 0) {
          score += bm25;
          reasons.push('bm25');
        }
      }

      if (score > 0 && reasons.length > 0) {
        scored.push({ note, score, reasons });
      }
    }

    scored.sort((x, y) => y.score - x.score || x.note.relPath.localeCompare(y.note.relPath));
    for (const item of scored.slice(0, maxMatchedNotes)) {
      matchedRelPaths.add(item.note.relPath);
      matchedNotes.push({
        relPath: item.note.relPath,
        title: item.note.title || item.note.relPath,
        score: Number(item.score.toFixed(3)),
        matchReasons: item.reasons,
        excerpt: item.note.excerptBody || item.note.snippet || '',
      });
    }
  }

  const broadTerms = [];
  const sessionTerms = [];
  for (const note of parsedNotes) {
    const isMatched = matchedRelPaths.has(note.relPath);
    for (const t of note.terms) {
      if (!isIdfAllowed(t.canonical)) continue;
      if (isMatched) {
        sessionTerms.push({ ...t, sourceTier: 'session-implicit' });
      } else {
        broadTerms.push({ ...t, sourceTier: 'broad-implicit' });
      }
    }
    if (isMatched && note.excerptBody) {
      for (const idTerm of extractNoteBodyIdentifiers(note.excerptBody, note.title)) {
        sessionTerms.push(idTerm);
      }
    }
  }

  return {
    broadTerms: mergeGlossaryTerms([broadTerms]),
    sessionTerms: mergeGlossaryTerms([sessionTerms]),
    matchedNotes,
    totalNotes,
  };
}

async function discoverWorkspaceRepos(workspaceRoots = []) {
  const repos = [];
  const seenDirs = new Set();

  const addIfRepo = async (dirAbs) => {
    let real = dirAbs;
    try {
      real = await fsp.realpath(dirAbs);
    } catch {
      return false;
    }
    if (seenDirs.has(real)) return true;

    let entries;
    try {
      entries = await fsp.readdir(real, { withFileTypes: true });
    } catch {
      return false;
    }

    const names = new Map(entries.map((e) => [e.name.toLowerCase(), e.name]));
    const manifestMarkers = ['package.json', 'cargo.toml', 'pyproject.toml', 'go.mod'];
    const docMarkers = ['readme.md', 'readme', 'glossary.md'];
    const hasGit = names.has('.git');
    const foundManifests = manifestMarkers.filter((m) => names.has(m)).map((m) => names.get(m));
    const foundDocs = docMarkers.filter((d) => names.has(d)).map((d) => names.get(d));

    // Also check docs/GLOSSARY.md
    if (names.has('docs')) {
      try {
        await fsp.access(path.join(real, names.get('docs'), 'GLOSSARY.md'));
        foundDocs.push(path.join(names.get('docs'), 'GLOSSARY.md'));
      } catch {
        // Optional
      }
    }

    if (!hasGit && foundManifests.length === 0 && foundDocs.length === 0) {
      return false;
    }

    seenDirs.add(real);
    const filesToStat = [...foundManifests, ...foundDocs];
    if (hasGit) {
      filesToStat.push('.git/HEAD', '.git/logs/HEAD');
    }

    const stats = [];
    for (const rel of filesToStat) {
      try {
        const st = await fsp.stat(path.join(real, rel));
        stats.push({ rel, size: st.size, mtimeMs: st.mtimeMs });
      } catch {
        // Optional file
      }
    }

    repos.push({
      dir: real,
      folderName: path.basename(real),
      hasGit,
      manifests: foundManifests,
      docs: foundDocs,
      stats,
    });
    return true;
  };

  for (const rawRoot of (Array.isArray(workspaceRoots) ? workspaceRoots : []).slice(0, MAX_WORKSPACE_ROOTS)) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const absRoot = path.resolve(rawRoot.trim());
    const isSelfRepo = await addIfRepo(absRoot);
    if (!isSelfRepo) {
      try {
        const children = await fsp.readdir(absRoot, { withFileTypes: true });
        children.sort((a, b) => a.name.localeCompare(b.name));
        let count = 0;
        for (const child of children) {
          if (count >= MAX_REPOS_PER_ROOT) break;
          if (!child.isDirectory() || child.name.startsWith('.') || SKIP_DIR_NAMES.has(child.name)) {
            continue;
          }
          count += 1;
          await addIfRepo(path.join(absRoot, child.name));
        }
      } catch {
        // Missing/unreadable root is non-fatal
      }
    }
  }

  return repos;
}

export async function fingerprintWorkspaceRoots(workspaceRoots = []) {
  const repos = await discoverWorkspaceRepos(workspaceRoots);
  const hash = crypto.createHash('sha256');
  for (const repo of repos) {
    hash.update(`repo:${repo.dir}\n`);
    for (const st of repo.stats) {
      hash.update(`  ${st.rel}:${st.size}:${st.mtimeMs}\n`);
    }
  }
  return {
    repos,
    fingerprintHash: hash.digest('hex'),
  };
}

function parseTomlPackageMeta(text, sectionNames) {
  const lines = String(text || '').split(/\r?\n/);
  let inSection = false;
  let name = '';
  let description = '';
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const secMatch = /^\[([^\]]+)\]/.exec(line);
    if (secMatch) {
      inSection = sectionNames.includes(secMatch[1].trim());
      continue;
    }
    if (!inSection) continue;
    const kv = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(line);
    if (!kv) continue;
    const val = (kv[2] ?? kv[3] ?? '').trim();
    if (kv[1] === 'name' && !name) name = val;
    if (kv[1] === 'description' && !description) description = val;
  }
  return { name, description };
}

function normalizePackageName(rawName) {
  if (typeof rawName !== 'string') return '';
  let clean = rawName.trim();
  if (clean.startsWith('@') && clean.includes('/')) {
    clean = clean.slice(clean.indexOf('/') + 1);
  }
  return clean;
}

export async function extractWorkspaceTerms(workspaceRoots = [], { env = process.env, repos: prediscoveredRepos = null } = {}) {
  const repos = Array.isArray(prediscoveredRepos)
    ? prediscoveredRepos
    : await discoverWorkspaceRepos(workspaceRoots);
  if (repos.length === 0) return [];

  const collected = [];
  const addWsTerm = (term) => {
    if (!term || !isAcceptableImplicitTerm(term.canonical)) return;
    collected.push({
      ...term,
      sourceTier: 'broad-implicit',
    });
  };

  for (const repo of repos) {
    if (repo.folderName && !GENERIC_REPO_NAMES.has(repo.folderName.toLowerCase())) {
      addWsTerm({
        canonical: repo.folderName,
        definition: null,
        entityType: 'brand',
      });
    }

    for (const manifest of repo.manifests) {
      const fullPath = path.join(repo.dir, manifest);
      let raw = '';
      try {
        raw = await fsp.readFile(fullPath, 'utf8');
      } catch {
        continue;
      }
      const lower = manifest.toLowerCase();
      if (lower === 'package.json') {
        try {
          const pkg = JSON.parse(raw);
          const pkgName = normalizePackageName(pkg?.name);
          const desc = typeof pkg?.description === 'string' ? pkg.description.trim().slice(0, 140) : null;
          if (pkgName && !GENERIC_REPO_NAMES.has(pkgName.toLowerCase())) {
            addWsTerm({ canonical: pkgName, definition: desc || null, entityType: 'brand' });
          }
        } catch {
          // Ignore malformed package.json
        }
      } else if (lower === 'cargo.toml') {
        const meta = parseTomlPackageMeta(raw, ['package']);
        if (meta.name) {
          addWsTerm({
            canonical: meta.name,
            definition: meta.description ? meta.description.slice(0, 140) : null,
            entityType: 'brand',
          });
        }
      } else if (lower === 'pyproject.toml') {
        const meta = parseTomlPackageMeta(raw, ['project', 'tool.poetry']);
        if (meta.name) {
          addWsTerm({
            canonical: meta.name,
            definition: meta.description ? meta.description.slice(0, 140) : null,
            entityType: 'brand',
          });
        }
      } else if (lower === 'go.mod') {
        const modMatch = /^module\s+(\S+)/m.exec(raw);
        if (modMatch) {
          const parts = modMatch[1].split('/').filter(Boolean);
          const last = parts[parts.length - 1];
          const modName = /^v\d+$/.test(last || '') && parts.length >= 2 ? parts[parts.length - 2] : last;
          if (modName && !GENERIC_REPO_NAMES.has(modName.toLowerCase())) {
            addWsTerm({ canonical: modName, definition: null, entityType: 'brand' });
          }
        }
      }
    }

    for (const docRel of repo.docs) {
      const fullPath = path.join(repo.dir, docRel);
      let raw = '';
      try {
        const buf = await fsp.readFile(fullPath);
        raw = buf.subarray(0, MAX_NOTE_BYTES).toString('utf8');
      } catch {
        continue;
      }

      let headingCount = 0;
      const headingRe = /^#{1,3}\s+(.+)$/gm;
      let hm;
      while ((hm = headingRe.exec(raw)) !== null && headingCount < MAX_HEADINGS_PER_REPO) {
        const clean = cleanMarkdownHeading(hm[1]);
        if (!clean || GENERIC_REPO_HEADINGS.has(clean.toLowerCase())) continue;
        headingCount += 1;
        addWsTerm({
          canonical: clean,
          definition: null,
          entityType: !/\s/.test(clean) && /^[A-Z][A-Za-z0-9-]+$/.test(clean) ? 'brand' : 'term',
        });
      }

      if (docRel.toLowerCase().endsWith('glossary.md')) {
        const defRe = /^[-*]\s+\*\*([^*]+)\*\*\s*(?:[:—–-]\s*(.+))?$/gm;
        let dm;
        while ((dm = defRe.exec(raw)) !== null) {
          const term = dm[1].trim();
          const def = dm[2]?.trim() || null;
          addWsTerm({
            canonical: term,
            definition: def ? def.slice(0, 160) : null,
            entityType: 'term',
          });
        }
      }
    }

    if (repo.hasGit) {
      try {
        const { stdout: branchOut } = await execFileAsync(
          'git',
          ['-C', repo.dir, 'rev-parse', '--abbrev-ref', 'HEAD'],
          { timeout: 2000, maxBuffer: 64 * 1024, env },
        );
        const branch = branchOut.trim();
        if (branch && branch !== 'HEAD') {
          for (const seg of branch.split('/')) {
            const cleanSeg = seg.trim();
            if (
              !cleanSeg ||
              ['main', 'master', 'dev', 'feat', 'feature', 'fix', 'chore', 'wip', 'release'].includes(
                cleanSeg.toLowerCase(),
              )
            ) {
              continue;
            }
            if (isAcceptableImplicitTerm(cleanSeg)) {
              addWsTerm({ canonical: cleanSeg, definition: null, entityType: 'term' });
            }
          }
        }
      } catch {
        // Non-fatal git branch lookup
      }

      try {
        const { stdout: logOut } = await execFileAsync(
          'git',
          ['-C', repo.dir, 'log', '-n', '15', '--format=%s'],
          { timeout: 2000, maxBuffer: 128 * 1024, env },
        );
        const idRe =
          /\b([A-Z][A-Z0-9]{1,10}-\d+|[A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|[A-Z][A-Z0-9]{1,9}|[a-z][A-Z][A-Za-z0-9]{1,20}|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{0,20})\b/g;
        let lm;
        while ((lm = idRe.exec(logOut)) !== null) {
          const tok = lm[1];
          if (CALENDAR_ACRONYM_STOPWORDS.has(tok.toUpperCase())) continue;
          addWsTerm({
            canonical: tok,
            abbreviation: /^[A-Z0-9-]{2,10}$/.test(tok) ? tok : null,
            definition: null,
            entityType: 'term',
          });
        }
      } catch {
        // Non-fatal git log lookup
      }
    }
  }

  return mergeGlossaryTerms([collected]);
}

export function extractDocumentTerms(text, { title = '', maxTerms = 40 } = {}) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const collected = [];
  const seen = new Set();
  const push = (entry) => {
    if (collected.length >= maxTerms) return;
    if (!entry || !isAcceptableImplicitTerm(entry.canonical)) return;
    const key = entry.canonical.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    collected.push({
      ...entry,
      sourceTier: 'session-implicit',
    });
  };

  if (title && isAcceptableImplicitTerm(title)) {
    const snippet = extractFirstSubstantiveSnippet(text);
    push({
      canonical: title.trim(),
      definition: snippet || null,
      entityType: 'brand',
    });
  }

  const defLineRe = /^[-*]?\s*(?:\*\*([^*\n]+)\*\*|([A-Z][A-Za-z0-9-]{1,30}))\s*[:—–-]\s+([^\n]{12,180})$/gm;
  let dm;
  while ((dm = defLineRe.exec(text)) !== null) {
    const term = (dm[1] || dm[2] || '').trim();
    const def = dm[3].trim();
    if (term && def) {
      push({
        canonical: term,
        definition: def,
        entityType: /^[A-Z]/.test(term) ? 'brand' : 'term',
      });
    }
  }

  const idRe =
    /\b([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|[A-Z][A-Z0-9]{1,9}|[a-z][A-Z][A-Za-z0-9]{1,20}|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{0,20})\b/g;
  const stripped = text.replace(/https?:\/\/\S+/gi, ' ');
  let m;
  while ((m = idRe.exec(stripped)) !== null) {
    const tok = m[1];
    if (CALENDAR_ACRONYM_STOPWORDS.has(tok.toUpperCase())) continue;
    if (tok.includes('-') && tok === tok.toLowerCase()) {
      const segs = tok.split('-').filter(Boolean);
      if (segs.length > 0 && segs.every((s) => COMMON_ENGLISH_WORDS.has(s))) continue;
    }
    push({
      canonical: tok,
      abbreviation: /^[A-Z0-9-]{2,10}$/.test(tok) ? tok : null,
      definition: title ? `From attached document "${title}"` : null,
      entityType: 'term',
    });
  }

  return collected;
}

const CONFLUENCE_ACRONYM_STOPWORDS = new Set([
  ...CALENDAR_ACRONYM_STOPWORDS,
  'TBD',
  'WIP',
  'FAQ',
  'TODO',
  'NA',
  'HTML',
  'CSS',
]);

const CONFLUENCE_QUERY_STOPWORDS = new Set([
  'meet',
  'meeting',
  'sync',
  'weekly',
  'daily',
  'standup',
  'review',
  'notes',
  'untitled',
  'call',
  'team',
  'chat',
]);

function stripConfluenceMarkup(text) {
  return decodeXmlEntities(String(text || ''))
    .replace(/@@@hl@@@|@@@endhl@@@/g, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function sanitizeCqlToken(tok) {
  return String(tok || '')
    .replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '')
    .replace(/[^A-Za-z0-9'-]/g, '')
    .trim();
}

function isDistinctiveQueryToken(tok) {
  if (!tok || tok.length < 2 || tok.length > 40) return false;
  const lower = tok.toLowerCase();
  if (CONFLUENCE_QUERY_STOPWORDS.has(lower)) return false;
  if (COMMON_ENGLISH_WORDS.has(lower)) return false;
  if (tok.includes("'")) return false;
  if (CONFLUENCE_ACRONYM_STOPWORDS.has(tok.toUpperCase())) return false;
  if (/^\d+$/.test(tok)) return false;
  if (/^[A-Z0-9-]{2,10}$/.test(tok) && /[A-Z]/.test(tok)) return true;
  if (/[a-z][A-Z]|[A-Z][A-Za-z0-9]*-[A-Za-z0-9]+/.test(tok)) return true;
  return tok.length >= 4 && !isCommonEnglishWord(lower) && !isStandardEnglishWord(lower);
}

export function buildConfluenceCql({
  calendar = null,
  transcript = null,
  customCql = '',
  maxTokens = 8,
} = {}) {
  if (typeof customCql === 'string' && customCql.trim()) {
    return customCql.trim();
  }

  const scoreByKey = new Map();
  const addTokensFromText = (text, baseWeight) => {
    if (typeof text !== 'string' || !text.trim()) return;
    const stripped = text.replace(/https?:\/\/\S+/gi, ' ');
    for (const raw of stripped.split(/[^A-Za-z0-9'-]+/)) {
      const tok = sanitizeCqlToken(raw);
      if (!isDistinctiveQueryToken(tok)) continue;
      const key = tok.toLowerCase();
      const isAcronymOrId =
        (/^[A-Z0-9-]{2,10}$/.test(tok) && /[A-Z]/.test(tok)) ||
        /[a-z][A-Z]|-/.test(tok);
      const weight = baseWeight + (isAcronymOrId ? 4 : 0);
      const prev = scoreByKey.get(key);
      if (!prev) {
        scoreByKey.set(key, { token: tok, score: weight });
      } else {
        prev.score += weight;
        if (/[A-Z]/.test(tok) && prev.token === prev.token.toLowerCase()) {
          prev.token = tok;
        }
      }
    }
  };

  if (calendar?.title) addTokensFromText(calendar.title, 6);
  if (calendar?.description) addTokensFromText(calendar.description.slice(0, 400), 3);
  if (transcript?.title && !/^Meet\s*-\s*/i.test(transcript.title)) {
    addTokensFromText(transcript.title, 4);
  }
  if (Array.isArray(transcript?.utterances)) {
    for (const u of transcript.utterances.slice(0, 120)) {
      if (typeof u?.text === 'string') addTokensFromText(u.text, 1);
    }
  }

  const topTokens = Array.from(scoreByKey.values())
    .toSorted((a, b) => b.score - a.score || a.token.localeCompare(b.token))
    .slice(0, Math.max(1, maxTokens))
    .map((entry) => entry.token);

  if (topTokens.length === 0) return '';
  const calTokenSet = new Set();
  if (calendar?.title) {
    for (const raw of calendar.title.split(/[^A-Za-z0-9'-]+/)) {
      const tok = sanitizeCqlToken(raw);
      if (isDistinctiveQueryToken(tok)) calTokenSet.add(tok.toLowerCase());
    }
  }
  const clauses = [
    'title ~ "Glossary"',
    'title ~ "Acronym"',
    'title ~ "Acronyms"',
    ...topTokens.map((t) =>
      calTokenSet.has(t.toLowerCase()) ? `(title ~ "${t}" OR text ~ "${t}")` : `title ~ "${t}"`,
    ),
  ];
  return `type = page AND (${clauses.join(' OR ')}) ORDER BY lastmodified DESC`;
}

export function extractConfluenceTermsFromResults(
  results = [],
  { maxPages = 15, maxTerms = 50 } = {},
) {
  if (!Array.isArray(results) || results.length === 0) return [];
  const collected = [];
  const seen = new Set();

  const pushTerm = (entry) => {
    if (collected.length >= maxTerms) return;
    if (!entry || !isAcceptableImplicitTerm(entry.canonical)) return;
    const key = entry.canonical.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    collected.push({
      ...entry,
      sourceTier: 'session-implicit',
    });
  };

  const idRe =
    /\b([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|[A-Z][A-Z0-9]{1,9}|[a-z][A-Z][A-Za-z0-9]{1,20}|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{0,20})\b/g;
  const parenAcronymRe =
    /\b([A-Z][A-Za-z0-9]+(?:\s+[A-Z][A-Za-z0-9]+){1,4})\s*\(([A-Z][A-Z0-9-]{1,9})\)/g;

  for (const item of results.slice(0, maxPages)) {
    if (!item || typeof item !== 'object') continue;
    const cleanTitle = stripConfluenceMarkup(item.title ?? item.content?.title ?? '');
    const cleanExcerpt = stripConfluenceMarkup(item.excerpt ?? '');
    if (!cleanTitle && !cleanExcerpt) continue;

    const defText =
      cleanExcerpt && cleanExcerpt.length >= 12
        ? `${cleanTitle ? `Confluence "${cleanTitle}": ` : 'Confluence: '}${cleanExcerpt.slice(0, 150)}`
        : cleanTitle
          ? `From Confluence page "${cleanTitle}"`
          : null;

    if (cleanTitle && isAcceptableImplicitTerm(cleanTitle)) {
      const isSingleCap = !/\s/.test(cleanTitle) && /^[A-Z]/.test(cleanTitle);
      pushTerm({
        canonical: cleanTitle,
        abbreviation: /^[A-Z0-9-]{2,10}$/.test(cleanTitle) ? cleanTitle : null,
        definition: defText,
        entityType: isSingleCap ? 'brand' : 'term',
      });
    }

    const combined = [cleanTitle, cleanExcerpt].filter(Boolean).join(' — ');
    const stripped = combined.replace(/https?:\/\/\S+/gi, ' ');

    parenAcronymRe.lastIndex = 0;
    let pm;
    while ((pm = parenAcronymRe.exec(stripped)) !== null) {
      const fullName = pm[1].trim();
      const abbr = pm[2].trim();
      if (CONFLUENCE_ACRONYM_STOPWORDS.has(abbr.toUpperCase())) continue;
      if (isAcceptableImplicitTerm(fullName)) {
        pushTerm({
          canonical: fullName,
          abbreviation: abbr,
          definition: defText,
          entityType: 'term',
        });
      }
    }

    idRe.lastIndex = 0;
    let m;
    while ((m = idRe.exec(stripped)) !== null) {
      const tok = m[1];
      const tokLower = tok.toLowerCase();
      if (CONFLUENCE_ACRONYM_STOPWORDS.has(tok.toUpperCase())) continue;
      if (COMMON_ENGLISH_WORDS.has(tokLower)) continue;
      if (tok === tok.toUpperCase() && tok.length >= 4 && isCommonEnglishWord(tokLower)) continue;
      if (tok.includes('-') && tok === tokLower) {
        const segs = tok.split('-').filter(Boolean);
        if (segs.length > 0 && segs.every((s) => COMMON_ENGLISH_WORDS.has(s))) continue;
      }
      pushTerm({
        canonical: tok,
        abbreviation: /^[A-Z0-9-]{2,10}$/.test(tok) ? tok : null,
        definition: defText,
        entityType: /^[A-Z0-9-]{2,10}$/.test(tok) ? 'brand' : 'term',
      });
    }
  }

  return collected;
}

/**
 * Fetch implicit session terms from Confluence REST CQL search (`GET <CONFLUENCE_URL>/rest/api/search?cql=...`).
 * Opt-in and strictly non-fatal: returns `{ terms: [], matchedPages: [] }` on missing credentials,
 * network failures, timeouts, or non-200 HTTP responses without ever leaking secrets.
 */
export async function fetchConfluenceImplicitTerms({
  calendar = null,
  transcript = null,
  confluenceConfig = {},
  env = process.env,
  fetchImpl = globalThis.fetch,
} = {}) {
  if (!confluenceConfig || confluenceConfig.enabled !== true) {
    return { ok: false, skipped: true, reason: 'disabled', terms: [], matchedPages: [] };
  }
  if (typeof fetchImpl !== 'function') {
    return { ok: false, skipped: true, reason: 'fetch_unavailable', terms: [], matchedPages: [] };
  }

  const urlEnv =
    typeof confluenceConfig.urlEnv === 'string' && confluenceConfig.urlEnv.trim()
      ? confluenceConfig.urlEnv.trim()
      : 'CONFLUENCE_URL';
  const usernameEnv =
    typeof confluenceConfig.usernameEnv === 'string' && confluenceConfig.usernameEnv.trim()
      ? confluenceConfig.usernameEnv.trim()
      : 'CONFLUENCE_USERNAME';
  const tokenEnv =
    typeof confluenceConfig.tokenEnv === 'string' && confluenceConfig.tokenEnv.trim()
      ? confluenceConfig.tokenEnv.trim()
      : 'CONFLUENCE_API_TOKEN';
  const timeoutMs =
    typeof confluenceConfig.timeoutMs === 'number' &&
    Number.isFinite(confluenceConfig.timeoutMs) &&
    confluenceConfig.timeoutMs > 0
      ? Math.floor(confluenceConfig.timeoutMs)
      : 4000;
  const limit =
    typeof confluenceConfig.limit === 'number' &&
    Number.isInteger(confluenceConfig.limit) &&
    confluenceConfig.limit > 0
      ? Math.min(25, confluenceConfig.limit)
      : 10;

  const baseUrl = typeof env?.[urlEnv] === 'string' ? env[urlEnv].trim() : '';
  const username = typeof env?.[usernameEnv] === 'string' ? env[usernameEnv].trim() : '';
  const token = typeof env?.[tokenEnv] === 'string' ? env[tokenEnv].trim() : '';

  if (!baseUrl || !token) {
    return { ok: false, skipped: true, reason: 'missing_credentials', terms: [], matchedPages: [] };
  }

  let parsedBase;
  try {
    parsedBase = new URL(baseUrl);
  } catch {
    return { ok: false, skipped: true, reason: 'invalid_url', terms: [], matchedPages: [] };
  }
  if (parsedBase.protocol !== 'http:' && parsedBase.protocol !== 'https:') {
    return { ok: false, skipped: true, reason: 'invalid_url', terms: [], matchedPages: [] };
  }

  const cql = buildConfluenceCql({
    calendar,
    transcript,
    customCql: confluenceConfig.cql || '',
  });
  if (!cql) {
    return { ok: false, skipped: true, reason: 'no_query_tokens', terms: [], matchedPages: [] };
  }

  const searchUrl = `${baseUrl.replace(/\/+$/, '')}/rest/api/search?cql=${encodeURIComponent(cql)}&limit=${limit}`;
  const authHeader = username
    ? `Basic ${Buffer.from(`${username}:${token}`, 'utf8').toString('base64')}`
    : `Bearer ${token}`;

  try {
    const res = await fetchImpl(searchUrl, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: authHeader,
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res || !res.ok) {
      return {
        ok: false,
        skipped: false,
        reason: `http_${res ? res.status : 'unknown'}`,
        terms: [],
        matchedPages: [],
      };
    }

    const payload = await res.json();
    const results = Array.isArray(payload?.results) ? payload.results : [];
    const terms = extractConfluenceTermsFromResults(results, { maxPages: limit });
    const matchedPages = results.slice(0, limit).map((item) => ({
      title: stripConfluenceMarkup(item?.title ?? item?.content?.title ?? ''),
      excerpt: stripConfluenceMarkup(item?.excerpt ?? '').slice(0, 200),
    }));

    return {
      ok: true,
      skipped: false,
      reason: null,
      terms,
      matchedPages,
    };
  } catch {
    return { ok: false, skipped: false, reason: 'fetch_error', terms: [], matchedPages: [] };
  }
}

/**
 * Fingerprints all dictionary inputs + confusion pairs BEFORE loading/parsing file
 * bodies where possible, enabling fast disk index cache hits.
 */
export async function fingerprintGlossaryInputs({
  sources = [],
  calendar = null,
  transcript = null,
  confusionPairsInfo,
  vaultDir = '',
  excludeNotePaths = [],
  workspaceRoots = [],
  relatedCalendarTerms = [],
  attachedDocs = [],
  confluenceTerms = [],
  homeDir = os.homedir(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  engineVersion = 'glossary-index-v5',
}) {
  const hash = crypto.createHash('sha256');
  hash.update(`${engineVersion}\n`);
  hash.update(`confusion:${confusionPairsInfo.path}:${confusionPairsInfo.sha256}\n`);

  const preloadedCommandResults = new Map();
  const resolvedSources = [];

  for (let i = 0; i < sources.length; i += 1) {
    const src = sources[i];
    if (!src || typeof src !== 'object') continue;
    const type = typeof src.type === 'string' ? src.type.trim().toLowerCase() : 'auto';

    if (type === 'command') {
      const cmdRes = await runCommandSource(src, { env });
      preloadedCommandResults.set(i, cmdRes.terms);
      hash.update(
        `cmd:${src.command}:${JSON.stringify(src.args || [])}:${cmdRes.contentSha}\n`,
      );
      resolvedSources.push({ index: i, type, descriptor: src });
    } else if (type === 'confluence') {
      const confRes = await fetchConfluenceImplicitTerms({
        calendar,
        transcript,
        confluenceConfig: { ...src, enabled: src.enabled !== false },
        env,
        fetchImpl,
      });
      preloadedCommandResults.set(i, confRes.terms);
      hash.update(`confluence:${JSON.stringify(confRes.terms)}\n`);
      resolvedSources.push({ index: i, type, descriptor: src });
    } else if (type === 'inline') {
      const terms = Array.isArray(src.terms) ? src.terms : parseDictionaryText(src.content || '', src.format || 'auto');
      preloadedCommandResults.set(i, terms);
      hash.update(`inline:${JSON.stringify(terms)}\n`);
      resolvedSources.push({ index: i, type, descriptor: src });
    } else if (typeof src.path === 'string' && src.path.trim()) {
      const absPath = expandHomePath(src.path, homeDir);
      const st = await fsp.stat(absPath);
      hash.update(`file:${type}:${absPath}:${st.size}:${st.mtimeMs}\n`);
      resolvedSources.push({
        index: i,
        type,
        path: absPath,
        format: inferFileFormat(absPath, type === 'auto' ? src.format : type),
        descriptor: src,
      });
    }
  }

  let vaultScan = null;
  if (typeof vaultDir === 'string' && vaultDir.trim()) {
    vaultScan = await scanVaultNoteFiles(vaultDir, { excludePaths: excludeNotePaths });
    hash.update(`vaultDir:${vaultScan.vaultDir}\n`);
    for (const f of vaultScan.files) {
      hash.update(`  vault:${f.relPath}:${f.size}:${f.mtimeMs}\n`);
    }
  }

  let workspaceScan = null;
  if (Array.isArray(workspaceRoots) && workspaceRoots.length > 0) {
    workspaceScan = await fingerprintWorkspaceRoots(workspaceRoots);
    hash.update(`workspace:${workspaceScan.fingerprintHash}\n`);
  }

  const baseSourceHash = hash.digest('hex');

  const hasDynamicOverlay =
    Boolean(calendar) ||
    (Array.isArray(relatedCalendarTerms) && relatedCalendarTerms.length > 0) ||
    (Array.isArray(attachedDocs) && attachedDocs.length > 0) ||
    (Array.isArray(confluenceTerms) && confluenceTerms.length > 0);
  const sourceHash = hasDynamicOverlay
    ? crypto
        .createHash('sha256')
        .update(
          `${baseSourceHash}\ncalendar:${JSON.stringify(calendar || null)}\nrelated:${JSON.stringify(relatedCalendarTerms || [])}\ndocs:${JSON.stringify(attachedDocs || [])}\nconfluence:${JSON.stringify(confluenceTerms || [])}\n`,
        )
        .digest('hex')
    : baseSourceHash;

  return {
    baseSourceHash,
    sourceHash,
    resolvedSources,
    preloadedCommandResults,
    vaultScan,
    workspaceScan,
  };
}

export async function loadAllGlossaryTerms({
  resolvedSources,
  preloadedCommandResults,
  calendar = null,
  confusionPairs = [],
  vaultTerms = [],
  workspaceTerms = [],
  relatedCalendarTerms = [],
  attachedDocTerms = [],
}) {
  const termGroups = [];

  if (Array.isArray(vaultTerms) && vaultTerms.length > 0) {
    termGroups.push(vaultTerms);
  }
  if (Array.isArray(workspaceTerms) && workspaceTerms.length > 0) {
    termGroups.push(workspaceTerms);
  }
  if (Array.isArray(relatedCalendarTerms) && relatedCalendarTerms.length > 0) {
    termGroups.push(relatedCalendarTerms);
  }
  if (Array.isArray(attachedDocTerms) && attachedDocTerms.length > 0) {
    termGroups.push(attachedDocTerms);
  }

  for (const src of resolvedSources) {
    if (preloadedCommandResults.has(src.index)) {
      termGroups.push(preloadedCommandResults.get(src.index));
    } else if (src.path) {
      const raw = await fsp.readFile(src.path, 'utf8');
      termGroups.push(parseDictionaryText(raw, src.format));
    }
  }

  if (calendar) {
    termGroups.push(extractCalendarTerms(calendar));
  }

  if (Array.isArray(confusionPairs) && confusionPairs.length > 0) {
    termGroups.push(
      confusionPairs.map((p) => ({
        canonical: p.canonical,
        definition: p.note || null,
      })),
    );
  }

  return mergeGlossaryTerms(termGroups);
}
