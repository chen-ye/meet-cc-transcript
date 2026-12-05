import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { toARPABET } = require('phonemize');

const PHONEMIZE_EN_DIR = path.join(path.dirname(require.resolve('phonemize')), 'en');
const PHONEMIZE_EN_WORDS = new Set([
  ...Object.keys(JSON.parse(fs.readFileSync(path.join(PHONEMIZE_EN_DIR, 'exceptions.json'), 'utf8'))),
  ...Object.keys(JSON.parse(fs.readFileSync(path.join(PHONEMIZE_EN_DIR, 'homographs.json'), 'utf8'))),
]);

const OBJECT_PROTOTYPE_KEYS = new Set(
  Object.getOwnPropertyNames(Object.prototype).flatMap((k) => [k, k.toLowerCase()]),
);

let cachedSystemDictWords = null;
function getSystemDictWords() {
  if (cachedSystemDictWords !== null) return cachedSystemDictWords;
  const loaded = new Set();
  for (const dictPath of ['/usr/share/dict/words', '/usr/dict/words']) {
    try {
      if (!fs.existsSync(dictPath)) continue;
      const raw = fs.readFileSync(dictPath, 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        const w = line.trim().toLowerCase();
        if (w && /^[a-z]+$/.test(w)) loaded.add(w);
      }
      if (loaded.size > 0) break;
    } catch {
      // Optional OS dictionary unavailable; continue with built-in lexicons
    }
  }
  cachedSystemDictWords = loaded;
  return cachedSystemDictWords;
}

/**
 * Curated ~480 common English stopwords, function words, and short prose words
 * that should not match single-word glossary acronyms/terms via phonetics or
 * lowercase exact matches, nor form pure-stopword multi-word false positives.
 */
export const COMMON_ENGLISH_WORDS = new Set([
  // Articles, determiners, quantifiers
  'a', 'an', 'the', 'this', 'that', 'these', 'those', 'some', 'any', 'no', 'every', 'each',
  'either', 'neither', 'all', 'both', 'half', 'much', 'many', 'more', 'most', 'few', 'fewer',
  'fewest', 'little', 'less', 'least', 'several', 'such', 'what', 'whatever', 'which', 'whichever',
  'whose', 'another', 'other', 'others', 'enough', 'plenty',
  // Pronouns & contractions
  'i', 'me', 'my', 'mine', 'myself', 'we', 'us', 'our', 'ours', 'ourselves',
  'you', 'your', 'yours', 'yourself', 'yourselves', 'he', 'him', 'his', 'himself',
  'she', 'her', 'hers', 'herself', 'it', 'its', 'itself', 'they', 'them', 'their',
  'theirs', 'themselves', 'who', 'whom', 'someone', 'somebody', 'something', 'anyone',
  'anybody', 'anything', 'everyone', 'everybody', 'everything', 'noone', 'nobody', 'nothing',
  "i'm", "i've", "i'll", "i'd", "we're", "we've", "we'll", "we'd", "you're", "you've",
  "you'll", "you'd", "he's", "he'll", "he'd", "she's", "she'll", "she'd", "it's", "it'll",
  "they're", "they've", "they'll", "they'd", "that's", "there's", "here's", "what's", "who's",
  "don't", "doesn't", "didn't", "isn't", "aren't", "wasn't", "weren't", "haven't", "hasn't",
  "hadn't", "won't", "wouldn't", "can't", "cannot", "couldn't", "shouldn't", "mustn't", "let's",
  // Prepositions & particles
  'about', 'above', 'across', 'after', 'against', 'along', 'among', 'around', 'as', 'at',
  'before', 'behind', 'below', 'beneath', 'beside', 'between', 'beyond', 'by', 'down',
  'during', 'except', 'for', 'from', 'in', 'inside', 'into', 'like', 'near', 'of', 'off',
  'on', 'onto', 'out', 'outside', 'over', 'past', 'per', 'plus', 'since', 'through',
  'throughout', 'till', 'to', 'toward', 'towards', 'under', 'until', 'up', 'upon', 'via',
  'with', 'within', 'without',
  // Conjunctions
  'and', 'or', 'but', 'nor', 'so', 'yet', 'if', 'unless', 'although', 'though', 'while',
  'whereas', 'because', 'whether', 'than', 'once',
  // Auxiliaries & modals
  'am', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'have', 'has', 'had', 'having',
  'do', 'does', 'did', 'doing', 'done', 'will', 'would', 'shall', 'should', 'can', 'could',
  'may', 'might', 'must', 'ought',
  // Interrogatives, adverbs, discourse markers & fillers
  'how', 'when', 'where', 'why', 'here', 'there', 'now', 'then', 'today', 'tomorrow',
  'yesterday', 'soon', 'later', 'already', 'always', 'never', 'often', 'sometimes', 'usually',
  'rarely', 'seldom', 'still', 'just', 'only', 'even', 'also', 'too', 'very', 'quite',
  'rather', 'pretty', 'really', 'actually', 'basically', 'literally', 'maybe', 'perhaps',
  'probably', 'possibly', 'definitely', 'certainly', 'surely', 'obviously', 'clearly',
  'well', 'yes', 'yeah', 'yep', 'nah', 'nope', 'not', 'ok', 'okay', 'alright', 'right',
  'uh', 'um', 'umm', 'uhh', 'oh', 'ah', 'hmm', 'hm', 'huh', 'hey', 'hi', 'hello', 'bye',
  'please', 'thanks', 'thank', 'sorry', 'sure', 'fine', 'great', 'good', 'bad', 'nice',
  'again', 'away', 'back', 'else', 'ever', 'far', 'fast', 'hard', 'high', 'low', 'almost',
  'nearly', 'together', 'alone', 'ahead', 'instead', 'however', 'therefore', 'thus', 'anyway',
  // Numbers
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'hundred', 'thousand', 'million', 'first', 'second', 'third',
  // Common verbs & inflections
  'add', 'added', 'adding', 'adds', 'allow', 'allowed', 'ask', 'asked', 'asking', 'asks',
  'become', 'became', 'begin', 'began', 'begun', 'believe', 'bring', 'brought', 'build',
  'built', 'building', 'builds', 'buy', 'call', 'called', 'calling', 'calls', 'came', 'come',
  'comes', 'coming', 'change', 'changed', 'changes', 'check', 'checked', 'checking', 'checks',
  'choose', 'chose', 'clean', 'close', 'closed', 'consider', 'continue', 'create', 'created',
  'cut', 'decide', 'decided', 'end', 'ended', 'ends', 'expect', 'feel', 'felt', 'find',
  'found', 'finding', 'finds', 'follow', 'followed', 'get', 'gets', 'getting', 'got', 'gotten',
  'give', 'gave', 'given', 'gives', 'giving', 'go', 'goes', 'going', 'gone', 'went',
  'grow', 'guess', 'happen', 'happened', 'happens', 'hear', 'heard', 'help', 'helped', 'helps',
  'hold', 'held', 'hope', 'keep', 'keeps', 'kept', 'know', 'knew', 'known', 'knows',
  'knowing', 'lead', 'learn', 'leave', 'left', 'let', 'lets', 'live', 'load', 'loaded',
  'loading', 'loads', 'look', 'looked', 'looking', 'looks', 'lose', 'lost', 'love',
  'made', 'make', 'makes', 'making', 'mean', 'meant', 'means', 'meet', 'met', 'move',
  'moved', 'moves', 'moving', 'need', 'needed', 'needs', 'open', 'opened', 'pass', 'passed',
  'pay', 'paid', 'pick', 'picked', 'plan', 'planned', 'planning', 'plans', 'play', 'played',
  'pull', 'pulled', 'push', 'pushed', 'put', 'puts', 'putting', 'read', 'remember', 'remove',
  'removed', 'report', 'run', 'running', 'runs', 'ran', 'said', 'say', 'saying', 'says',
  'saw', 'see', 'seeing', 'seen', 'sees', 'seem', 'seemed', 'seems', 'send', 'sent', 'serve',
  'set', 'sets', 'setting', 'show', 'showed', 'shown', 'shows', 'sit', 'sat', 'speak', 'spoke',
  'spend', 'spent', 'stand', 'standing', 'stands', 'stood', 'start', 'started', 'starting',
  'starts', 'stay', 'stayed', 'stop', 'stopped', 'support', 'take', 'taken', 'takes', 'taking',
  'took', 'talk', 'talked', 'talking', 'talks', 'tell', 'telling', 'tells', 'told', 'test',
  'tested', 'testing', 'tests', 'think', 'thinking', 'thinks', 'thought', 'try', 'tried',
  'tries', 'trying', 'turn', 'turned', 'understand', 'update', 'updated', 'use', 'used',
  'uses', 'using', 'wait', 'waited', 'waiting', 'walk', 'want', 'wanted', 'wants', 'watch',
  'work', 'worked', 'working', 'works', 'write', 'wrote', 'written',
  // Common nouns, verbs & adjectives prone to short-acronym / tech collisions
  'air', 'airs', 'analysis', 'architecture', 'area', 'arm', 'arms', 'async', 'based', 'beast', 'best', 'bit',
  'bits', 'box', 'bug', 'bugs', 'butt', 'call', 'calls', 'car', 'case', 'cases', 'cat', 'cats',
  'code', 'commit', 'configuration', 'control', 'cost', 'current', 'damn', 'data', 'day', 'days', 'design',
  'development', 'ditch', 'ditching', 'doc', 'docs', 'dog', 'door', 'example', 'expected', 'fact', 'file',
  'files', 'form', 'full', 'game', 'gonna', 'ground', 'group', 'hand', 'hard', 'head', 'hill',
  'hills', 'home', 'hour', 'hours', 'idea', 'implementation', 'issue', 'issues', 'item', 'items',
  'job', 'jobs', 'key', 'keys', 'kind', 'last', 'latch', 'latching', 'late', 'line', 'lines',
  'link', 'links', 'list', 'lists', 'lock', 'locks', 'log', 'logged', 'logging', 'logs', 'long',
  'lot', 'lots', 'main', 'man', 'men', 'map', 'mapped', 'mapping', 'maps', 'mind', 'mode',
  'month', 'months', 'name', 'names', 'new', 'next', 'night', 'note', 'notes', 'number',
  'numbers', 'old', 'open', 'operation', 'operator', 'operators', 'order', 'own', 'page', 'pages',
  'panel', 'part', 'parts', 'path', 'paths', 'people', 'person', 'place', 'point', 'points',
  'port', 'ports', 'position', 'positions', 'post', 'power', 'problem', 'problems', 'product',
  'real', 'reason', 'rest', 'result', 'review', 'room', 'same', 'school', 'server', 'servers',
  'side', 'sift', 'sign', 'sir', 'small', 'software', 'sort', 'space', 'spaces', 'star',
  'starred', 'starring', 'stars', 'state', 'states', 'step', 'steps', 'story', 'stuff', 'suck',
  'system', 'systems', 'table', 'tables', 'tail', 'tails', 'task', 'tasks', 'team', 'teams',
  'term', 'terms', 'thing', 'things', 'tight', 'time', 'times', 'tool', 'tools', 'top', 'type',
  'types', 'unit', 'units', 'usability', 'user', 'users', 'value', 'values', 'view', 'views',
  'way', 'ways', 'week', 'weeks', 'word', 'words', 'world', 'year', 'years', 'young',
]);

export function isPhonemizeDictionaryWord(word) {
  if (typeof word !== 'string') return false;
  return PHONEMIZE_EN_WORDS.has(word.trim().toLowerCase());
}

export function isCommonEnglishWord(word) {
  if (typeof word !== 'string') return false;
  const lower = word.trim().toLowerCase();
  if (!lower) return false;
  return COMMON_ENGLISH_WORDS.has(lower) || PHONEMIZE_EN_WORDS.has(lower);
}

function hasLexiconEntry(lower) {
  if (!lower) return false;
  if (COMMON_ENGLISH_WORDS.has(lower) || PHONEMIZE_EN_WORDS.has(lower)) return true;
  const sysDict = getSystemDictWords();
  return sysDict.size > 0 && sysDict.has(lower);
}

/**
 * Check whether a single alphabetic word (or its basic singular/inflected form)
 * is a standard English dictionary word.
 */
export function isStandardEnglishWord(word) {
  if (typeof word !== 'string') return false;
  const lower = word.trim().toLowerCase();
  if (!lower || !/^[a-z]+$/.test(lower)) return false;
  if (hasLexiconEntry(lower)) return true;

  if (lower.length > 4 && lower.endsWith('ies') && hasLexiconEntry(`${lower.slice(0, -3)}y`)) {
    return true;
  }
  if (lower.length > 3 && lower.endsWith('es') && hasLexiconEntry(lower.slice(0, -2))) {
    return true;
  }
  if (lower.length > 3 && lower.endsWith('s') && hasLexiconEntry(lower.slice(0, -1))) {
    return true;
  }
  if (lower.length > 5 && lower.endsWith('ing')) {
    const stem = lower.slice(0, -3);
    if (hasLexiconEntry(stem) || hasLexiconEntry(`${stem}e`)) return true;
  }
  if (lower.length > 4 && lower.endsWith('ed')) {
    const stem = lower.slice(0, -2);
    if (hasLexiconEntry(stem) || hasLexiconEntry(`${stem}e`)) return true;
  }
  return false;
}

const PANPHON_RAW = JSON.parse(
  fs.readFileSync(new URL('./panphon-table.json', import.meta.url), 'utf8'),
);

export const PANPHON_FEATURES = Object.freeze([...PANPHON_RAW.features]);
export const PANPHON_TABLE = Object.freeze(
  Object.fromEntries(
    Object.entries(PANPHON_RAW.phones).map(([phone, vec]) => [phone, Object.freeze([...vec])]),
  ),
);
export const ARPABET_39 = Object.freeze(Object.keys(PANPHON_TABLE));
export const ARPABET_39_SET = new Set(ARPABET_39);

const EXTRA_PHONE_MAP = Object.freeze({
  AX: ['AH'],
  AXR: ['ER'],
  EL: ['L'],
  EM: ['AH', 'M'],
  EN: ['AH', 'N'],
  IN: ['IH', 'N'],
  UN: ['UH', 'N'],
  SAW: ['AO'],
  TS: ['T', 'S'],
  KH: ['K'],
  PH: ['P'],
  DX: ['T'],
  NX: ['N'],
  Q: ['T'],
});

export const LETTER_ARPABET = Object.freeze({
  A: ['EY'],
  B: ['B', 'IY'],
  C: ['S', 'IY'],
  D: ['D', 'IY'],
  E: ['IY'],
  F: ['EH', 'F'],
  G: ['JH', 'IY'],
  H: ['EY', 'CH'],
  I: ['AY'],
  J: ['JH', 'EY'],
  K: ['K', 'EY'],
  L: ['EH', 'L'],
  M: ['EH', 'M'],
  N: ['EH', 'N'],
  O: ['OW'],
  P: ['P', 'IY'],
  Q: ['K', 'Y', 'UW'],
  R: ['AA', 'R'],
  S: ['EH', 'S'],
  T: ['T', 'IY'],
  U: ['Y', 'UW'],
  V: ['V', 'IY'],
  W: ['D', 'AH', 'B', 'AH', 'L', 'Y', 'UW'],
  X: ['EH', 'K', 'S'],
  Y: ['W', 'AY'],
  Z: ['Z', 'IY'],
});

export const DIGIT_ARPABET = Object.freeze({
  0: ['Z', 'IH', 'R', 'OW'],
  1: ['W', 'AH', 'N'],
  2: ['T', 'UW'],
  3: ['TH', 'R', 'IY'],
  4: ['F', 'AO', 'R'],
  5: ['F', 'AY', 'V'],
  6: ['S', 'IH', 'K', 'S'],
  7: ['S', 'EH', 'V', 'AH', 'N'],
  8: ['EY', 'T'],
  9: ['N', 'AY', 'N'],
});

/**
 * Normalize raw ARPAbet text output from `phonemize` `toARPABET()` into
 * canonical stress-stripped 39-phone ARPAbet tokens.
 */
export function normalizeArpabetTokens(arpabetText) {
  if (typeof arpabetText !== 'string' || !arpabetText.trim()) return [];
  const rawTokens = arpabetText
    .replace(/[012]/g, '')
    .toUpperCase()
    .split(/[^A-Z]+/)
    .filter(Boolean);

  const phones = [];
  for (const tok of rawTokens) {
    if (ARPABET_39_SET.has(tok)) {
      phones.push(tok);
    } else if (EXTRA_PHONE_MAP[tok]) {
      phones.push(...EXTRA_PHONE_MAP[tok]);
    }
  }
  return phones;
}

function sanitizePhonemizeSegment(seg) {
  if (!seg) return seg;
  const lower = seg.toLowerCase();
  if (lower === 'constructor') return 'con structor';
  if (lower === '__proto__' || lower === 'proto__') return 'proto';
  if (OBJECT_PROTOTYPE_KEYS.has(lower) || OBJECT_PROTOTYPE_KEYS.has(seg)) {
    if (seg.length <= 2) return seg.split('').join(' ');
    const mid = Math.ceil(seg.length / 2);
    return `${seg.slice(0, mid)} ${seg.slice(mid)}`;
  }
  return seg;
}

function sanitizeTokenForPhonemize(w) {
  if (!w) return w;
  if (w.includes('-')) {
    return w.split('-').map(sanitizePhonemizeSegment).join('-');
  }
  return sanitizePhonemizeSegment(w);
}

function safeToArpabet(text) {
  if (!text) return '';
  try {
    const res = toARPABET(text, { stripStress: true });
    if (typeof res === 'string' && !res.includes('AB JH EH K T')) {
      return res;
    }
  } catch {
    // Fall back to per-token invocation below
  }
  const parts = [];
  for (const tok of text.split(/\s+/)) {
    const safeTok = sanitizeTokenForPhonemize(tok);
    if (!safeTok) continue;
    try {
      const tokRes = toARPABET(safeTok, { stripStress: true });
      if (typeof tokRes === 'string' && tokRes.trim() && !tokRes.includes('AB JH EH K T')) {
        parts.push(tokRes.trim());
      }
    } catch {
      // Skip unphonemizable token safely
    }
  }
  return parts.join(' ');
}

/**
 * Convert text to stress-stripped 39-phone ARPAbet array using `phonemize`'s
 * `toARPABET()`.
 */
export function textToArpabet(text) {
  if (typeof text !== 'string') return [];
  const cleaned = text
    .replace(/\S*\*\S*/g, ' ')
    .replace(/([A-Za-z0-9])\+\+(?![A-Za-z0-9])/g, '$1 plus plus')
    .replace(/([A-Za-z])#(?![A-Za-z0-9])/g, '$1 sharp')
    .replace(/[^\p{L}\p{N}\s'-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return [];
  // Normalize OOV trailing-q abbreviations (e.g. req, faq, seq, freq, uniq) so phonemize preserves /K/
  // and guard Object.prototype keys (e.g. "constructor", "__proto__") from hitting phonemize's plain {} map
  const normalized = cleaned
    .split(' ')
    .map((w) => {
      const guarded = sanitizeTokenForPhonemize(w);
      if (/[A-Za-z]q$/i.test(guarded) && !PHONEMIZE_EN_WORDS.has(guarded.toLowerCase())) {
        return `${guarded.slice(0, -1)}k`;
      }
      return guarded;
    })
    .join(' ');
  const raw = safeToArpabet(normalized);
  return normalizeArpabetTokens(raw);
}

export function countSyllabicPhones(phones) {
  if (!Array.isArray(phones)) return 0;
  let count = 0;
  for (const p of phones) {
    const vec = PANPHON_TABLE[p];
    if (vec && vec[0] === 1) count += 1;
  }
  return count;
}

export function isPronounceableAcronymPhones(phones) {
  return Array.isArray(phones) && phones.length >= 4 && countSyllabicPhones(phones) >= 2;
}

/**
 * Expand a short alphanumeric token into letter-by-letter / digit-by-digit
 * ARPAbet phones (e.g. "SDK" -> EH S D IY K EY, "C2" -> S IY T UW).
 */
export function expandInitialism(token) {
  if (typeof token !== 'string') return [];
  const chars = token.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!chars || chars.length > 10) return [];
  const out = [];
  for (const ch of chars) {
    if (LETTER_ARPABET[ch]) {
      out.push(...LETTER_ARPABET[ch]);
    } else if (DIGIT_ARPABET[ch]) {
      out.push(...DIGIT_ARPABET[ch]);
    }
  }
  return out;
}

/**
 * Split a compound identifier on hyphens, underscores, slashes, spaces,
 * CamelCase transitions, and digit transitions (e.g. "K-Sync" -> ["K", "Sync"],
 * "NavData2" -> ["Nav", "Data", "2"]).
 */
export function splitCompoundSegments(text) {
  if (typeof text !== 'string') return [];
  const spaced = text
    .replace(/[-_/.]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([A-Za-z])([0-9])/g, '$1 $2')
    .replace(/([0-9])([A-Za-z])/g, '$1 $2');

  return spaced
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function isInitialismCandidate(seg) {
  if (!seg) return false;
  if (/^[0-9]+$/.test(seg)) return seg.length <= 3;
  if (/^[A-Z0-9]{1,8}$/.test(seg) && /[A-Z]/.test(seg)) {
    // Single uppercase letter or all-caps/digits segment
    if (seg.length === 1) return true;
    if (/[0-9]/.test(seg)) return true;
    // All-caps without vowels or short <= 5 uppercase acronym
    return seg.length <= 5;
  }
  if (/^[A-Za-z0-9]{2,5}$/.test(seg)) {
    const upperCount = (seg.match(/[A-Z]/g) || []).length;
    if (upperCount >= 2 || (upperCount >= 1 && /[0-9]/.test(seg))) {
      return true;
    }
  }
  return false;
}

/**
 * Generate deduplicated spoken ARPAbet variants for a glossary term entry:
 *   (A) Word G2P (`toARPABET`)
 *   (B) Initialism letter/digit expansion (`SDK -> EH S D IY K EY`, `C2 -> S IY T UW`)
 *   (C) Split-compound / hyphen / CamelCase (`K-Sync -> K EY S IH NG K`, `FastReq -> F AE S T R EH K`)
 */
export function expandTermVariants({ canonical = '', abbreviation = null, aliases = [] } = {}) {
  const variants = [];
  const seen = new Set();

  const addVariant = (phones, kind, label) => {
    if (!Array.isArray(phones) || phones.length === 0) return;
    const key = phones.join(' ');
    if (seen.has(key)) return;
    seen.add(key);
    variants.push({ phones, key, kind, label });
  };

  const candidates = [];
  if (typeof canonical === 'string' && canonical.trim()) {
    candidates.push({ text: canonical.trim(), isAbbrev: false });
  }
  if (typeof abbreviation === 'string' && abbreviation.trim()) {
    candidates.push({ text: abbreviation.trim(), isAbbrev: true });
  }
  if (Array.isArray(aliases)) {
    for (const a of aliases) {
      if (typeof a === 'string' && a.trim()) {
        candidates.push({ text: a.trim(), isAbbrev: false });
      }
    }
  }

  for (const { text, isAbbrev } of candidates) {
    const compact = text.replace(/[-_.\s]+/g, '');
    const hasSeparator = /[-_.\s]/.test(text);
    const allowInitialism =
      compact.length >= 2 &&
      compact.length <= 8 &&
      /^[A-Za-z0-9]+$/.test(compact) &&
      (isAbbrev ||
        (!hasSeparator
          ? isInitialismCandidate(compact)
          : /^[A-Z0-9]{2,5}$/.test(compact) && /[A-Z]/.test(compact)));
    const initPhones = allowInitialism ? expandInitialism(compact) : [];
    const isShortAcronym = allowInitialism && compact.length <= 5;

    // (B) Initialism letter/digit expansion (registered first so exact initialism G2P keeps kind='initialism')
    if (initPhones.length > 0) {
      addVariant(initPhones, 'initialism', `${text}:init`);
    }

    // (A) Word G2P: for short acronyms (<= 5 chars), only register phonetic word-G2P
    // if genuinely pronounceable (>= 4 ARPAbet phones and >= 2 vowel nuclei) so consonant-heavy
    // or short abbreviations (TLS, MHz, TET, BYST, CEH, CIFP, DDC, TSE, CS, SoC) keep ONLY initialism.
    const g2pNatural = textToArpabet(text);
    const allowNaturalPhonetic = isShortAcronym
      ? isPronounceableAcronymPhones(g2pNatural)
      : !(allowInitialism && g2pNatural.length < 2 && initPhones.length >= 2);
    if (allowNaturalPhonetic) {
      addVariant(g2pNatural, isAbbrev && !allowInitialism ? 'initialism' : 'phonetic', text);
    }

    const lower = text.toLowerCase();
    if (lower !== text) {
      const g2pLower = textToArpabet(lower);
      const allowLowerPhonetic = isShortAcronym
        ? isPronounceableAcronymPhones(g2pLower)
        : !(allowInitialism && g2pLower.length < 2 && initPhones.length >= 2);
      if (allowLowerPhonetic) {
        addVariant(g2pLower, 'phonetic', lower);
      }
    }

    // (C) Split-compound / hyphen / CamelCase
    const segments = splitCompoundSegments(text);
    if (segments.length > 1) {
      const compoundPhones = [];
      for (const seg of segments) {
        if (/^[A-Z]$/.test(seg) || /^[0-9]+$/.test(seg) || (seg.length <= 4 && /^[A-Z0-9]+$/.test(seg))) {
          const init = expandInitialism(seg);
          if (init.length > 0) {
            compoundPhones.push(...init);
            continue;
          }
        }
        compoundPhones.push(...textToArpabet(seg.toLowerCase()));
      }
      const allowCompound =
        !isShortAcronym ||
        hasSeparator ||
        (compoundPhones.length >= 5 && isPronounceableAcronymPhones(compoundPhones));
      if (allowCompound) {
        addVariant(compoundPhones, 'phonetic', `${text}:compound`);
      }
    }
  }

  return variants;
}
