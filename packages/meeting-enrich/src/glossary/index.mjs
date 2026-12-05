import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { loadEnrichConfig } from '../config.mjs';
import { normalizeTranscriptInput } from '../input.mjs';
import { GlossaryV1Schema } from '../schemas/glossary.mjs';
import {
  ENTITY_TYPE_RANK,
  SOURCE_TIER_RANK,
  extractCalendarTerms,
  extractDocumentTerms,
  extractVaultImplicitContext,
  extractWorkspaceTerms,
  fetchConfluenceImplicitTerms,
  fingerprintGlossaryInputs,
  isAllEnglishImplicitPhrase,
  learnConfusionPair,
  loadAllGlossaryTerms,
  loadConfusionPairs,
  mergeGlossaryTerms,
  resolveConfusionPairsPath,
  writeFileAtomic,
} from './loaders.mjs';
import {
  COMMON_ENGLISH_WORDS,
  expandInitialism,
  expandTermVariants,
  isCommonEnglishWord,
  isStandardEnglishWord,
  splitCompoundSegments,
  textToArpabet,
} from './phonetics.mjs';
import {
  computeIdfMap,
  cosineSimilarity,
  packVectorBase64,
  panphonSimilarity,
  projectPhonesToVector,
  unpackVectorBase64,
} from './vector.mjs';

export * from './phonetics.mjs';
export * from './vector.mjs';
export * from './loaders.mjs';
export * from './hints.mjs';

export const DEFAULT_MAX_MATCHES = 40;
export const DEFAULT_MIN_PHONETIC_SCORE = 0.88;
export const DEFAULT_SINGLE_TOKEN_PHONETIC_SCORE = 0.9;
export const DEFAULT_SIMILARITY_THRESHOLD = DEFAULT_MIN_PHONETIC_SCORE;
export const DEFAULT_EXACT_RESERVED_SLOTS = 12;
export const DEFAULT_TOP_K = 15;

const COMMON_KNOWN_ACRONYMS = new Set([
  'AI',
  'API',
  'C2',
  'CD',
  'CI',
  'CLI',
  'CPU',
  'CSV',
  'DB',
  'GPU',
  'ID',
  'IO',
  'IP',
  'JS',
  'JSON',
  'LLM',
  'ML',
  'OS',
  'PDF',
  'PR',
  'RX',
  'SDK',
  'SQL',
  'TS',
  'TX',
  'UI',
  'URL',
  'UX',
  'VM',
  'XML',
]);

const MATCH_SOURCE_PRIORITY = Object.freeze({
  'confusion-pair': 4,
  exact: 3,
  initialism: 2,
  phonetic: 1,
});

const EXPLICIT_LETTER_HOMOPHONES = new Set([
  'ay',
  'ayy',
  'ey',
  'eh',
  'bee',
  'bea',
  'see',
  'sea',
  'cee',
  'dee',
  'ee',
  'eff',
  'ef',
  'gee',
  'jee',
  'aitch',
  'eye',
  'aye',
  'jay',
  'kay',
  'ell',
  'el',
  'em',
  'en',
  'owe',
  'pee',
  'pea',
  'cue',
  'queue',
  'ar',
  'arr',
  'ess',
  'es',
  'tee',
  'tea',
  'ewe',
  'vee',
  'ex',
  'ecs',
  'wye',
  'zee',
  'zed',
]);

const DIGIT_HOMOPHONES = new Set([
  'zero',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
]);

const TRIVIAL_NON_TECH_TERMS = new Set([
  'e.g.',
  'e.g',
  'i.e.',
  'i.e',
  'etc.',
  'etc',
  'for example',
  'that is',
  'et cetera',
]);

const GENERIC_COUNTRY_CODES = new Set(['US', 'UK', 'EU']);

function isTrivialNonTechTerm(term) {
  if (!term || typeof term !== 'object') return false;
  const canonical = typeof term.canonical === 'string' ? term.canonical.trim().toLowerCase() : '';
  const abbreviation =
    typeof term.abbreviation === 'string' ? term.abbreviation.trim().toLowerCase() : '';
  return TRIVIAL_NON_TECH_TERMS.has(canonical) || TRIVIAL_NON_TECH_TERMS.has(abbreviation);
}

function isGenericCountryCode(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const compact = trimmed.replace(/[.-]+/g, '').toUpperCase();
  return GENERIC_COUNTRY_CODES.has(compact);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeUtterance(text) {
  const tokens = [];
  const re = /[A-Za-z0-9*]+(?:['’*&-][A-Za-z0-9*]+)*(?:\+\+|#)?(?![A-Za-z0-9])/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    const redacted = /\*/.test(raw) || !/[A-Za-z0-9]/.test(raw);
    let boundaryBefore = false;
    if (tokens.length > 0) {
      const prev = tokens[tokens.length - 1];
      const gap = text.slice(prev.end, m.index);
      const hasClausePunct = /[?!;:\u2014]|--/.test(gap);
      const hasDot = /\./.test(gap);
      const isDottedInitialismJoin =
        gap === '.' && /^[A-Za-z]$/.test(prev.raw) && /^[A-Za-z]$/.test(raw);
      const hasSymbolGap = /[^\s,.'’-]/.test(gap) || /\s-|-\s/.test(gap);
      boundaryBefore = hasClausePunct || hasSymbolGap || (hasDot && !isDottedInitialismJoin);
    }
    tokens.push({
      raw,
      norm: raw.toLowerCase(),
      start: m.index,
      end: m.index + raw.length,
      redacted,
      boundaryBefore,
    });
  }
  return tokens;
}

function findBoundaryMatch(text, needle, { caseSensitive = false, predicate = null } = {}) {
  if (!text || !needle) return null;
  const escaped = escapeRegExp(needle.trim()).replace(/\s+/g, '\\s+');
  const flags = `${caseSensitive ? '' : 'i'}${predicate ? 'g' : ''}`;
  const re = new RegExp(
    `(?<![A-Za-z0-9])(?<![A-Za-z0-9]-)${escaped}(?![A-Za-z0-9]|-[A-Za-z0-9])`,
    flags,
  );
  if (!predicate) {
    const m = re.exec(text);
    return m ? m[0] : null;
  }
  let m;
  while ((m = re.exec(text)) !== null) {
    if (predicate(m[0])) {
      return m[0];
    }
  }
  return null;
}

function isPluralizedAllCapsAcronym(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const compact = trimmed.replace(/[.-]+/g, '');
  if (compact.length < 3 || compact.length > 5 || !compact.endsWith('s')) return false;
  const stem = compact.slice(0, -1);
  return stem === stem.toUpperCase() && /[A-Z]/.test(stem);
}

function isSingleWordTerm(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || /[\s\-_/.]/.test(trimmed)) return false;
  const base = isPluralizedAllCapsAcronym(trimmed) ? trimmed.slice(0, -1) : trimmed;
  return splitCompoundSegments(base).length === 1;
}

function isShortAllCapsAcronym(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  let compact = trimmed.replace(/[.-]+/g, '');
  if (compact.length >= 3 && compact.endsWith('s') && /[A-Z0-9]/.test(compact[compact.length - 2])) {
    compact = compact.slice(0, -1);
  }
  return (
    compact.length >= 2 &&
    compact.length <= 4 &&
    compact === compact.toUpperCase() &&
    /[A-Z]/.test(compact)
  );
}

function isUppercaseAcronymSpan(spanText) {
  if (typeof spanText !== 'string') return false;
  const trimmed = spanText.trim();
  if (!trimmed) return false;
  return trimmed === trimmed.toUpperCase() && /[A-Z]/.test(trimmed);
}

function isAllCapsToken(raw) {
  if (typeof raw !== 'string') return false;
  return (
    (/[A-Z]/.test(raw) && /^[A-Z0-9]{2,5}$/.test(raw)) ||
    /^[A-Z0-9](?:&[A-Z0-9]){1,3}$/.test(raw)
  );
}

function normalizeAlnumUpper(s) {
  return typeof s === 'string' ? s.replace(/[^A-Za-z0-9]/g, '').toUpperCase() : '';
}

function matchesAllCapsTarget(compactSpan, term) {
  if (!compactSpan || !term) return false;
  if (normalizeAlnumUpper(term.canonical) === compactSpan) return true;
  if (normalizeAlnumUpper(term.abbreviation) === compactSpan) return true;
  if (Array.isArray(term.aliases)) {
    for (const a of term.aliases) {
      if (normalizeAlnumUpper(a) === compactSpan) return true;
    }
  }
  return false;
}

function isShortAcronymVariant(variant, term) {
  const labelBase = String(variant?.label || '')
    .replace(/:(?:init|compound)$/, '')
    .trim();
  if (!labelBase) return false;
  if (isShortAllCapsAcronym(labelBase)) return true;
  if (
    (isShortAllCapsAcronym(term?.abbreviation) &&
      labelBase.toLowerCase() === term.abbreviation.trim().toLowerCase()) ||
    (isShortAllCapsAcronym(term?.canonical) &&
      labelBase.toLowerCase() === term.canonical.trim().toLowerCase())
  ) {
    return true;
  }
  return false;
}

function isAllowedInitialismSpan(slice, isUpperSpan, variantLabel) {
  if (slice.some((t) => /[+#]/.test(t.raw))) return false;
  if (isUpperSpan) return true;
  const targetInitCompact = String(variantLabel || '')
    .replace(/:(?:init|compound)$/, '')
    .replace(/[^A-Za-z0-9]/g, '');
  const targetInitLen = targetInitCompact.length;

  if (slice.length === 1) {
    if (targetInitLen <= 2) return false;
    return !isCommonEnglishWord(slice[0].norm);
  }

  if (targetInitLen <= 2) {
    return slice.every(
      (t) => EXPLICIT_LETTER_HOMOPHONES.has(t.norm) || DIGIT_HOMOPHONES.has(t.norm),
    );
  }

  // 3+ letter spoken initialism: reject prose stopwords (unless explicit letter/digit homophones)
  // and reject all-bare-single-letter lowercase spans
  let hasMultiCharToken = false;
  for (const t of slice) {
    if (t.norm.length >= 2) hasMultiCharToken = true;
    const isHomophoneOrDigit =
      EXPLICIT_LETTER_HOMOPHONES.has(t.norm) || DIGIT_HOMOPHONES.has(t.norm);
    if (isHomophoneOrDigit) continue;
    if (COMMON_ENGLISH_WORDS.has(t.norm)) return false;
    const isSingleLetter = t.raw.length === 1 && /^[a-z]$/.test(t.raw);
    if (!isSingleLetter && isCommonEnglishWord(t.norm)) return false;
  }
  return hasMultiCharToken;
}

function getTargetSegmentPhones(seg) {
  if (
    /^[A-Z]$/.test(seg) ||
    /^[0-9]+$/.test(seg) ||
    (seg.length <= 4 && /^[A-Z0-9]+$/.test(seg))
  ) {
    const init = expandInitialism(seg);
    if (init.length > 0) return init;
  }
  return textToArpabet(seg.toLowerCase());
}

function isBetterAlignment(a, b) {
  if (!a) return false;
  if (!b) return true;
  return a.min > b.min || (a.min === b.min && a.sum > b.sum);
}

function minAlignedWordPanphonSimilarity(slicePhonesList, targetPhonesList) {
  const m = slicePhonesList.length;
  const n = targetPhonesList.length;
  if (m === 0 || n === 0) return 0;

  if (m === n) {
    let minSim = 1;
    for (let i = 0; i < m; i += 1) {
      const sim = panphonSimilarity(slicePhonesList[i], targetPhonesList[i]);
      if (sim < minSim) minSim = sim;
    }
    return minSim;
  }

  const k = Math.min(m, n);
  const sims = Array.from({ length: m }, (_, i) =>
    Array.from({ length: n }, (__, j) =>
      panphonSimilarity(slicePhonesList[i], targetPhonesList[j]),
    ),
  );

  let prevDp = Array.from({ length: m + 1 }, () =>
    Array.from({ length: n + 1 }, () => ({ min: 1, sum: 0 })),
  );
  for (let p = 1; p <= k; p += 1) {
    const currDp = Array.from({ length: m + 1 }, () => Array.from({ length: n + 1 }, () => null));
    for (let i = p; i <= m; i += 1) {
      for (let j = p; j <= n; j += 1) {
        let bestState = null;
        if (isBetterAlignment(currDp[i - 1][j], bestState)) bestState = currDp[i - 1][j];
        if (isBetterAlignment(currDp[i][j - 1], bestState)) bestState = currDp[i][j - 1];
        const base = prevDp[i - 1][j - 1];
        if (base) {
          const paired = {
            min: Math.min(base.min, sims[i - 1][j - 1]),
            sum: base.sum + sims[i - 1][j - 1],
          };
          if (isBetterAlignment(paired, bestState)) bestState = paired;
        }
        currDp[i][j] = bestState;
      }
    }
    prevDp = currDp;
  }
  return prevDp[m][n]?.min ?? 0;
}

/**
 * Build or load a cached ARPAbet + PanPhon 384-D vector glossary index.
 */
export async function buildOrLoadGlossaryIndex({
  config = null,
  configPath,
  sources = null,
  calendar = null,
  transcript = null,
  confusionPairsPath,
  cacheDir = null,
  noCache = false,
  implicit = null,
  vaultDir = '',
  excludeNotePaths = [],
  workspaceRoots = null,
  relatedCalendarTerms = [],
  attachedDocs = [],
  confluenceTerms = null,
  fetchImpl = globalThis.fetch,
  env = process.env,
  homeDir = os.homedir(),
  onPhonemize = null,
} = {}) {
  const loadedCfg = config
    ? { config, configPath: configPath || '' }
    : await loadEnrichConfig({ configPath, env, homeDir });

  const activeConfig = loadedCfg.config;
  const activeConfigPath = loadedCfg.configPath;
  const effectiveSources = Array.isArray(sources) ? sources : activeConfig.glossary?.sources || [];
  const effectiveCacheDir = cacheDir || activeConfig.cacheDir || path.join(homeDir, '.cache', 'meeting-enrich');

  const cfgImplicit = activeConfig.glossary?.implicit || {};
  const overrideImplicit = implicit && typeof implicit === 'object' ? implicit : {};
  const hasDirectRoots =
    Boolean(typeof vaultDir === 'string' && vaultDir.trim()) ||
    (Array.isArray(workspaceRoots) && workspaceRoots.length > 0);
  const implicitEnabled =
    typeof overrideImplicit.enabled === 'boolean'
      ? overrideImplicit.enabled
      : hasDirectRoots
        ? true
        : Boolean(cfgImplicit.enabled);
  const implicitVaultEnabled =
    typeof overrideImplicit.vault === 'boolean'
      ? overrideImplicit.vault
      : cfgImplicit.vault !== false;
  const maxMatchedNotes =
    typeof overrideImplicit.maxMatchedNotes === 'number' &&
    Number.isInteger(overrideImplicit.maxMatchedNotes) &&
    overrideImplicit.maxMatchedNotes >= 0
      ? overrideImplicit.maxMatchedNotes
      : typeof cfgImplicit.maxMatchedNotes === 'number'
        ? cfgImplicit.maxMatchedNotes
        : 5;

  const cfgConfluence = cfgImplicit.confluence || {};
  const overrideConfluence =
    overrideImplicit.confluence && typeof overrideImplicit.confluence === 'object'
      ? overrideImplicit.confluence
      : {};
  const confluenceConfig = {
    enabled:
      typeof overrideConfluence.enabled === 'boolean'
        ? overrideConfluence.enabled
        : Boolean(cfgConfluence.enabled),
    urlEnv: overrideConfluence.urlEnv || cfgConfluence.urlEnv || 'CONFLUENCE_URL',
    usernameEnv:
      overrideConfluence.usernameEnv || cfgConfluence.usernameEnv || 'CONFLUENCE_USERNAME',
    tokenEnv: overrideConfluence.tokenEnv || cfgConfluence.tokenEnv || 'CONFLUENCE_API_TOKEN',
    timeoutMs:
      typeof overrideConfluence.timeoutMs === 'number' && overrideConfluence.timeoutMs > 0
        ? overrideConfluence.timeoutMs
        : typeof cfgConfluence.timeoutMs === 'number' && cfgConfluence.timeoutMs > 0
          ? cfgConfluence.timeoutMs
          : 4000,
    ...(typeof overrideConfluence.cql === 'string'
      ? { cql: overrideConfluence.cql }
      : typeof cfgConfluence.cql === 'string'
        ? { cql: cfgConfluence.cql }
        : {}),
  };

  const effectiveVaultDir = implicitEnabled && implicitVaultEnabled
    ? (typeof vaultDir === 'string' && vaultDir.trim()
        ? path.resolve(vaultDir.trim())
        : activeConfig.vaultDir || '')
    : '';
  const effectiveWorkspaceRoots = implicitEnabled
    ? Array.isArray(workspaceRoots)
      ? workspaceRoots
      : Array.isArray(overrideImplicit.workspaceRoots)
        ? overrideImplicit.workspaceRoots
        : Array.isArray(cfgImplicit.workspaceRoots)
          ? cfgImplicit.workspaceRoots
          : []
    : [];

  let effectiveConfluenceTerms = [];
  let matchedConfluencePages = [];
  if (Array.isArray(confluenceTerms)) {
    effectiveConfluenceTerms = confluenceTerms;
  } else if (confluenceConfig.enabled && (calendar || transcript)) {
    const confRes = await fetchConfluenceImplicitTerms({
      calendar,
      transcript,
      confluenceConfig,
      env,
      fetchImpl,
    });
    effectiveConfluenceTerms = confRes.terms;
    matchedConfluencePages = confRes.matchedPages;
  }

  const confusionPairsInfo = await loadConfusionPairs({
    config: activeConfig,
    configPath: activeConfigPath,
    confusionPairsPath,
    env,
    homeDir,
  });

  const {
    baseSourceHash,
    sourceHash,
    resolvedSources,
    preloadedCommandResults,
    workspaceScan,
  } = await fingerprintGlossaryInputs({
    sources: effectiveSources,
    calendar,
    transcript,
    confusionPairsInfo,
    vaultDir: effectiveVaultDir,
    excludeNotePaths,
    workspaceRoots: effectiveWorkspaceRoots,
    relatedCalendarTerms,
    attachedDocs,
    confluenceTerms: effectiveConfluenceTerms,
    homeDir,
    env,
    fetchImpl,
  });

  const cachePath = path.join(effectiveCacheDir, `glossary-index-${baseSourceHash}.json`);

  let baseCacheHit = false;
  let baseTerms = null;
  let idfMap = null;
  let baseVariants = null;

  if (!noCache) {
    try {
      const cachedRaw = await fsp.readFile(cachePath, 'utf8');
      const cached = JSON.parse(cachedRaw);
      if (
        cached &&
        cached.schemaVersion === 'glossary-index.v1' &&
        (cached.baseSourceHash === baseSourceHash || cached.sourceHash === baseSourceHash) &&
        Array.isArray(cached.terms) &&
        Array.isArray(cached.variants) &&
        cached.idfMap &&
        typeof cached.idfMap === 'object'
      ) {
        baseTerms = cached.terms;
        idfMap = cached.idfMap;
        baseVariants = cached.variants.map((v) => ({
          termIndex: v.termIndex,
          phones: v.phones,
          kind: v.kind,
          label: v.label,
          vector: unpackVectorBase64(v.vecB64),
        }));
        baseCacheHit = true;
      }
    } catch {
      // Cache miss or corrupt cache file: rebuild cleanly below
    }
  }

  let vaultContext = { broadTerms: [], sessionTerms: [], matchedNotes: [], totalNotes: 0 };
  if (effectiveVaultDir) {
    vaultContext = await extractVaultImplicitContext({
      vaultDir: effectiveVaultDir,
      excludePaths: excludeNotePaths,
      calendar,
      transcript,
      maxMatchedNotes,
    });
  }

  if (!baseCacheHit) {
    const workspaceTerms =
      effectiveWorkspaceRoots.length > 0
        ? await extractWorkspaceTerms(effectiveWorkspaceRoots, {
            env,
            repos: workspaceScan?.repos,
          })
        : [];

    baseTerms = await loadAllGlossaryTerms({
      resolvedSources,
      preloadedCommandResults,
      calendar: null,
      confusionPairs: confusionPairsInfo.pairs,
      vaultTerms: vaultContext.broadTerms,
      workspaceTerms,
    });

    const rawVariants = [];
    for (let termIndex = 0; termIndex < baseTerms.length; termIndex += 1) {
      const term = baseTerms[termIndex];
      if (typeof onPhonemize === 'function') {
        onPhonemize(term);
      }
      const expanded = expandTermVariants(term);
      for (const v of expanded) {
        rawVariants.push({
          termIndex,
          phones: v.phones,
          kind: v.kind,
          label: v.label,
        });
      }
    }

    idfMap = computeIdfMap(rawVariants.map((v) => v.phones));
    baseVariants = rawVariants.map((v) => ({
      ...v,
      vector: projectPhonesToVector(v.phones, idfMap),
    }));

    if (!noCache) {
      const serializable = {
        schemaVersion: 'glossary-index.v1',
        baseSourceHash,
        sourceHash: baseSourceHash,
        createdAt: new Date().toISOString(),
        totalTerms: baseTerms.length,
        terms: baseTerms,
        idfMap,
        variants: baseVariants.map((v) => ({
          termIndex: v.termIndex,
          phones: v.phones,
          kind: v.kind,
          label: v.label,
          vecB64: packVectorBase64(v.vector),
        })),
      };
      await writeFileAtomic(cachePath, `${JSON.stringify(serializable)}\n`);
    }
  }

  const attachedDocTerms = [];
  if (Array.isArray(attachedDocs)) {
    for (const doc of attachedDocs) {
      if (doc && typeof doc.text === 'string' && doc.text.trim()) {
        attachedDocTerms.push(
          ...extractDocumentTerms(doc.text, { title: doc.title || '' }),
        );
      }
    }
  }

  const calRawTerms = calendar ? extractCalendarTerms(calendar) : [];
  const overlayTerms = mergeGlossaryTerms([
    Array.isArray(relatedCalendarTerms)
      ? relatedCalendarTerms.map((t) => ({ ...t, sourceTier: 'session-implicit' }))
      : [],
    vaultContext.sessionTerms,
    attachedDocTerms,
    effectiveConfluenceTerms,
    calRawTerms,
  ]);

  let terms = baseTerms;
  let variants = baseVariants;

  if (overlayTerms.length > 0) {
    terms = baseTerms.map((t) => ({
      ...t,
      aliases: Array.isArray(t.aliases) ? [...t.aliases] : [],
      sourceTier: t.sourceTier || 'explicit',
      entityType: t.entityType || 'term',
    }));
    variants = [...baseVariants];

    const termIndexByKey = new Map();
    for (let i = 0; i < terms.length; i += 1) {
      termIndexByKey.set(terms[i].canonical.toLowerCase(), i);
    }

    for (const overlayEntry of overlayTerms) {
      if (!overlayEntry || !overlayEntry.canonical) continue;
      const key = overlayEntry.canonical.toLowerCase();
      const existingIdx = termIndexByKey.get(key);
      if (existingIdx === undefined) {
        const newIdx = terms.length;
        const newTerm = {
          canonical: overlayEntry.canonical,
          abbreviation: overlayEntry.abbreviation ?? null,
          definition: overlayEntry.definition ?? null,
          aliases: Array.isArray(overlayEntry.aliases) ? [...overlayEntry.aliases] : [],
          sourceTier: overlayEntry.sourceTier || 'explicit',
          entityType: overlayEntry.entityType || 'term',
        };
        terms.push(newTerm);
        termIndexByKey.set(key, newIdx);

        if (typeof onPhonemize === 'function') {
          onPhonemize(newTerm);
        }
        const expanded = expandTermVariants(newTerm);
        for (const v of expanded) {
          variants.push({
            termIndex: newIdx,
            phones: v.phones,
            kind: v.kind,
            label: v.label,
            vector: projectPhonesToVector(v.phones, idfMap),
          });
        }
      } else {
        const existing = terms[existingIdx];
        let needsAbbrevVariants = false;
        const inTier = overlayEntry.sourceTier || 'explicit';
        const curTier = existing.sourceTier || 'explicit';
        if ((SOURCE_TIER_RANK[inTier] || 0) > (SOURCE_TIER_RANK[curTier] || 0)) {
          existing.sourceTier = inTier;
          existing.canonical = overlayEntry.canonical;
        }
        const inEntity = overlayEntry.entityType || 'term';
        const curEntity = existing.entityType || 'term';
        if ((ENTITY_TYPE_RANK[inEntity] || 0) > (ENTITY_TYPE_RANK[curEntity] || 0)) {
          existing.entityType = inEntity;
        }
        if (!existing.abbreviation && overlayEntry.abbreviation) {
          existing.abbreviation = overlayEntry.abbreviation;
          needsAbbrevVariants = true;
        }
        if (!existing.definition && overlayEntry.definition) {
          existing.definition = overlayEntry.definition;
        }
        if (needsAbbrevVariants) {
          if (typeof onPhonemize === 'function') {
            onPhonemize(existing);
          }
          const seenKeys = new Set(
            variants
              .filter((v) => v.termIndex === existingIdx)
              .map((v) => v.phones.join(' ')),
          );
          const expanded = expandTermVariants(existing);
          for (const v of expanded) {
            const pKey = v.phones.join(' ');
            if (seenKeys.has(pKey)) continue;
            seenKeys.add(pKey);
            variants.push({
              termIndex: existingIdx,
              phones: v.phones,
              kind: v.kind,
              label: v.label,
              vector: projectPhonesToVector(v.phones, idfMap),
            });
          }
        }
      }
    }
  }

  return {
    schemaVersion: 'glossary-index.v1',
    baseSourceHash,
    sourceHash,
    cachePath,
    cacheHit: overlayTerms.length === 0 ? baseCacheHit : false,
    baseCacheHit,
    terms,
    idfMap,
    variants,
    confusionPairs: confusionPairsInfo.pairs,
    confusionPairsPath: confusionPairsInfo.path,
    matchedNotes: vaultContext.matchedNotes,
    matchedConfluencePages,
  };
}

function extractPluralPossessiveAcronymStem(raw, knownAcronymsUpper) {
  if (typeof raw !== 'string') return null;
  let stem = null;
  if (/^[A-Za-z0-9-]+['’]s$/i.test(raw)) {
    stem = raw.slice(0, -2);
  } else if (/^[A-Za-z0-9-]+s$/i.test(raw) && raw.length >= 3) {
    stem = raw.slice(0, -1);
  }
  if (!stem || stem.length < 2) return null;
  const compact = stem.replace(/[^A-Za-z0-9]/g, '');
  if (compact.length < 2 || compact.length > 6) return null;
  const upper = compact.toUpperCase();
  const hasDigit = /[0-9]/.test(compact);
  const isAllCapsStem = /^[A-Z0-9]{2,6}$/.test(compact);
  const isConsonantOnly = !/[aeiouy]/i.test(compact);
  const isKnown = knownAcronymsUpper.has(upper);
  if (hasDigit || isAllCapsStem || isConsonantOnly || isKnown) {
    return upper;
  }
  return null;
}

function exactSpecificityScore(m) {
  let score = 0;
  const def = typeof m.definition === 'string' ? m.definition.trim() : '';
  if (def && def !== 'Term from calendar event metadata') {
    score += 4;
  }
  if (def) {
    score += 2;
  }
  if (
    typeof m.abbreviation === 'string' &&
    m.abbreviation.trim() &&
    m.abbreviation.trim().toLowerCase() !== m.canonical.trim().toLowerCase()
  ) {
    score += 2;
  }
  if (m.entityType === 'brand' || m.entityType === 'person') {
    score += 1;
  }
  if (m.canonical.replace(/[^A-Za-z0-9]/g, '').length >= 3) {
    score += 1;
  }
  return score;
}

function sortExactMatches(a, b) {
  const specDiff = exactSpecificityScore(b) - exactSpecificityScore(a);
  if (specDiff !== 0) return specDiff;
  if (b.utteranceIds.size !== a.utteranceIds.size) {
    return b.utteranceIds.size - a.utteranceIds.size;
  }
  if (b.score !== a.score) return b.score - a.score;
  return a.canonical.localeCompare(b.canonical);
}

function sortFixMatches(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  if (b.priority !== a.priority) return b.priority - a.priority;
  const entDiff = (ENTITY_TYPE_RANK[b.entityType] || 0) - (ENTITY_TYPE_RANK[a.entityType] || 0);
  if (entDiff !== 0) return entDiff;
  if (b.utteranceIds.size !== a.utteranceIds.size) {
    return b.utteranceIds.size - a.utteranceIds.size;
  }
  return a.canonical.localeCompare(b.canonical);
}

/**
 * Match a normalized (or raw) transcript against a compiled glossary index.
 * Returns a validated `glossary.v1` JSON object.
 */
export function matchTranscriptGlossary(
  transcriptInput,
  index,
  {
    maxMatches = DEFAULT_MAX_MATCHES,
    threshold = DEFAULT_SIMILARITY_THRESHOLD,
    topK = DEFAULT_TOP_K,
    minCosinePrefilter = 0.38,
  } = {},
) {
  const normalized =
    transcriptInput && Array.isArray(transcriptInput.utterances) && transcriptInput.utterances[0]?.utteranceId
      ? transcriptInput
      : normalizeTranscriptInput(transcriptInput);

  const cap = Math.max(0, Math.min(DEFAULT_MAX_MATCHES, Math.floor(maxMatches)));
  const terms = Array.isArray(index?.terms) ? index.terms : [];
  const variants = Array.isArray(index?.variants) ? index.variants : [];
  const confusionPairs = Array.isArray(index?.confusionPairs) ? index.confusionPairs : [];
  const idfMap = index?.idfMap || {};

  const termByCanonicalLower = new Map();
  const knownAcronymsUpper = new Set(COMMON_KNOWN_ACRONYMS);
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    termByCanonicalLower.set(term.canonical.toLowerCase(), term);
    for (const cand of [term.canonical, term.abbreviation, ...(term.aliases || [])]) {
      if (typeof cand !== 'string') continue;
      const trimmed = cand.trim();
      if (!trimmed || /\s/.test(trimmed)) continue;
      const compact = trimmed.replace(/[^A-Za-z0-9]/g, '');
      if (
        compact.length >= 2 &&
        compact.length <= 6 &&
        (/[0-9]/.test(compact) || (compact.match(/[A-Z]/g) || []).length >= 2)
      ) {
        knownAcronymsUpper.add(compact.toUpperCase());
      }
    }
  }

  const matchesByCanonical = new Map();

  const recordMatch = ({
    canonical,
    abbreviation = null,
    definition = null,
    matchedSpan,
    utteranceId,
    score,
    matchSource,
    sourceTier = 'explicit',
    entityType = 'term',
  }) => {
    const key = canonical.toLowerCase();
    const existing = matchesByCanonical.get(key);
    const prio = MATCH_SOURCE_PRIORITY[matchSource] || 0;
    const roundedScore = Number(Math.max(0, Math.min(1, score)).toFixed(4));

    if (!existing) {
      matchesByCanonical.set(key, {
        canonical,
        abbreviation: abbreviation ?? null,
        definition: definition ?? null,
        matchedSpan,
        utteranceIds: new Set([utteranceId]),
        score: roundedScore,
        matchSource,
        priority: prio,
        sourceTier,
        entityType,
      });
      return;
    }

    existing.utteranceIds.add(utteranceId);
    if (!existing.abbreviation && abbreviation) existing.abbreviation = abbreviation;
    if (!existing.definition && definition) existing.definition = definition;
    if ((SOURCE_TIER_RANK[sourceTier] || 0) > (SOURCE_TIER_RANK[existing.sourceTier] || 0)) {
      existing.sourceTier = sourceTier;
    }
    if ((ENTITY_TYPE_RANK[entityType] || 0) > (ENTITY_TYPE_RANK[existing.entityType] || 0)) {
      existing.entityType = entityType;
    }

    if (
      roundedScore > existing.score ||
      (roundedScore === existing.score && prio > existing.priority)
    ) {
      existing.score = roundedScore;
      existing.matchSource = matchSource;
      existing.priority = prio;
      existing.matchedSpan = matchedSpan;
    }
  };

  // Precompute exact match rules per term
  const exactRules = [];
  for (const term of terms) {
    if (isTrivialNonTechTerm(term)) continue;
    const isImplicitTerm =
      term.sourceTier === 'session-implicit' || term.sourceTier === 'broad-implicit';
    const candidates = [term.canonical, term.abbreviation, ...(term.aliases || [])].filter(
      (s) => typeof s === 'string' && s.trim().length >= 2,
    );
    const uniqueCandidates = [...new Set(candidates)];
    const hasShortAcronym =
      isShortAllCapsAcronym(term.canonical) || isShortAllCapsAcronym(term.abbreviation);
    for (const cand of uniqueCandidates) {
      const trimmed = cand.trim();
      if (isGenericCountryCode(trimmed)) {
        continue;
      }
      if (isImplicitTerm && isAllEnglishImplicitPhrase(trimmed)) {
        continue;
      }
      const isSingleAlphaWord = !/\s/.test(trimmed) && /^[A-Za-z]+$/.test(trimmed);
      const isStdEnglish = isSingleAlphaWord && isStandardEnglishWord(trimmed.toLowerCase());
      if (isImplicitTerm && isStdEnglish && trimmed === trimmed.toLowerCase()) {
        continue;
      }
      const requiresNonLowercase = Boolean(isImplicitTerm && isStdEnglish);
      const compact = trimmed.replace(/[.-]+/g, '');
      const isShortAllCaps =
        compact.length <= 5 &&
        compact === compact.toUpperCase() &&
        /[A-Z]/.test(compact) &&
        !/\s/.test(trimmed);
      const isPluralShortAcronym = isPluralizedAllCapsAcronym(trimmed);
      const isLowerForShortAcronym =
        hasShortAcronym &&
        !/\s/.test(trimmed) &&
        compact.length <= 4 &&
        !isUppercaseAcronymSpan(trimmed) &&
        !isPluralShortAcronym &&
        (trimmed.toLowerCase() === (term.abbreviation || '').trim().toLowerCase() ||
          trimmed.toLowerCase() === (term.canonical || '').trim().toLowerCase());
      if (isLowerForShortAcronym) {
        continue;
      }
      const isTwoCharAlpha = compact.length <= 2 && !/[0-9]/.test(compact);
      const isCommonWord =
        isCommonEnglishWord(trimmed.toLowerCase()) || isCommonEnglishWord(compact.toLowerCase());
      const isSingleCommonWord =
        !/\s/.test(trimmed) && COMMON_ENGLISH_WORDS.has(trimmed.toLowerCase());
      const requiresUppercaseAcronym =
        (isShortAllCaps && (isTwoCharAlpha || isCommonWord)) ||
        (hasShortAcronym && isShortAllCaps && isTwoCharAlpha) ||
        isSingleCommonWord;
      exactRules.push({
        term,
        needle: cand,
        caseSensitive: (requiresUppercaseAcronym && isShortAllCaps) || isPluralShortAcronym,
        requiresUppercaseAcronym,
        requiresNonLowercase,
      });
    }
  }

  // Span lookup cache across utterances: normSpan -> Array<{ variant, cos, pSim }>
  const spanCandidateCache = new Map();

  const getTopPhoneticCandidates = (normSpan, phonesOverride = null) => {
    const cacheKey = phonesOverride ? `init:${normSpan}` : normSpan;
    if (spanCandidateCache.has(cacheKey)) {
      return spanCandidateCache.get(cacheKey);
    }

    const phones = phonesOverride || textToArpabet(normSpan);
    if (phones.length < 2 || variants.length === 0) {
      spanCandidateCache.set(cacheKey, []);
      return [];
    }

    const queryVec = projectPhonesToVector(phones, idfMap);

    // Brute-force cosine kNN -> top-K (15)
    const top = [];
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i];
      const cos = cosineSimilarity(queryVec, v.vector);
      if (cos < minCosinePrefilter) continue;
      if (top.length < topK) {
        top.push({ variant: v, cos });
        if (top.length === topK) {
          top.sort((a, b) => b.cos - a.cos);
        }
      } else if (cos > top[top.length - 1].cos) {
        top[top.length - 1] = { variant: v, cos };
        top.sort((a, b) => b.cos - a.cos);
      }
    }

    const reranked = [];
    for (const cand of top) {
      const pSim = panphonSimilarity(phones, cand.variant.phones);
      if (pSim >= threshold - 0.02) {
        reranked.push({ variant: cand.variant, cos: cand.cos, pSim });
      }
    }

    spanCandidateCache.set(cacheKey, reranked);
    return reranked;
  };

  const evaluateSpan = (normSpan, { slice, matchedSpan, isUpperSpan, allCommon }) => {
    const isDottedUpperInitialism =
      isUpperSpan &&
      matchedSpan.includes('.') &&
      slice.length >= 2 &&
      slice.every((t) => /^[A-Z0-9]$/.test(t.raw));
    const compactSpan = matchedSpan.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    const phonesOverride = isDottedUpperInitialism ? expandInitialism(compactSpan) : null;
    const candidates = getTopPhoneticCandidates(normSpan, phonesOverride);
    if (candidates.length === 0) return null;

    const isUpperShortSpan = isUpperSpan && compactSpan.length >= 2 && compactSpan.length <= 5;
    const allCapsTokens = slice.filter((t) => isAllCapsToken(t.raw));
    const singlePluralAcronymStem =
      slice.length === 1
        ? extractPluralPossessiveAcronymStem(slice[0].raw, knownAcronymsUpper)
        : null;
    const pluralAcronymStems =
      slice.length >= 2
        ? slice
            .map((t) => extractPluralPossessiveAcronymStem(t.raw, knownAcronymsUpper))
            .filter(Boolean)
        : [];

    let best = null;
    for (const cand of candidates) {
      const term = terms[cand.variant.termIndex];
      if (isTrivialNonTechTerm(term)) {
        continue;
      }
      const labelBase = String(cand.variant.label || '')
        .replace(/:(?:init|compound)$/, '')
        .trim();
      if (
        isGenericCountryCode(matchedSpan) ||
        isGenericCountryCode(labelBase) ||
        (isUpperShortSpan && isGenericCountryCode(compactSpan))
      ) {
        continue;
      }

      // Block pluralized/possessive known acronyms ("Llms", "c2's") from matching a different acronym ("MHz", "CS")
      if (singlePluralAcronymStem) {
        if (!matchesAllCapsTarget(singlePluralAcronymStem, term)) {
          continue;
        }
      } else if (
        pluralAcronymStems.length > 0 &&
        (cand.variant.kind === 'initialism' || isShortAcronymVariant(cand.variant, term))
      ) {
        const matchesStem = pluralAcronymStems.some((stem) => matchesAllCapsTarget(stem, term));
        if (!matchesStem && !matchesAllCapsTarget(compactSpan, term)) {
          continue;
        }
      }

      // Never allow an already-valid uppercase acronym/abbreviated tech token (TS, PC, LLM, CSV, CIA, R&D, API, RX, TX, PR, CI)
      // to match a different acronym via phonetic or initialism substitution.
      if (isUpperShortSpan) {
        if (!matchesAllCapsTarget(compactSpan, term)) {
          continue;
        }
      } else if (
        allCapsTokens.length > 0 &&
        (cand.variant.kind === 'initialism' || isShortAcronymVariant(cand.variant, term))
      ) {
        const matchesAnyToken = allCapsTokens.some((t) =>
          matchesAllCapsTarget(t.raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase(), term),
        );
        if (!matchesAnyToken && !matchesAllCapsTarget(compactSpan, term)) {
          continue;
        }
      }

      const isSingleWordCanonical = isSingleWordTerm(term.canonical);
      const isSingleWordTarget = isSingleWordCanonical || (Boolean(labelBase) && isSingleWordTerm(labelBase));
      const isShortAcronymCand = isShortAcronymVariant(cand.variant, term);

      if (cand.variant.kind === 'initialism') {
        if (!isAllowedInitialismSpan(slice, isUpperSpan, cand.variant.label)) {
          continue;
        }
      } else {
        if (slice.length === 1 && isCommonEnglishWord(slice[0].norm)) {
          continue;
        }
        if (allCommon && !isUpperSpan) {
          continue;
        }
        if (slice.length >= 2 && isSingleWordTarget) {
          const leadStop = COMMON_ENGLISH_WORDS.has(slice[0].norm);
          const tailStop = COMMON_ENGLISH_WORDS.has(slice[slice.length - 1].norm);
          if (!isShortAcronymCand && (leadStop || tailStop)) {
            continue;
          }
          if (isShortAcronymCand && (leadStop || (tailStop && cand.pSim < 0.98))) {
            continue;
          }
        }
        if (slice.length >= 2) {
          const targetSegments = splitCompoundSegments(labelBase);
          if (targetSegments.length >= 2) {
            const slicePhonesList = slice
              .map((t) => textToArpabet(t.norm))
              .filter((phones) => phones.length > 0);
            const targetPhonesList = targetSegments
              .map((seg) => getTargetSegmentPhones(seg))
              .filter((phones) => phones.length > 0);
            if (slicePhonesList.length >= 2 && targetPhonesList.length >= 2) {
              const minWordSim = minAlignedWordPanphonSimilarity(slicePhonesList, targetPhonesList);
              if (minWordSim < 0.72 && cand.pSim < 0.94) {
                continue;
              }
            }
          }
        }
      }

      let finalScore;
      let matchSource;
      if (cand.variant.kind === 'initialism' && cand.pSim >= 0.995) {
        finalScore = 1.0;
        matchSource = 'initialism';
      } else if (cand.variant.kind === 'initialism') {
        finalScore = 0.35 * cand.cos + 0.65 * cand.pSim;
        matchSource = 'initialism';
      } else {
        finalScore = 0.2 * cand.cos + 0.8 * cand.pSim;
        matchSource = 'phonetic';
      }

      const isImplicitTerm =
        term.sourceTier === 'session-implicit' || term.sourceTier === 'broad-implicit';
      if (isImplicitTerm && isAllEnglishImplicitPhrase(term.canonical)) {
        continue;
      }
      if (
        isImplicitTerm &&
        slice.length === 1 &&
        !isUpperSpan &&
        slice[0].raw === slice[0].raw.toLowerCase() &&
        isStandardEnglishWord(slice[0].norm)
      ) {
        continue;
      }

      let effectiveThreshold = threshold;
      if (matchSource === 'phonetic') {
        if (term.sourceTier === 'broad-implicit') {
          if (cand.pSim < 0.95) {
            continue;
          }
          effectiveThreshold = Math.max(effectiveThreshold, 0.95);
        }
        if (slice.length === 1) {
          effectiveThreshold = Math.max(effectiveThreshold, DEFAULT_SINGLE_TOKEN_PHONETIC_SCORE);
          if (
            !isUpperSpan &&
            isSingleWordTarget &&
            compactSpan !== normalizeAlnumUpper(term.canonical) &&
            compactSpan !== normalizeAlnumUpper(labelBase)
          ) {
            const isAcronymTarget =
              isShortAcronymCand ||
              /[A-Z0-9]{2,}/.test(term.canonical) ||
              /[A-Z0-9]{2,}/.test(labelBase);
            if ((isStandardEnglishWord(slice[0].norm) || !isAcronymTarget) && cand.pSim < 0.96) {
              continue;
            }
            if (isStandardEnglishWord(slice[0].norm) || !isAcronymTarget) {
              effectiveThreshold = Math.max(effectiveThreshold, 0.96);
            }
          }
        }
        if (isShortAcronymCand) {
          const allNonCommonOrHomophone = slice.every(
            (t) =>
              !isCommonEnglishWord(t.norm) ||
              EXPLICIT_LETTER_HOMOPHONES.has(t.norm) ||
              DIGIT_HOMOPHONES.has(t.norm),
          );
          const hasCommonWord = slice.some((t) => isCommonEnglishWord(t.norm));
          const hasStopword = slice.some((t) => COMMON_ENGLISH_WORDS.has(t.norm));
          if (slice.length >= 2 && !allNonCommonOrHomophone) {
            effectiveThreshold = Math.max(effectiveThreshold, 0.92);
          }
          if (hasCommonWord && hasStopword) {
            effectiveThreshold = Math.max(effectiveThreshold, 0.94);
          }
        }
      }
      if (finalScore < effectiveThreshold) continue;
      if (
        !best ||
        finalScore > best.score ||
        (finalScore === best.score &&
          (MATCH_SOURCE_PRIORITY[matchSource] || 0) >
            (MATCH_SOURCE_PRIORITY[best.matchSource] || 0))
      ) {
        best = {
          term,
          score: finalScore,
          matchSource,
        };
      }
    }

    return best;
  };

  for (const utt of normalized.utterances) {
    const text = typeof utt.text === 'string' ? utt.text : '';
    if (!text.trim()) continue;

    // 1. Confusion-pair overrides (score 1.0)
    for (const pair of confusionPairs) {
      const hit = findBoundaryMatch(text, pair.heard, { caseSensitive: false });
      if (hit) {
        const termMeta = termByCanonicalLower.get(pair.canonical.toLowerCase());
        recordMatch({
          canonical: pair.canonical,
          abbreviation: termMeta?.abbreviation ?? null,
          definition: termMeta?.definition ?? pair.note ?? null,
          matchedSpan: hit,
          utteranceId: utt.utteranceId,
          score: 1.0,
          matchSource: 'confusion-pair',
          sourceTier: 'explicit',
          entityType: termMeta?.entityType || 'term',
        });
      }
    }

    // 2. Exact term / abbreviation matches (score 1.0)
    for (const rule of exactRules) {
      const predicate =
        rule.requiresUppercaseAcronym || rule.requiresNonLowercase
          ? (candidateHit) => {
              if (rule.requiresUppercaseAcronym && !isUppercaseAcronymSpan(candidateHit)) {
                return false;
              }
              if (rule.requiresNonLowercase && candidateHit === candidateHit.toLowerCase()) {
                return false;
              }
              return true;
            }
          : null;
      const hit = findBoundaryMatch(text, rule.needle, {
        caseSensitive: rule.caseSensitive,
        predicate,
      });
      if (hit) {
        recordMatch({
          canonical: rule.term.canonical,
          abbreviation: rule.term.abbreviation,
          definition: rule.term.definition,
          matchedSpan: hit,
          utteranceId: utt.utteranceId,
          score: 1.0,
          matchSource: 'exact',
          sourceTier: rule.term.sourceTier || 'explicit',
          entityType: rule.term.entityType || 'term',
        });
      }
    }

    // 3. Sliding 1-5 word caption spans -> ARPAbet -> 384D cosine kNN -> Top-15 PanPhon rerank
    const tokens = tokenizeUtterance(text);
    for (let startIdx = 0; startIdx < tokens.length; startIdx += 1) {
      if (tokens[startIdx].redacted) continue;
      const maxWin = Math.min(5, tokens.length - startIdx);
      for (let win = 1; win <= maxWin; win += 1) {
        const endTok = tokens[startIdx + win - 1];
        if (endTok.redacted) break;
        if (win >= 2 && endTok.boundaryBefore) break;
        const slice = tokens.slice(startIdx, startIdx + win);
        const matchedSpan = text.slice(slice[0].start, slice[slice.length - 1].end);
        const compactSpan = matchedSpan.replace(/[^A-Za-z0-9]/g, '');

        if (/^[\d.,\s]+$/.test(matchedSpan.trim()) || compactSpan.length < 2) {
          continue;
        }

        const isUpperSpan = isUppercaseAcronymSpan(matchedSpan);

        if (
          win === 1 &&
          (slice[0].norm.length < 2 || (!isUpperSpan && isCommonEnglishWord(slice[0].norm)))
        ) {
          continue;
        }

        if (
          win >= 2 &&
          !isUpperSpan &&
          slice.every((t) => t.raw.length === 1 && /^[a-z]$/.test(t.raw))
        ) {
          continue;
        }

        const allCommon = slice.every((t) => COMMON_ENGLISH_WORDS.has(t.norm));
        const isSpokenLetterDigits =
          win >= 2 &&
          slice.every(
            (t) => EXPLICIT_LETTER_HOMOPHONES.has(t.norm) || DIGIT_HOMOPHONES.has(t.norm),
          );
        if (win >= 2 && allCommon && !isUpperSpan && !isSpokenLetterDigits) {
          continue;
        }

        const normSpan = slice.map((t) => t.norm).join(' ');
        const hit = evaluateSpan(normSpan, { slice, matchedSpan, isUpperSpan, allCommon });
        if (hit) {
          recordMatch({
            canonical: hit.term.canonical,
            abbreviation: hit.term.abbreviation,
            definition: hit.term.definition,
            matchedSpan,
            utteranceId: utt.utteranceId,
            score: hit.score,
            matchSource: hit.matchSource,
            sourceTier: hit.term.sourceTier || 'explicit',
            entityType: hit.term.entityType || 'term',
          });
        }
      }
    }
  }

  const allMatches = Array.from(matchesByCanonical.values());
  const exactReserveTarget = Math.min(
    DEFAULT_EXACT_RESERVED_SLOTS,
    Math.floor((cap * DEFAULT_EXACT_RESERVED_SLOTS) / DEFAULT_MAX_MATCHES),
  );

  // Fill budget tier-by-tier so explicit terms are never crowded out by implicit tiers
  const selected = [];
  for (const tier of ['explicit', 'session-implicit', 'broad-implicit']) {
    const remainingBudget = Math.max(0, cap - selected.length);
    if (remainingBudget === 0) break;

    const tierMatches = allMatches.filter((m) => (m.sourceTier || 'explicit') === tier);
    if (tierMatches.length === 0) continue;

    const tierExact = tierMatches.filter((m) => m.matchSource === 'exact').toSorted(sortExactMatches);
    const tierFixes = tierMatches.filter((m) => m.matchSource !== 'exact').toSorted(sortFixMatches);

    if (tier === 'explicit') {
      const reservedExact = tierExact.slice(0, Math.min(remainingBudget, exactReserveTarget));
      const remainingForFixes = Math.max(0, remainingBudget - reservedExact.length);
      const chosenFixes = tierFixes.slice(0, remainingForFixes);
      const leftover = Math.max(0, remainingBudget - reservedExact.length - chosenFixes.length);
      const extraExact =
        leftover > 0
          ? tierExact.slice(reservedExact.length, reservedExact.length + leftover)
          : [];
      selected.push(...chosenFixes, ...reservedExact, ...extraExact);
    } else {
      const chosenFixes = tierFixes.slice(0, remainingBudget);
      const leftover = Math.max(0, remainingBudget - chosenFixes.length);
      const chosenExact = leftover > 0 ? tierExact.slice(0, leftover) : [];
      selected.push(...chosenFixes, ...chosenExact);
    }
  }

  const sorted = selected
    .slice(0, cap)
    .map((m) => ({
      canonical: m.canonical,
      abbreviation: m.abbreviation,
      definition: m.definition,
      matchedSpan: m.matchedSpan,
      utteranceIds: Array.from(m.utteranceIds),
      score: m.score,
      matchSource: m.matchSource,
    }));

  return GlossaryV1Schema.parse({
    schemaVersion: 'glossary.v1',
    totalIndexed: terms.length,
    matches: sorted,
  });
}

export async function listGlossaryEntries({
  configPath,
  sources = null,
  calendar = null,
  confusionPairsPath,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const { config, configPath: resolvedConfigPath } = await loadEnrichConfig({
    configPath,
    env,
    homeDir,
  });
  const effectiveSources = Array.isArray(sources) ? sources : config.glossary?.sources || [];
  const confusionPairsInfo = await loadConfusionPairs({
    config,
    configPath: resolvedConfigPath,
    confusionPairsPath,
    env,
    homeDir,
  });

  const { resolvedSources, preloadedCommandResults } = await fingerprintGlossaryInputs({
    sources: effectiveSources,
    calendar,
    confusionPairsInfo,
    homeDir,
    env,
  });

  const sourceTerms = await loadAllGlossaryTerms({
    resolvedSources,
    preloadedCommandResults,
    calendar,
    confusionPairs: [],
  });

  return {
    configPath: resolvedConfigPath,
    confusionPairsPath: resolveConfusionPairsPath({
      config,
      configPath: resolvedConfigPath,
      confusionPairsPath,
      env,
      homeDir,
    }),
    totalTerms: sourceTerms.length,
    totalConfusionPairs: confusionPairsInfo.pairs.length,
    terms: mergeGlossaryTerms([sourceTerms]),
    confusionPairs: confusionPairsInfo.pairs,
    calendarTermsCount: calendar ? extractCalendarTerms(calendar).length : 0,
  };
}

export { learnConfusionPair };

export function computeStringSha256(value) {
  return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex');
}
