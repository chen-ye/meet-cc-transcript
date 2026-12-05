import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { loadEnrichConfig } from '../config.mjs';
import { normalizeTranscriptInput } from '../input.mjs';
import { GlossaryV1Schema } from '../schemas/glossary.mjs';
import {
  extractCalendarTerms,
  fingerprintGlossaryInputs,
  learnConfusionPair,
  loadAllGlossaryTerms,
  loadConfusionPairs,
  mergeGlossaryTerms,
  resolveConfusionPairsPath,
  writeFileAtomic,
} from './loaders.mjs';
import { expandTermVariants, textToArpabet } from './phonetics.mjs';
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

export const DEFAULT_MAX_MATCHES = 40;
export const DEFAULT_SIMILARITY_THRESHOLD = 0.8;
export const DEFAULT_TOP_K = 15;

const MATCH_SOURCE_PRIORITY = Object.freeze({
  'confusion-pair': 4,
  exact: 3,
  initialism: 2,
  phonetic: 1,
});

const STOPWORDS_1W = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'but',
  'if',
  'of',
  'in',
  'on',
  'at',
  'to',
  'for',
  'by',
  'with',
  'from',
  'as',
  'is',
  'are',
  'was',
  'were',
  'be',
  'been',
  'being',
  'have',
  'has',
  'had',
  'do',
  'does',
  'did',
  'will',
  'would',
  'could',
  'should',
  'may',
  'might',
  'must',
  'can',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'i',
  'me',
  'my',
  'we',
  'us',
  'our',
  'you',
  'your',
  'he',
  'him',
  'his',
  'she',
  'her',
  'they',
  'them',
  'their',
  'so',
  'no',
  'not',
  'yes',
  'ok',
  'okay',
  'uh',
  'um',
  'oh',
  'ah',
  'well',
  'like',
  'just',
  'very',
  'too',
  'also',
  'here',
  'there',
  'now',
  'then',
  'when',
  'where',
  'why',
  'how',
  'who',
  'what',
  'which',
  'all',
  'any',
  'some',
  'more',
  'most',
  'much',
  'many',
  'one',
  'two',
  'get',
  'got',
  'go',
  'going',
  'went',
  'say',
  'said',
  'see',
  'saw',
  'know',
  'knew',
  'think',
  'thought',
  'make',
  'made',
  'take',
  'took',
  'come',
  'came',
  'look',
  'want',
  'use',
  'used',
]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeUtterance(text) {
  const tokens = [];
  const re = /[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    tokens.push({
      raw: m[0],
      norm: m[0].toLowerCase(),
      start: m.index,
      end: m.index + m[0].length,
    });
  }
  return tokens;
}

function findBoundaryMatch(text, needle, { caseSensitive = false } = {}) {
  if (!text || !needle) return null;
  const escaped = escapeRegExp(needle.trim()).replace(/\s+/g, '\\s+');
  const flags = caseSensitive ? '' : 'i';
  const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, flags);
  const m = re.exec(text);
  return m ? m[0] : null;
}

function isShortAllCapsAcronym(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed || /\s/.test(trimmed)) return false;
  const compact = trimmed.replace(/[.-]+/g, '');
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

/**
 * Build or load a cached ARPAbet + PanPhon 384-D vector glossary index.
 */
export async function buildOrLoadGlossaryIndex({
  config = null,
  configPath,
  sources = null,
  calendar = null,
  confusionPairsPath,
  cacheDir = null,
  noCache = false,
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

  const confusionPairsInfo = await loadConfusionPairs({
    config: activeConfig,
    configPath: activeConfigPath,
    confusionPairsPath,
    env,
    homeDir,
  });

  const { sourceHash, resolvedSources, preloadedCommandResults } = await fingerprintGlossaryInputs({
    sources: effectiveSources,
    calendar,
    confusionPairsInfo,
    homeDir,
    env,
  });

  const cachePath = path.join(effectiveCacheDir, `glossary-index-${sourceHash}.json`);

  if (!noCache) {
    try {
      const cachedRaw = await fsp.readFile(cachePath, 'utf8');
      const cached = JSON.parse(cachedRaw);
      if (
        cached &&
        cached.schemaVersion === 'glossary-index.v1' &&
        cached.sourceHash === sourceHash &&
        Array.isArray(cached.terms) &&
        Array.isArray(cached.variants) &&
        cached.idfMap &&
        typeof cached.idfMap === 'object'
      ) {
        const variants = cached.variants.map((v) => ({
          termIndex: v.termIndex,
          phones: v.phones,
          kind: v.kind,
          label: v.label,
          vector: unpackVectorBase64(v.vecB64),
        }));
        return {
          schemaVersion: 'glossary-index.v1',
          sourceHash,
          cachePath,
          cacheHit: true,
          terms: cached.terms,
          idfMap: cached.idfMap,
          variants,
          confusionPairs: confusionPairsInfo.pairs,
          confusionPairsPath: confusionPairsInfo.path,
        };
      }
    } catch {
      // Cache miss or corrupt cache file: rebuild cleanly below
    }
  }

  const terms = await loadAllGlossaryTerms({
    resolvedSources,
    preloadedCommandResults,
    calendar,
    confusionPairs: confusionPairsInfo.pairs,
  });

  const rawVariants = [];
  for (let termIndex = 0; termIndex < terms.length; termIndex += 1) {
    const term = terms[termIndex];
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

  const idfMap = computeIdfMap(rawVariants.map((v) => v.phones));
  const variants = rawVariants.map((v) => ({
    ...v,
    vector: projectPhonesToVector(v.phones, idfMap),
  }));

  if (!noCache) {
    const serializable = {
      schemaVersion: 'glossary-index.v1',
      sourceHash,
      createdAt: new Date().toISOString(),
      totalTerms: terms.length,
      terms,
      idfMap,
      variants: variants.map((v) => ({
        termIndex: v.termIndex,
        phones: v.phones,
        kind: v.kind,
        label: v.label,
        vecB64: packVectorBase64(v.vector),
      })),
    };
    await writeFileAtomic(cachePath, `${JSON.stringify(serializable)}\n`);
  }

  return {
    schemaVersion: 'glossary-index.v1',
    sourceHash,
    cachePath,
    cacheHit: false,
    terms,
    idfMap,
    variants,
    confusionPairs: confusionPairsInfo.pairs,
    confusionPairsPath: confusionPairsInfo.path,
  };
}

function isIdentityExact(m) {
  return (
    m.matchSource === 'exact' &&
    typeof m.matchedSpan === 'string' &&
    typeof m.canonical === 'string' &&
    m.matchedSpan.trim().toLowerCase() === m.canonical.trim().toLowerCase()
  );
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
  for (let i = 0; i < terms.length; i += 1) {
    termByCanonicalLower.set(terms[i].canonical.toLowerCase(), terms[i]);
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
      });
      return;
    }

    existing.utteranceIds.add(utteranceId);
    if (!existing.abbreviation && abbreviation) existing.abbreviation = abbreviation;
    if (!existing.definition && definition) existing.definition = definition;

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
    const candidates = [term.canonical, term.abbreviation, ...(term.aliases || [])].filter(
      (s) => typeof s === 'string' && s.trim().length >= 2,
    );
    const uniqueCandidates = [...new Set(candidates)];
    const hasShortAcronym =
      isShortAllCapsAcronym(term.canonical) || isShortAllCapsAcronym(term.abbreviation);
    for (const cand of uniqueCandidates) {
      const trimmed = cand.trim();
      const compact = trimmed.replace(/[.-]+/g, '');
      const isShortAllCaps =
        compact.length <= 5 &&
        compact === compact.toUpperCase() &&
        /[A-Z]/.test(compact) &&
        !/\s/.test(trimmed);
      const isLowerForShortAcronym =
        hasShortAcronym &&
        !/\s/.test(trimmed) &&
        compact.length <= 4 &&
        !isUppercaseAcronymSpan(trimmed) &&
        (trimmed.toLowerCase() === (term.abbreviation || '').trim().toLowerCase() ||
          trimmed.toLowerCase() === (term.canonical || '').trim().toLowerCase());
      if (isLowerForShortAcronym) {
        continue;
      }
      exactRules.push({
        term,
        needle: cand,
        caseSensitive: isShortAllCaps,
        requiresUppercaseAcronym: hasShortAcronym && isShortAllCaps && compact.length <= 4,
      });
    }
  }

  // Span lookup cache across utterances: cacheKey -> bestMatch | null
  const spanResultCache = new Map();

  const evaluateSpan = (normSpan, { allowShortAcronymPhonetic = true } = {}) => {
    const cacheKey = `${allowShortAcronymPhonetic ? '1' : '0'}:${normSpan}`;
    if (spanResultCache.has(cacheKey)) {
      return spanResultCache.get(cacheKey);
    }

    const phones = textToArpabet(normSpan);
    if (phones.length < 2 || variants.length === 0) {
      spanResultCache.set(cacheKey, null);
      return null;
    }

    const queryVec = projectPhonesToVector(phones, idfMap);

    // Brute-force cosine kNN -> top-K (15)
    const top = [];
    for (let i = 0; i < variants.length; i += 1) {
      const v = variants[i];
      if (!allowShortAcronymPhonetic && isShortAcronymVariant(v, terms[v.termIndex])) {
        continue;
      }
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

    if (top.length === 0) {
      spanResultCache.set(cacheKey, null);
      return null;
    }

    // Rerank top-K via PanPhon articulatory feature weighted Levenshtein edit distance
    let best = null;
    for (const cand of top) {
      const pSim = panphonSimilarity(phones, cand.variant.phones);
      if (pSim < threshold - 0.02) continue;

      let finalScore;
      let matchSource;
      if (cand.variant.kind === 'initialism' && pSim >= 0.995) {
        finalScore = 1.0;
        matchSource = 'initialism';
      } else if (cand.variant.kind === 'initialism') {
        finalScore = pSim;
        matchSource = 'initialism';
      } else {
        finalScore = 0.2 * cand.cos + 0.8 * pSim;
        matchSource = 'phonetic';
      }

      if (finalScore < threshold) continue;
      if (
        !best ||
        finalScore > best.score ||
        (finalScore === best.score &&
          (MATCH_SOURCE_PRIORITY[matchSource] || 0) >
            (MATCH_SOURCE_PRIORITY[best.matchSource] || 0))
      ) {
        best = {
          term: terms[cand.variant.termIndex],
          score: finalScore,
          matchSource,
        };
      }
    }

    spanResultCache.set(cacheKey, best);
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
        });
      }
    }

    // 2. Exact term / abbreviation matches (score 1.0)
    for (const rule of exactRules) {
      const hit = findBoundaryMatch(text, rule.needle, { caseSensitive: rule.caseSensitive });
      if (hit) {
        if (rule.requiresUppercaseAcronym && !isUppercaseAcronymSpan(hit)) {
          continue;
        }
        recordMatch({
          canonical: rule.term.canonical,
          abbreviation: rule.term.abbreviation,
          definition: rule.term.definition,
          matchedSpan: hit,
          utteranceId: utt.utteranceId,
          score: 1.0,
          matchSource: 'exact',
        });
      }
    }

    // 3. Sliding 1-5 word caption spans -> ARPAbet -> 384D cosine kNN -> Top-15 PanPhon rerank
    const tokens = tokenizeUtterance(text);
    for (let startIdx = 0; startIdx < tokens.length; startIdx += 1) {
      const maxWin = Math.min(5, tokens.length - startIdx);
      for (let win = 1; win <= maxWin; win += 1) {
        const slice = tokens.slice(startIdx, startIdx + win);
        if (win === 1 && STOPWORDS_1W.has(slice[0].norm)) {
          continue;
        }
        const matchedSpan = text.slice(slice[0].start, slice[slice.length - 1].end);
        const allowShortAcronymPhonetic = win > 1 || isUppercaseAcronymSpan(matchedSpan);
        const normSpan = slice.map((t) => t.norm).join(' ');
        const hit = evaluateSpan(normSpan, { allowShortAcronymPhonetic });
        if (hit) {
          recordMatch({
            canonical: hit.term.canonical,
            abbreviation: hit.term.abbreviation,
            definition: hit.term.definition,
            matchedSpan,
            utteranceId: utt.utteranceId,
            score: hit.score,
            matchSource: hit.matchSource,
          });
        }
      }
    }
  }

  const sorted = Array.from(matchesByCanonical.values())
    .toSorted((a, b) => {
      const aIdExact = isIdentityExact(a);
      const bIdExact = isIdentityExact(b);
      if (aIdExact !== bIdExact) return aIdExact ? 1 : -1;
      if (b.score !== a.score) return b.score - a.score;
      if (b.priority !== a.priority) return b.priority - a.priority;
      if (b.utteranceIds.size !== a.utteranceIds.size) {
        return b.utteranceIds.size - a.utteranceIds.size;
      }
      return a.canonical.localeCompare(b.canonical);
    })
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
