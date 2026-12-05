import { computeUtterancesSha256 } from '../input.mjs';
import { MinutesModalitySchema, MinutesV1Schema } from '../schemas/minutes.mjs';

const VALID_MODALITIES = new Set(MinutesModalitySchema.options);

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

function hasIntersection(arrA, arrB) {
  const setB = new Set(arrB);
  return arrA.some((v) => setB.has(v));
}

/**
 * Pure-JS grounding verifier:
 * - Validates every utteranceIds reference against u001..uNNN (drops invalid IDs; drops items with 0 valid citations)
 * - Validates speaker & owner against transcript speakers + calendar attendees (coercing unverified names to null)
 * - Enforces chatterMode === 'omit' deterministically
 * - Computes singleSpeakerWarning & transcriptUtterancesSha256
 * - Validates final payload with MinutesV1Schema
 */
export function verifyMinutes({
  rawSections = [],
  rawUnclearSpans = [],
  transcript,
  calendar = null,
  model = 'local:default',
  chatterMode = 'aside',
}) {
  if (!transcript || !Array.isArray(transcript.utterances)) {
    throw new Error('verifyMinutes requires a normalized transcript with utterances[]');
  }

  const validUtteranceIdSet = new Set(transcript.utterances.map((u) => u.utteranceId));
  const catalog = buildParticipantCatalog(transcript, calendar);
  const singleSpeakerWarning = computeSingleSpeakerWarning(transcript);
  const transcriptUtterancesSha256 = computeUtterancesSha256(transcript.utterances);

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
      if (!text) continue;

      const validIds = uniqueStrings(
        (Array.isArray(rawItem.utteranceIds) ? rawItem.utteranceIds : []).filter((id) =>
          validUtteranceIdSet.has(id),
        ),
      );
      if (validIds.length === 0) {
        continue;
      }

      const speaker = resolveVerifiedParticipant(rawItem.speaker, catalog);
      const owner = resolveVerifiedParticipant(rawItem.owner, catalog);
      const context =
        typeof rawItem.context === 'string' && rawItem.context.trim()
          ? rawItem.context.trim()
          : null;
      const dueText =
        typeof rawItem.dueText === 'string' && rawItem.dueText.trim()
          ? rawItem.dueText.trim()
          : null;
      const explicitCommitment =
        typeof rawItem.explicitCommitment === 'boolean' ? rawItem.explicitCommitment : null;

      const textKey = normalizeTextKey(text);
      const duplicate = seenItems.find(
        (existing) =>
          existing.modality === modality &&
          existing.textKey === textKey &&
          hasIntersection(existing.item.utteranceIds, validIds),
      );
      if (duplicate) {
        duplicate.item.utteranceIds = uniqueStrings([...duplicate.item.utteranceIds, ...validIds]);
        if (!duplicate.item.speaker && speaker) duplicate.item.speaker = speaker;
        if (!duplicate.item.owner && owner) duplicate.item.owner = owner;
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
      seenItems.push({ modality, textKey, item });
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
    const utteranceId = typeof span.utteranceId === 'string' ? span.utteranceId.trim() : '';
    if (!raw || !validUtteranceIdSet.has(utteranceId)) continue;
    const key = `${utteranceId}::${raw.toLowerCase()}`;
    if (seenUnclear.has(key)) continue;
    seenUnclear.add(key);
    unclearSpans.push({
      raw,
      utteranceId,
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
