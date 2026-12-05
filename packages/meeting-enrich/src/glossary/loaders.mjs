import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

import { expandHomePath, resolveEnrichConfigPath } from '../config.mjs';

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

  return {
    canonical,
    abbreviation,
    definition,
    aliases,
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
      const key = entry.canonical.toLowerCase();
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, {
          canonical: entry.canonical,
          abbreviation: entry.abbreviation,
          definition: entry.definition,
          aliases: [...new Set(entry.aliases)],
        });
      } else {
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

/**
 * Fingerprints all dictionary inputs + confusion pairs BEFORE loading/parsing file
 * bodies where possible, enabling fast disk index cache hits.
 */
export async function fingerprintGlossaryInputs({
  sources = [],
  calendar = null,
  confusionPairsInfo,
  homeDir = os.homedir(),
  env = process.env,
  engineVersion = 'glossary-index-v4',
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

  const baseSourceHash = hash.digest('hex');
  const sourceHash = calendar
    ? crypto
        .createHash('sha256')
        .update(`${baseSourceHash}\ncalendar:${JSON.stringify(calendar)}\n`)
        .digest('hex')
    : baseSourceHash;

  return {
    baseSourceHash,
    sourceHash,
    resolvedSources,
    preloadedCommandResults,
  };
}

export async function loadAllGlossaryTerms({
  resolvedSources,
  preloadedCommandResults,
  calendar = null,
  confusionPairs = [],
}) {
  const termGroups = [];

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
