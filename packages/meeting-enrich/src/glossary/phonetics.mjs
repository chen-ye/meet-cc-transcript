import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { toARPABET } = require('phonemize');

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

/**
 * Convert text to stress-stripped 39-phone ARPAbet array using `phonemize`'s
 * `toARPABET()`.
 */
export function textToArpabet(text) {
  if (typeof text !== 'string') return [];
  const cleaned = text.replace(/[^\p{L}\p{N}\s'-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return [];
  const raw = toARPABET(cleaned, { stripStress: true });
  return normalizeArpabetTokens(raw);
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
    const allowInitialism =
      compact.length >= 2 &&
      compact.length <= 8 &&
      /^[A-Za-z0-9]+$/.test(compact) &&
      (isAbbrev || isInitialismCandidate(compact));
    const initPhones = allowInitialism ? expandInitialism(compact) : [];

    // (B) Initialism letter/digit expansion (registered first so exact initialism G2P keeps kind='initialism')
    if (initPhones.length > 0) {
      addVariant(initPhones, 'initialism', `${text}:init`);
    }

    // (A) Word G2P: both natural casing and lowercase spoken pronunciation
    const g2pNatural = textToArpabet(text);
    if (!(allowInitialism && g2pNatural.length < 2 && initPhones.length >= 2)) {
      addVariant(g2pNatural, isAbbrev && !allowInitialism ? 'initialism' : 'phonetic', text);
    }
    const lower = text.toLowerCase();
    if (lower !== text) {
      const g2pLower = textToArpabet(lower);
      if (!(allowInitialism && g2pLower.length < 2 && initPhones.length >= 2)) {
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
      addVariant(compoundPhones, 'phonetic', `${text}:compound`);
    }
  }

  return variants;
}
