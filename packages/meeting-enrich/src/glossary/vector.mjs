import { PANPHON_TABLE } from './phonetics.mjs';

export const VECTOR_DIM = 384;
const LEXICAL_DIMS = 256;
const FEATURE_COUNT = 24;
const MEAN_FEAT_OFFSET = LEXICAL_DIMS; // 256..279
const DELTA_FEAT_OFFSET = LEXICAL_DIMS + FEATURE_COUNT; // 280..303
const BIGRAM_FEAT_OFFSET = LEXICAL_DIMS + FEATURE_COUNT * 2; // 304..383
const BIGRAM_FEAT_DIMS = VECTOR_DIM - BIGRAM_FEAT_OFFSET; // 80

// PanPhon articulatory feature weights (24 features in canonical PANPHON_FEATURES order)
// [syl, son, cons, cont, delrel, lat, nas, strid, voi, ant, cor, lab, hi, lo, back, round, velaric, tense, long, hitone, hireg, sg, cg, distr]
const FEATURE_WEIGHTS = [
  3.0, // syl
  2.0, // son
  2.0, // cons
  1.5, // cont
  1.2, // delrel
  1.5, // lat
  1.8, // nas
  1.0, // strid
  0.7, // voi
  1.2, // ant
  1.3, // cor
  1.3, // lab
  1.1, // hi
  1.1, // lo
  1.1, // back
  1.0, // round
  0.5, // velaric
  0.6, // tense
  0.5, // long
  0.3, // hitone
  0.3, // hireg
  0.8, // sg
  0.5, // cg
  0.5, // distr
];

const SUBSTITUTION_NORM = 24.0;

function fnv1a32(str, seed = 0x811c9dc5) {
  let h = seed >>> 0;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h;
}

function addHashedFeature(vec, offset, bucketCount, key, weight) {
  const h1 = fnv1a32(key, 0x811c9dc5);
  const h2 = fnv1a32(key, 0x9e3779b1);
  const idx = offset + (h1 % bucketCount);
  const sign = (h2 & 1) === 0 ? 1 : -1;
  vec[idx] += sign * weight;
}

function extractLexicalGrams(phones) {
  const grams = [];
  const n = phones.length;
  if (n === 0) return grams;

  grams.push({ key: `^_${phones[0]}`, baseWeight: 0.8 });
  grams.push({ key: `${phones[n - 1]}_$`, baseWeight: 0.8 });

  for (let i = 0; i < n; i += 1) {
    grams.push({ key: `1:${phones[i]}`, baseWeight: 1.0 });
    if (i + 1 < n) {
      grams.push({ key: `2:${phones[i]}_${phones[i + 1]}`, baseWeight: 1.4 });
    }
    if (i + 2 < n) {
      grams.push({ key: `s:${phones[i]}_${phones[i + 2]}`, baseWeight: 0.9 });
    }
  }
  return grams;
}

/**
 * Compute smooth IDF weights across an array of ARPAbet phone sequences.
 */
export function computeIdfMap(phoneSequences) {
  const docFreq = new Map();
  const totalDocs = phoneSequences.length;
  for (const phones of phoneSequences) {
    if (!Array.isArray(phones) || phones.length === 0) continue;
    const seen = new Set();
    for (const { key } of extractLexicalGrams(phones)) {
      if (!seen.has(key)) {
        seen.add(key);
        docFreq.set(key, (docFreq.get(key) || 0) + 1);
      }
    }
  }

  const idfMap = {};
  for (const [key, df] of docFreq.entries()) {
    idfMap[key] = Math.log(1 + (totalDocs + 1) / (df + 1));
  }
  return idfMap;
}

/**
 * Project a stress-stripped ARPAbet phone sequence into an L2-normalized
 * Float32Array(384) combining IDF-weighted phoneme 1/2/skip-2-grams and
 * pooled 24D PanPhon articulatory feature bigrams.
 */
export function projectPhonesToVector(phones, idfMap = null) {
  const vec = new Float32Array(VECTOR_DIM);
  if (!Array.isArray(phones) || phones.length === 0) {
    return vec;
  }

  // 1. Lexical phoneme unigrams, bigrams, skip-1-bigrams, and boundary anchors ([0..255])
  const grams = extractLexicalGrams(phones);
  for (const { key, baseWeight } of grams) {
    const idf = idfMap && typeof idfMap[key] === 'number' ? idfMap[key] : 1.0;
    addHashedFeature(vec, 0, LEXICAL_DIMS, key, baseWeight * idf);
  }

  // 2. Pooled 24D PanPhon articulatory features & feature bigrams ([256..383])
  const featureRows = [];
  for (const phone of phones) {
    const row = PANPHON_TABLE[phone];
    if (row) featureRows.push(row);
  }

  if (featureRows.length > 0) {
    const count = featureRows.length;
    const artWeight = 0.75;
    for (let f = 0; f < FEATURE_COUNT; f += 1) {
      let sum = 0;
      for (let i = 0; i < count; i += 1) {
        sum += featureRows[i][f];
      }
      vec[MEAN_FEAT_OFFSET + f] = (sum / count) * artWeight;
    }

    const pairCount = Math.max(1, count - 1);
    for (let i = 0; i < count; i += 1) {
      const curr = featureRows[i];
      const next = i + 1 < count ? featureRows[i + 1] : curr;
      for (let f = 0; f < FEATURE_COUNT; f += 1) {
        if (i + 1 < count) {
          vec[DELTA_FEAT_OFFSET + f] += ((next[f] - curr[f]) / pairCount) * artWeight;
        }
        addHashedFeature(
          vec,
          BIGRAM_FEAT_OFFSET,
          BIGRAM_FEAT_DIMS,
          `art:${f}:${curr[f]}:${next[f]}`,
          (0.35 * FEATURE_WEIGHTS[f]) / count,
        );
      }
    }
  }

  // 3. L2 normalization
  let normSq = 0;
  for (let i = 0; i < VECTOR_DIM; i += 1) {
    normSq += vec[i] * vec[i];
  }
  if (normSq > 0) {
    const invNorm = 1 / Math.sqrt(normSq);
    for (let i = 0; i < VECTOR_DIM; i += 1) {
      vec[i] *= invNorm;
    }
  }

  return vec;
}

/**
 * Cosine similarity for two L2-normalized Float32Array(384) vectors.
 */
export function cosineSimilarity(vecA, vecB) {
  let dot = 0;
  for (let i = 0; i < VECTOR_DIM; i += 1) {
    dot += vecA[i] * vecB[i];
  }
  return dot;
}

export function packVectorBase64(vec) {
  const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
  return Buffer.from(bytes).toString('base64');
}

export function unpackVectorBase64(b64) {
  const buf = Buffer.from(b64, 'base64');
  const out = new Float32Array(VECTOR_DIM);
  new Uint8Array(out.buffer).set(buf.subarray(0, VECTOR_DIM * 4));
  return out;
}

export function phoneSubstitutionCost(phoneA, phoneB) {
  if (phoneA === phoneB) return 0;
  const vecA = PANPHON_TABLE[phoneA];
  const vecB = PANPHON_TABLE[phoneB];
  if (!vecA || !vecB) return 1.0;

  let diff = 0;
  for (let f = 0; f < FEATURE_COUNT; f += 1) {
    diff += Math.abs(vecA[f] - vecB[f]) * FEATURE_WEIGHTS[f];
  }
  return Math.min(1.15, diff / SUBSTITUTION_NORM);
}

export function phoneIndelCost(phone) {
  const vec = PANPHON_TABLE[phone];
  if (!vec) return 1.0;
  // Syllabic vowels carry higher weight so syllable omissions/insertions are penalized cleanly
  if (vec[0] === 1) return 1.15;
  // Glides / aspiration
  if (vec[2] === -1) return 0.85;
  return 0.95;
}

/**
 * PanPhon articulatory feature weighted Levenshtein edit distance between two
 * ARPAbet phone sequences.
 */
export function panphonWeightedEditDistance(phonesA, phonesB) {
  const m = phonesA.length;
  const n = phonesB.length;
  if (m === 0 && n === 0) return 0;

  let prev = new Float64Array(n + 1);
  let curr = new Float64Array(n + 1);

  for (let j = 1; j <= n; j += 1) {
    prev[j] = prev[j - 1] + phoneIndelCost(phonesB[j - 1]);
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = prev[0] + phoneIndelCost(phonesA[i - 1]);
    const delCost = phoneIndelCost(phonesA[i - 1]);
    for (let j = 1; j <= n; j += 1) {
      const insCost = phoneIndelCost(phonesB[j - 1]);
      const subCost = phoneSubstitutionCost(phonesA[i - 1], phonesB[j - 1]);
      const del = prev[j] + delCost;
      const ins = curr[j - 1] + insCost;
      const sub = prev[j - 1] + subCost;
      curr[j] = Math.min(del, ins, sub);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[n];
}

/**
 * Normalized similarity in [0, 1] derived from PanPhon weighted edit distance.
 */
export function panphonSimilarity(phonesA, phonesB) {
  const m = phonesA.length;
  const n = phonesB.length;
  if (m === 0 || n === 0) return 0;
  let maxLenCost = 0;
  const maxCostA = phonesA.reduce((acc, p) => acc + phoneIndelCost(p), 0);
  const maxCostB = phonesB.reduce((acc, p) => acc + phoneIndelCost(p), 0);
  maxLenCost = Math.max(maxCostA, maxCostB, Math.max(m, n));
  const dist = panphonWeightedEditDistance(phonesA, phonesB);
  return Math.max(0, Math.min(1, 1 - dist / maxLenCost));
}
