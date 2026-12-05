import { computeUtterancesSha256 } from '../input.mjs';
import { MinutesModalitySchema, MinutesV1Schema } from '../schemas/minutes.mjs';
import { countWords } from './normalize.mjs';

const VALID_MODALITIES = new Set(MinutesModalitySchema.options);
const OWNER_ALLOWED_MODALITIES = new Set(['action', 'proposal', 'decision']);
const MAX_UNCLEAR_SPAN_WORDS = 8;
const MAX_UNCLEAR_SPAN_CHARS = 80;
const NEAR_DUP_TURN_WINDOW = 3;

const EMPTY_CONTEXT_RE =
  /^(?:none|n\/a|na|null|nil|unknown|nothing|not applicable|no context|-+|_+)$/i;

const LABEL_ONLY_RE =
  /^(?:asides?|decisions?|actions?|action items?|proposals?|open questions?|statements?|summary|notes?|topics?|discussion|banter|small talk|greetings?|logistics|n\/a|none|tbd|todo)\s*[:.]*$/i;

const COMMON_ENGLISH_WORDS = new Set([
  'a', 'about', 'above', 'actually', 'after', 'again', 'against', 'all', 'almost', 'alone',
  'along', 'already', 'also', 'although', 'always', 'am', 'among', 'an', 'and', 'another',
  'any', 'anybody', 'anyone', 'anything', 'anyway', 'are', 'area', 'around', 'as', 'ask',
  'asked', 'asking', 'at', 'away', 'back', 'bad', 'basically', 'be', 'because', 'been',
  'before', 'began', 'begin', 'being', 'believe', 'below', 'best', 'better', 'between',
  'big', 'bit', 'both', 'bring', 'build', 'built', 'but', 'by', 'call', 'called', 'came',
  'can', 'cannot', 'cant', 'case', 'change', 'check', 'clear', 'clearly', 'close', 'come',
  'comes', 'coming', 'consider', 'continue', 'could', 'couldnt', 'course', 'create', 'cut',
  'data', 'day', 'days', 'decide', 'decided', 'did', 'didnt', 'different', 'do', 'does',
  'doesnt', 'doing', 'done', 'dont', 'down', 'during', 'each', 'early', 'either', 'else',
  'end', 'enough', 'even', 'ever', 'every', 'everyone', 'everything', 'example', 'expect',
  'fact', 'far', 'feel', 'few', 'file', 'find', 'fine', 'first', 'five', 'fix', 'follow',
  'for', 'form', 'found', 'four', 'from', 'full', 'get', 'gets', 'getting', 'give', 'given',
  'go', 'goes', 'going', 'gone', 'good', 'got', 'gotta', 'great', 'group', 'had', 'hand',
  'happen', 'happened', 'hard', 'has', 'have', 'having', 'he', 'hear', 'heard', 'hello',
  'help', 'her', 'here', 'hey', 'hi', 'high', 'him', 'his', 'hold', 'home', 'hope', 'hour',
  'hours', 'how', 'however', 'i', 'id', 'idea', 'if', 'ill', 'im', 'important', 'in',
  'include', 'info', 'instead', 'into', 'is', 'isnt', 'it', 'its', 'itself', 'ive', 'just',
  'keep', 'kept', 'kind', 'knew', 'know', 'known', 'large', 'last', 'late', 'later', 'lead',
  'learn', 'least', 'leave', 'left', 'less', 'let', 'lets', 'life', 'like', 'likely',
  'line', 'list', 'literally', 'little', 'live', 'long', 'look', 'looking', 'looks', 'lot',
  'lots', 'made', 'make', 'makes', 'making', 'man', 'many', 'may', 'maybe', 'me', 'mean',
  'means', 'meet', 'meeting', 'might', 'mind', 'minute', 'minutes', 'miss', 'more', 'most',
  'move', 'much', 'must', 'my', 'myself', 'name', 'near', 'need', 'needed', 'needs',
  'never', 'new', 'next', 'nice', 'nine', 'no', 'nobody', 'none', 'nor', 'not', 'note',
  'notes', 'nothing', 'now', 'number', 'of', 'off', 'often', 'oh', 'ok', 'okay', 'old',
  'on', 'once', 'one', 'only', 'open', 'or', 'order', 'other', 'others', 'our', 'ours',
  'out', 'over', 'own', 'page', 'part', 'pass', 'pay', 'people', 'perhaps', 'person',
  'place', 'plan', 'play', 'please', 'point', 'points', 'possible', 'pretty', 'probably',
  'problem', 'project', 'provide', 'put', 'question', 'questions', 'quick', 'quickly',
  'quite', 'rather', 'read', 'ready', 'real', 'really', 'reason', 'remember', 'report',
  'rest', 'right', 'room', 'run', 'running', 'said', 'same', 'saw', 'say', 'saying',
  'says', 'second', 'see', 'seeing', 'seem', 'seems', 'seen', 'send', 'sent', 'set',
  'seven', 'several', 'shall', 'she', 'should', 'shouldnt', 'show', 'shown', 'side',
  'since', 'six', 'small', 'so', 'some', 'somebody', 'someone', 'something', 'sometimes',
  'soon', 'sorry', 'sort', 'sound', 'sounds', 'speak', 'start', 'started', 'state',
  'stay', 'still', 'stop', 'stuff', 'such', 'suggest', 'sure', 'system', 'take', 'taken',
  'takes', 'taking', 'talk', 'talking', 'team', 'tell', 'telling', 'ten', 'test', 'than',
  'thank', 'thanks', 'that', 'thats', 'the', 'their', 'theirs', 'them', 'themselves',
  'then', 'there', 'theres', 'these', 'they', 'theyre', 'thing', 'things', 'think',
  'thinking', 'third', 'this', 'those', 'though', 'thought', 'three', 'through', 'time',
  'times', 'to', 'today', 'together', 'told', 'tomorrow', 'too', 'took', 'top', 'toward',
  'try', 'trying', 'turn', 'two', 'uh', 'um', 'under', 'understand', 'until', 'up',
  'update', 'us', 'use', 'used', 'using', 'usually', 'very', 'wait', 'waiting', 'want',
  'wanted', 'wants', 'was', 'wasnt', 'watch', 'way', 'ways', 'we', 'week', 'weeks',
  'well', 'went', 'were', 'werent', 'what', 'whats', 'when', 'where', 'whether', 'which',
  'while', 'who', 'whole', 'whom', 'whose', 'why', 'will', 'with', 'within', 'without',
  'wont', 'word', 'words', 'work', 'working', 'works', 'world', 'would', 'wouldnt',
  'write', 'writing', 'written', 'wrong', 'wrote', 'yeah', 'year', 'years', 'yep', 'yes',
  'yesterday', 'yet', 'you', 'youd', 'youll', 'your', 'youre', 'yours', 'yourself',
]);

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function buildParticipantCatalog(transcript, calendar = null) {
  const transcriptSpeakers = uniqueStrings(
    (transcript?.utterances || []).map((u) => (typeof u?.speaker === 'string' ? u.speaker : '')),
  );

  const calendarNames = [];
  const emailToName = new Map();

  if (calendar?.organizer && typeof calendar.organizer === 'object') {
    const orgName =
      typeof calendar.organizer.name === 'string' ? calendar.organizer.name.trim() : '';
    const orgEmail =
      typeof calendar.organizer.email === 'string' ? calendar.organizer.email.trim() : '';
    if (orgName) calendarNames.push(orgName);
    if (orgEmail) {
      emailToName.set(orgEmail.toLowerCase(), orgName || orgEmail);
    }
  }

  for (const att of calendar?.attendees || []) {
    if (!att || typeof att !== 'object') continue;
    const name = typeof att.name === 'string' ? att.name.trim() : '';
    const email = typeof att.email === 'string' ? att.email.trim() : '';
    if (name) calendarNames.push(name);
    if (email) {
      emailToName.set(email.toLowerCase(), name || email);
    }
  }

  const allKnownNames = uniqueStrings([...transcriptSpeakers, ...calendarNames]);
  const exactMap = new Map();
  for (const name of allKnownNames) {
    const key = name.toLowerCase();
    if (!exactMap.has(key)) {
      exactMap.set(key, name);
    }
  }

  const firstNameBuckets = new Map();
  for (const name of allKnownNames) {
    const first = name.split(/\s+/)[0]?.toLowerCase();
    if (!first) continue;
    if (!firstNameBuckets.has(first)) {
      firstNameBuckets.set(first, []);
    }
    firstNameBuckets.get(first).push(name);
  }

  return {
    transcriptSpeakers,
    calendarNames: uniqueStrings(calendarNames),
    allKnownNames,
    exactMap,
    emailToName,
    firstNameBuckets,
  };
}

export function resolveVerifiedParticipant(candidate, catalog) {
  if (typeof candidate !== 'string') return null;
  const trimmed = candidate.trim();
  if (!trimmed) return null;

  const lower = trimmed.toLowerCase();
  if (catalog.exactMap.has(lower)) {
    return catalog.exactMap.get(lower);
  }

  if (catalog.emailToName.has(lower)) {
    return catalog.emailToName.get(lower);
  }

  // Only allow single-token first-name matching when unambiguous across known speakers/attendees.
  if (!/\s/.test(trimmed)) {
    const matches = catalog.firstNameBuckets.get(lower);
    if (matches && matches.length === 1) {
      return matches[0];
    }
  }

  return null;
}

export function computeSingleSpeakerWarning(transcript) {
  const utterances = Array.isArray(transcript?.utterances) ? transcript.utterances : [];
  if (utterances.length < 5) return false;
  const distinctSpeakers = new Set();
  for (const u of utterances) {
    const sp = typeof u?.speaker === 'string' ? u.speaker.trim() : '';
    if (sp) {
      distinctSpeakers.add(sp.toLowerCase());
    }
  }
  return distinctSpeakers.size <= 1;
}

function normalizeTextKey(text) {
  return String(text || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

const OVERLAP_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'to', 'of', 'in', 'on', 'at', 'for',
  'with', 'by', 'from', 'as', 'into', 'out', 'up', 'down', 'over', 'about', 'it', 'its', 'they',
  'them', 'their', 'we', 'our', 'us', 'you', 'your', 'he', 'him', 'his', 'she', 'her', 'i', 'me',
  'my', 'do', 'does', 'did', 'will', 'would', 'should', 'could', 'can', 'may', 'might', 'must',
  'have', 'has', 'had', 'so', 'not', 'no', 'yes', 'yeah', 'yep', 'oh', 'ok', 'okay', 'um', 'uh',
  'just', 'also', 'very', 'more', 'some', 'any', 'all', 'there', 'here', 'what', 'when', 'where',
  'which', 'who', 'how', 'why',
]);

function extractContentKeywords(text) {
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !OVERLAP_STOPWORDS.has(tok));
  return new Set(tokens);
}

function tokenizeForSimilarity(text) {
  const tokens = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return new Set(tokens);
}

function tokenJaccard(a, b) {
  const setA = a instanceof Set ? a : tokenizeForSimilarity(a);
  const setB = b instanceof Set ? b : tokenizeForSimilarity(b);
  if (setA.size === 0 && setB.size === 0) return 1;
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const tok of setA) {
    if (setB.has(tok)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function hasIntersection(arrA, arrB) {
  const setB = new Set(arrB);
  return arrA.some((v) => setB.has(v));
}

function sortUtteranceIds(ids, utteranceIndexById) {
  return ids.toSorted((a, b) => {
    const idxA = utteranceIndexById.get(a) ?? Number.MAX_SAFE_INTEGER;
    const idxB = utteranceIndexById.get(b) ?? Number.MAX_SAFE_INTEGER;
    return idxA - idxB;
  });
}

function utteranceIdsWithinDistance(idsA, idsB, utteranceIndexById, maxDelta = NEAR_DUP_TURN_WINDOW) {
  if (hasIntersection(idsA, idsB)) return true;
  for (const a of idsA) {
    const idxA = utteranceIndexById.get(a);
    if (idxA === undefined) continue;
    for (const b of idsB) {
      const idxB = utteranceIndexById.get(b);
      if (idxB === undefined) continue;
      if (Math.abs(idxA - idxB) <= maxDelta) return true;
    }
  }
  return false;
}

function sanitizeItemContext(rawContext, itemText) {
  if (typeof rawContext !== 'string') return null;
  const trimmed = rawContext.trim();
  if (!trimmed) return null;
  const bare = trimmed.replace(/[.!?:;]+$/g, '').trim();
  if (!bare || EMPTY_CONTEXT_RE.test(bare)) return null;
  if (normalizeTextKey(trimmed) === normalizeTextKey(itemText)) return null;
  if (tokenJaccard(itemText, trimmed) >= 0.7) return null;
  return trimmed;
}

function isDegenerateItemText(text, modality, heading) {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (LABEL_ONLY_RE.test(trimmed)) return true;
  if (countWords(trimmed) < 4) {
    if (modality === 'statement' || modality === 'aside') return true;
    if (normalizeTextKey(trimmed.replace(/[.!?:;]+$/g, '')) === normalizeTextKey(heading)) {
      return true;
    }
  }
  return false;
}

function normalizeForSpanMatch(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function matchesUtteranceText(rawSpan, utteranceText) {
  const normSpan = normalizeForSpanMatch(rawSpan);
  const normUtt = normalizeForSpanMatch(utteranceText);
  if (!normSpan || !normUtt) return false;

  const spanTokens = tokenizeForSimilarity(normSpan);
  const uttTokens = tokenizeForSimilarity(normUtt);
  if (spanTokens.size === 0 || uttTokens.size === 0) return false;

  if (spanTokens.size === 1 && normSpan.length < 4) {
    if (uttTokens.has(normSpan)) return true;
  } else if (normUtt.includes(normSpan)) {
    return true;
  }

  let matched = 0;
  for (const tok of spanTokens) {
    if (uttTokens.has(tok)) matched += 1;
  }
  return matched / spanTokens.size >= 0.75;
}

function isCommonLowercasePhrase(raw) {
  const rawTokens = String(raw || '').trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length < 3) return false;
  const cleanedWords = [];
  for (const tok of rawTokens) {
    if (/[A-Z0-9/_]/.test(tok)) return false;
    const cleaned = tok.replace(/^[^a-z]+|[^a-z]+$/g, '');
    if (!cleaned) continue;
    if (/[^a-z'’-]/.test(cleaned)) return false;
    cleanedWords.push(cleaned);
  }
  if (cleanedWords.length < 3) return false;
  return cleanedWords.every((w) => COMMON_ENGLISH_WORDS.has(w.replace(/['’-]/g, '')));
}

function resolveVerifiedUnclearUtteranceId(raw, declaredUtteranceId, utterances, utteranceIndexById) {
  const idx = utteranceIndexById.get(declaredUtteranceId);
  if (idx === undefined) return null;

  const offsets = [0, -1, 1, 2];
  for (const offset of offsets) {
    const candidateIdx = idx + offset;
    if (candidateIdx < 0 || candidateIdx >= utterances.length) continue;
    const candidate = utterances[candidateIdx];
    if (candidate && matchesUtteranceText(raw, candidate.text)) {
      return candidate.utteranceId;
    }
  }
  return null;
}

function resolveBackfillSpeakerFromUtterances(validIds, utteranceById, catalog) {
  if (!Array.isArray(validIds) || validIds.length === 0) return null;
  let sharedSpeaker = null;
  for (const id of validIds) {
    const utt = utteranceById.get(id);
    const verified = resolveVerifiedParticipant(utt?.speaker, catalog);
    if (!verified) return null;
    if (sharedSpeaker === null) {
      sharedSpeaker = verified;
    } else if (sharedSpeaker !== verified) {
      return null;
    }
  }
  return sharedSpeaker;
}

/**
 * Pure-JS grounding verifier:
 * - Validates every utteranceIds reference against u001..uNNN (drops invalid IDs; drops items with 0 valid citations)
 * - Validates speaker & owner against transcript speakers + calendar attendees (coercing unverified names to null)
 * - Enforces prose/context/owner hygiene and merges near-duplicate cross-chunk items
 * - Verifies unclearSpans length, non-trivial phrasing, and transcript presence (snapping within [i-1..i+2])
 * - Enforces chatterMode === 'omit' deterministically
 * - Computes singleSpeakerWarning & transcriptUtterancesSha256
 * - Validates final payload with MinutesV1Schema
 */
export function verifyMinutes({
  rawSections = [],
  rawUnclearSpans = [],
  transcript,
  normalizedTurns = null,
  calendar = null,
  model = 'local:default',
  chatterMode = 'aside',
}) {
  if (!transcript || !Array.isArray(transcript.utterances)) {
    throw new Error('verifyMinutes requires a normalized transcript with utterances[]');
  }

  const utterances = transcript.utterances;
  const validUtteranceIdSet = new Set(utterances.map((u) => u.utteranceId));
  const utteranceById = new Map();
  const utteranceIndexById = new Map();
  utterances.forEach((u, idx) => {
    if (u?.utteranceId) {
      utteranceById.set(u.utteranceId, u);
      utteranceIndexById.set(u.utteranceId, idx);
    }
  });

  const turnList = Array.isArray(normalizedTurns)
    ? normalizedTurns
    : Array.isArray(normalizedTurns?.turns)
      ? normalizedTurns.turns
      : [];
  const stitchedSiblingsById = new Map();
  for (const turn of turnList) {
    const turnIds = uniqueStrings(
      (Array.isArray(turn?.utteranceIds) ? turn.utteranceIds : []).filter((id) =>
        validUtteranceIdSet.has(id),
      ),
    );
    if (turnIds.length <= 1) continue;
    for (const id of turnIds) {
      if (!stitchedSiblingsById.has(id)) {
        stitchedSiblingsById.set(id, new Set());
      }
      const bucket = stitchedSiblingsById.get(id);
      for (const siblingId of turnIds) {
        if (siblingId !== id) bucket.add(siblingId);
      }
    }
  }

  const catalog = buildParticipantCatalog(transcript, calendar);
  const singleSpeakerWarning = computeSingleSpeakerWarning(transcript);
  const transcriptUtterancesSha256 = computeUtterancesSha256(utterances);

  const sectionOrder = [];
  const sectionsByHeading = new Map();
  const seenItems = [];

  for (const rawSection of rawSections || []) {
    if (!rawSection || typeof rawSection !== 'object') continue;
    const heading =
      typeof rawSection.heading === 'string' && rawSection.heading.trim()
        ? rawSection.heading.trim()
        : 'Discussion';
    const headingKey = heading.toLowerCase();

    for (const rawItem of rawSection.items || []) {
      if (!rawItem || typeof rawItem !== 'object') continue;
      const modality = VALID_MODALITIES.has(rawItem.modality) ? rawItem.modality : 'statement';
      if (chatterMode === 'omit' && modality === 'aside') {
        continue;
      }

      const text = typeof rawItem.text === 'string' ? rawItem.text.trim() : '';
      if (isDegenerateItemText(text, modality, heading)) continue;

      let validIds = sortUtteranceIds(
        uniqueStrings(
          (Array.isArray(rawItem.utteranceIds) ? rawItem.utteranceIds : []).filter((id) =>
            validUtteranceIdSet.has(id),
          ),
        ),
        utteranceIndexById,
      );
      if (validIds.length === 0) {
        continue;
      }

      // Greeting / backchannel citation sanity check: if item has >= 8 words (non-aside) and
      // ALL cited utterances have <= 2 words, snap to a +/-2 adjacent utterance (>= 0.25 overlap) or drop.
      if (
        modality !== 'aside' &&
        countWords(text) >= 8 &&
        validIds.every((id) => countWords(utteranceById.get(id)?.text || '') <= 2)
      ) {
        const itemKeywords = extractContentKeywords(text);
        const snappedIds = [];
        if (itemKeywords.size > 0) {
          for (const id of validIds) {
            const baseIdx = utteranceIndexById.get(id);
            if (baseIdx === undefined) continue;
            let bestId = null;
            let bestScore = 0;
            for (const offset of [-1, 1, -2, 2]) {
              const candIdx = baseIdx + offset;
              if (candIdx < 0 || candIdx >= utterances.length) continue;
              const cand = utterances[candIdx];
              if (!cand || countWords(cand.text) <= 2) continue;
              const candKeywords = extractContentKeywords(cand.text);
              let shared = 0;
              for (const kw of itemKeywords) {
                if (candKeywords.has(kw)) shared += 1;
              }
              const score = shared / itemKeywords.size;
              if (score >= 0.25 && score > bestScore) {
                bestScore = score;
                bestId = cand.utteranceId;
              }
            }
            if (bestId) {
              snappedIds.push(bestId);
            }
          }
        }
        if (snappedIds.length === 0) {
          continue;
        }
        validIds = sortUtteranceIds(uniqueStrings(snappedIds), utteranceIndexById);
      }

      // Stitched-turn sibling recovery: append sibling IDs from the same multi-ID turn
      // when they share keyword overlap with the extracted item.
      if (stitchedSiblingsById.size > 0) {
        const itemKeywords = extractContentKeywords(`${text} ${rawItem.context || ''}`);
        if (itemKeywords.size > 0) {
          const augmentedIds = [...validIds];
          const seenIds = new Set(validIds);
          for (const id of validIds) {
            const siblings = stitchedSiblingsById.get(id);
            if (!siblings) continue;
            for (const siblingId of siblings) {
              if (seenIds.has(siblingId)) continue;
              const siblingText = utteranceById.get(siblingId)?.text || '';
              const sibKeywords = extractContentKeywords(siblingText);
              let hasOverlap = false;
              for (const kw of itemKeywords) {
                if (sibKeywords.has(kw)) {
                  hasOverlap = true;
                  break;
                }
              }
              if (hasOverlap) {
                seenIds.add(siblingId);
                augmentedIds.push(siblingId);
              }
            }
          }
          if (augmentedIds.length > validIds.length) {
            validIds = sortUtteranceIds(augmentedIds, utteranceIndexById);
          }
        }
      }

      const rawSpeakerIsEmpty =
        rawItem.speaker === null ||
        rawItem.speaker === undefined ||
        (typeof rawItem.speaker === 'string' && !rawItem.speaker.trim());
      let speaker = resolveVerifiedParticipant(rawItem.speaker, catalog);
      if (!speaker && rawSpeakerIsEmpty) {
        speaker = resolveBackfillSpeakerFromUtterances(validIds, utteranceById, catalog);
      }
      const owner = OWNER_ALLOWED_MODALITIES.has(modality)
        ? resolveVerifiedParticipant(rawItem.owner, catalog)
        : null;
      const context = sanitizeItemContext(rawItem.context, text);
      const dueText =
        typeof rawItem.dueText === 'string' && rawItem.dueText.trim()
          ? rawItem.dueText.trim()
          : null;
      const explicitCommitment =
        typeof rawItem.explicitCommitment === 'boolean' ? rawItem.explicitCommitment : null;

      const textKey = normalizeTextKey(text);
      const itemTokens = tokenizeForSimilarity(text);
      const duplicate = seenItems.find(
        (existing) =>
          existing.modality === modality &&
          utteranceIdsWithinDistance(
            existing.item.utteranceIds,
            validIds,
            utteranceIndexById,
            NEAR_DUP_TURN_WINDOW,
          ) &&
          (existing.textKey === textKey || tokenJaccard(existing.tokens, itemTokens) >= 0.72),
      );
      if (duplicate) {
        duplicate.item.utteranceIds = sortUtteranceIds(
          uniqueStrings([...duplicate.item.utteranceIds, ...validIds]),
          utteranceIndexById,
        );
        if (!duplicate.item.speaker && speaker) duplicate.item.speaker = speaker;
        if (!duplicate.item.owner && owner && OWNER_ALLOWED_MODALITIES.has(duplicate.modality)) {
          duplicate.item.owner = owner;
        }
        if (!duplicate.item.context && context) duplicate.item.context = context;
        if (!duplicate.item.dueText && dueText) duplicate.item.dueText = dueText;
        if (duplicate.item.explicitCommitment === null && explicitCommitment !== null) {
          duplicate.item.explicitCommitment = explicitCommitment;
        }
        continue;
      }

      if (!sectionsByHeading.has(headingKey)) {
        const bucket = { heading, items: [] };
        sectionsByHeading.set(headingKey, bucket);
        sectionOrder.push(bucket);
      }

      const item = {
        id: '',
        speaker,
        modality,
        text,
        context,
        owner,
        dueText,
        explicitCommitment,
        utteranceIds: validIds,
      };
      sectionsByHeading.get(headingKey).items.push(item);
      seenItems.push({ modality, textKey, tokens: itemTokens, item });
    }
  }

  let itemSeq = 0;
  const sections = [];
  for (const sec of sectionOrder) {
    if (sec.items.length === 0) continue;
    for (const item of sec.items) {
      itemSeq += 1;
      item.id = `item-${itemSeq}`;
    }
    sections.push(sec);
  }

  const unclearSpans = [];
  const seenUnclear = new Set();
  for (const span of rawUnclearSpans || []) {
    if (!span || typeof span !== 'object') continue;
    const raw = typeof span.raw === 'string' ? span.raw.trim() : '';
    const declaredId = typeof span.utteranceId === 'string' ? span.utteranceId.trim() : '';
    if (!raw || !validUtteranceIdSet.has(declaredId)) continue;
    if (raw.length > MAX_UNCLEAR_SPAN_CHARS || countWords(raw) > MAX_UNCLEAR_SPAN_WORDS) continue;
    if (isCommonLowercasePhrase(raw)) continue;

    const resolvedId = resolveVerifiedUnclearUtteranceId(
      raw,
      declaredId,
      utterances,
      utteranceIndexById,
    );
    if (!resolvedId) continue;

    const key = `${resolvedId}::${raw.toLowerCase()}`;
    if (seenUnclear.has(key)) continue;
    seenUnclear.add(key);
    unclearSpans.push({
      raw,
      utteranceId: resolvedId,
      candidates: uniqueStrings(Array.isArray(span.candidates) ? span.candidates : []),
    });
  }

  return MinutesV1Schema.parse({
    schemaVersion: 'minutes.v1',
    sessionId: transcript.sessionId || 'session',
    title: transcript.title || 'Untitled Meeting',
    transcriptUtterancesSha256,
    model,
    chatterMode,
    singleSpeakerWarning,
    verifiedSpeakers: catalog.transcriptSpeakers,
    sections,
    unclearSpans,
  });
}
