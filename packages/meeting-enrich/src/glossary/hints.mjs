import { isCommonEnglishWord } from './phonetics.mjs';

function isShortAllCapsAbbrev(str) {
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

function isNonUppercaseSingleWord(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  return Boolean(trimmed) && !/\s/.test(trimmed) && /^[A-Za-z][a-z'’-]*$/.test(trimmed);
}

const COMMON_LOWERCASE_GLOSSARY_WORDS = new Set([
  'zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
  'hundred', 'thousand', 'tools', 'tool', 'ports', 'port', 'spaces', 'space', 'latching', 'latch',
  'map', 'maps', 'star', 'stars', 'start', 'starts', 'line', 'lines', 'node', 'nodes', 'mode',
  'modes', 'code', 'codes', 'note', 'notes', 'check', 'checks', 'build', 'builds', 'test', 'tests',
  'run', 'runs', 'set', 'sets', 'log', 'logs', 'tab', 'tabs', 'key', 'keys', 'tag', 'tags',
  'part', 'parts', 'item', 'items', 'plan', 'plans', 'task', 'tasks', 'sync', 'call', 'calls',
  'meet', 'data', 'file', 'files', 'list', 'step', 'steps', 'form', 'forms', 'link', 'links',
  'view', 'views', 'box', 'boxes', 'bar', 'bars', 'word', 'words', 'name', 'names', 'type',
  'types', 'time', 'times', 'date', 'dates', 'work', 'works', 'page', 'pages', 'side', 'sides',
  'area', 'areas', 'team', 'teams', 'user', 'users', 'path', 'paths', 'case', 'cases', 'host',
  'hosts', 'rule', 'rules', 'flag', 'flags', 'flow', 'flows', 'turn', 'turns', 'pop', 'min', 'us',
  'read', 'send', 'keep', 'move', 'open', 'close', 'wait', 'stop', 'help', 'look', 'back', 'next',
  'last', 'good', 'fine', 'sure', 'real', 'true', 'false', 'null', 'none', 'some', 'many', 'most',
  'more', 'less', 'also', 'just', 'only', 'very', 'much', 'even', 'still', 'well', 'here', 'there',
]);

const COUNTRY_OR_GEO_CANONICALS = new Set([
  'united states',
  'united states of america',
  'united kingdom',
  'great britain',
  'european union',
  'north america',
  'south america',
]);

const GEO_DEFINITION_RE =
  /\b(?:country|nation|sovereign state|continent|us state|u\.s\. state|postal abbreviation|iso 3166)\b/i;

function isCommonSpanWord(span) {
  const lower = String(span || '').trim().toLowerCase();
  if (!lower) return true;
  return isCommonEnglishWord(lower) || COMMON_LOWERCASE_GLOSSARY_WORDS.has(lower);
}

function isCommonOrNumericGlossarySpan(span) {
  if (typeof span !== 'string') return true;
  const trimmed = span.trim();
  if (!trimmed) return true;
  if (/^\d+(?:[.,:/-]\d+)*$/.test(trimmed)) return true;
  if (!/\s/.test(trimmed) && trimmed === trimmed.toLowerCase()) {
    const clean = trimmed.replace(/[^a-z]/g, '');
    if (clean && COMMON_LOWERCASE_GLOSSARY_WORDS.has(clean)) {
      return true;
    }
  }
  return false;
}

function isGeoOrCommonTwoLetterExactMatch(match, span, canonical) {
  if (match?.matchSource !== 'exact') return false;
  const compact = span.replace(/[.-]+/g, '');
  if (!/^[A-Za-z]{2}$/.test(compact)) return false;
  if (COUNTRY_OR_GEO_CANONICALS.has(canonical.toLowerCase())) return true;
  const def = typeof match.definition === 'string' ? match.definition.trim() : '';
  if (def && GEO_DEFINITION_RE.test(def)) return true;
  const lower = compact.toLowerCase();
  return isCommonEnglishWord(lower) || COMMON_LOWERCASE_GLOSSARY_WORDS.has(lower);
}

function resolveExactAbbreviationKey(match, span) {
  const abbr = typeof match?.abbreviation === 'string' ? match.abbreviation.trim() : '';
  if (abbr) return abbr;
  return isShortAllCapsAbbrev(span) ? span : '';
}

function buildExactGroupsByAbbr(matches) {
  const exactGroupsByAbbr = new Map();
  for (const m of matches) {
    if (m.matchSource !== 'exact') continue;
    const span = m.matchedSpan.trim();
    const abbr = resolveExactAbbreviationKey(m, span);
    if (!abbr) continue;
    const abbrKey = abbr.toUpperCase();
    if (!exactGroupsByAbbr.has(abbrKey)) {
      exactGroupsByAbbr.set(abbrKey, {
        displayAbbr: abbr,
        canonicals: [],
        seenCanonical: new Set(),
      });
    }
    const group = exactGroupsByAbbr.get(abbrKey);
    const canonical = m.canonical.trim();
    const canonicalKey = canonical.toLowerCase();
    if (!group.seenCanonical.has(canonicalKey)) {
      group.seenCanonical.add(canonicalKey);
      group.canonicals.push(canonical);
    }
  }
  return exactGroupsByAbbr;
}

function normalizeAlnumLower(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function isNearIdentityGlossaryMatch(span, canonical) {
  const normSpan = normalizeAlnumLower(span);
  const normCanonical = normalizeAlnumLower(canonical);
  if (!normSpan || !normCanonical) return false;
  if (normSpan === normCanonical) return true;
  if (`${normSpan}s` === normCanonical || normSpan === `${normCanonical}s`) return true;
  if (`${normSpan}es` === normCanonical || normSpan === `${normCanonical}es`) return true;
  if (
    (normSpan.endsWith('ies') && `${normSpan.slice(0, -3)}y` === normCanonical) ||
    (normCanonical.endsWith('ies') && `${normCanonical.slice(0, -3)}y` === normSpan)
  ) {
    return true;
  }
  return false;
}

const GENERIC_DEFINITION_PREFIX_RE =
  /^(?:term from calendar event metadata|meeting organizer|meeting attendee|vault note|workspace (?:repo|repository|package|module|project|term)|git (?:branch|commit) term|from matched note|from attached document|from related calendar event)\b/i;

function hasSubstantiveNonGenericDefinition(match, span, canonical) {
  const def = typeof match?.definition === 'string' ? match.definition.trim() : '';
  if (!def) return false;
  if (GENERIC_DEFINITION_PREFIX_RE.test(def)) return false;

  const stopTokens = new Set([
    ...String(canonical || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
    ...String(span || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
    normalizeAlnumLower(canonical),
    normalizeAlnumLower(span),
  ]);

  const defWords = def
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const nonEchoWords = defWords.filter((w) => !stopTokens.has(w));
  const nonEchoJoined = nonEchoWords.join(' ');
  return nonEchoWords.length >= 2 && nonEchoJoined.length >= 10;
}

/**
 * Filter glossary.v1 matches for prompt injection (both Stage 1 chunk prompts and
 * Stage 2 summary prompts), suppressing near-identity matches without a substantive
 * non-generic definition (`"remote" -> Remote`, `"subsystem" -> Sub-system`),
 * common/numeric spans, geo/common 2-letter matches (`US -> United States`), and
 * non-polysemous 2-letter exact matches (`FP -> Flight Phase`).
 */
export function filterSafeGlossaryMatches(matches) {
  if (!Array.isArray(matches) || matches.length === 0) return [];

  const preliminary = matches.filter((m) => {
    if (!m || typeof m.matchedSpan !== 'string' || typeof m.canonical !== 'string') return false;
    const span = m.matchedSpan.trim();
    const canonical = m.canonical.trim();
    if (!span || !canonical) return false;
    if (
      isNearIdentityGlossaryMatch(span, canonical) &&
      !hasSubstantiveNonGenericDefinition(m, span, canonical)
    ) {
      return false;
    }
    if (isGeoOrCommonTwoLetterExactMatch(m, span, canonical)) {
      return false;
    }
    if (m.matchSource !== 'confusion-pair') {
      if (m.matchSource !== 'initialism' && isCommonOrNumericGlossarySpan(span)) {
        return false;
      }
      const abbr = typeof m.abbreviation === 'string' ? m.abbreviation.trim() : '';
      const hasShortAcronym = isShortAllCapsAbbrev(abbr) || isShortAllCapsAbbrev(canonical);
      if (
        hasShortAcronym &&
        isNonUppercaseSingleWord(span) &&
        span.replace(/[.-]+/g, '').length <= 4 &&
        isCommonSpanWord(span)
      ) {
        return false;
      }
    }
    return true;
  });

  const exactGroupsByAbbr = buildExactGroupsByAbbr(preliminary);

  return preliminary.filter((m) => {
    if (m.matchSource !== 'exact') return true;
    const span = m.matchedSpan.trim();
    const compact = span.replace(/[.-]+/g, '');
    if (!/^[A-Za-z]{2}$/.test(compact)) return true;
    const abbr = resolveExactAbbreviationKey(m, span);
    const group = abbr ? exactGroupsByAbbr.get(abbr.toUpperCase()) : null;
    // Keep 2-letter exact matches only when polysemous (grouped for disambiguation).
    return Boolean(group && group.canonicals.length > 1);
  });
}

const SHORT_EXACT_ACRONYM_CAVEAT =
  ' (expand ONLY if surrounding domain context fits; ignore if software/unrelated context)';

/**
 * Format safe glossary & confusion-pair hint lines for Stage 1 and Stage 2 prompts,
 * grouping polysemous exact abbreviations onto one disambiguation line and annotating
 * single-meaning short exact acronyms with a domain-context caveat.
 */
export function formatSafeGlossaryHintLines(
  glossary = null,
  confusionPairs = [],
  { maxGlossaryLines = Infinity, maxPairLines = Infinity } = {},
) {
  const rawMatches = Array.isArray(glossary?.matches) ? glossary.matches : [];
  const safeMatches = filterSafeGlossaryMatches(rawMatches);
  const exactGroupsByAbbr = buildExactGroupsByAbbr(safeMatches);

  const glossaryHintLines = [];
  const emittedPolysemousAbbrs = new Set();
  for (const m of safeMatches) {
    let isShortExactAcronym = false;
    if (m.matchSource === 'exact') {
      const span = m.matchedSpan.trim();
      const abbr = resolveExactAbbreviationKey(m, span);
      const abbrKey = abbr.toUpperCase();
      const group = abbrKey ? exactGroupsByAbbr.get(abbrKey) : null;
      if (group && group.canonicals.length > 1) {
        if (emittedPolysemousAbbrs.has(abbrKey)) continue;
        emittedPolysemousAbbrs.add(abbrKey);
        const choices = group.canonicals.map((c) => `**${c}**`).join(' | ');
        glossaryHintLines.push(
          `- "${group.displayAbbr}" -> pick ONLY the meaning matching this meeting's context: ${choices} (or ignore all if grammar or pronouns like "he"/"she" indicate an ordinary word or a person's name rather than the acronym)`,
        );
        continue;
      }
      isShortExactAcronym =
        isShortAllCapsAbbrev(abbr) ||
        isShortAllCapsAbbrev(m.canonical.trim()) ||
        isShortAllCapsAbbrev(span);
    }
    const abbr = m.abbreviation ? ` (${m.abbreviation})` : '';
    const def = m.definition ? ` — ${m.definition}` : '';
    const caveat = isShortExactAcronym ? SHORT_EXACT_ACRONYM_CAVEAT : '';
    glossaryHintLines.push(`- "${m.matchedSpan}" -> **${m.canonical}**${abbr}${def}${caveat}`);
  }

  const cappedGlossary = Number.isFinite(maxGlossaryLines)
    ? glossaryHintLines.slice(0, Math.max(0, maxGlossaryLines))
    : glossaryHintLines;

  const pairs = Array.isArray(confusionPairs) ? confusionPairs : [];
  const cappedPairs = Number.isFinite(maxPairLines)
    ? pairs.slice(0, Math.max(0, maxPairLines))
    : pairs;
  const pairHintLines = cappedPairs
    .filter((p) => p && typeof p.heard === 'string' && typeof p.canonical === 'string')
    .map((p) => {
      const note = p.note ? ` (${p.note})` : '';
      return `- "${p.heard}" -> **${p.canonical}**${note}`;
    });

  return [...cappedGlossary, ...pairHintLines];
}
