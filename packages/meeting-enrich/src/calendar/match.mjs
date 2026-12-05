const STATIC_TITLES = new Set([
  'ready to join?',
  'ready to join',
  'asking to be let in',
  'asking to be let in...',
  'asking to join',
  'asking to join...',
  "what's your name?",
  "what's your name",
  'video calls and meetings for everyone',
  'google meet',
  'meet',
  'you left the meeting',
  "you've left the call",
  'you have left the call',
  'return to home screen',
  'camera is off',
  'camera is starting',
  'no one else is here',
  'waiting for host',
  'waiting for the host',
  'meeting details',
]);

/**
 * Strip Google Meet prefixes/suffixes and return empty string for generic/code-only titles.
 */
export function cleanMeetingTitle(rawTitle, meetingCode = '') {
  if (!rawTitle || typeof rawTitle !== 'string') return '';
  let clean = rawTitle.trim();
  clean = clean.replace(/^Google Meet\s*[-–—:]\s*/i, '');
  clean = clean.replace(/^Meet\s*[-–—:]\s*/i, '');
  clean = clean.replace(/\s*[-–—:]\s*Google Meet$/i, '');
  clean = clean.replace(/\s*[-–—:]\s*Meet$/i, '');
  clean = clean.trim();

  const lower = clean.toLowerCase();
  const codeLower = typeof meetingCode === 'string' ? meetingCode.trim().toLowerCase() : '';
  if (
    !clean ||
    lower === 'google meet' ||
    lower === 'meet' ||
    lower.split('ready to join?').join('').replace(/[.\s]+/g, '') === '' ||
    lower.split('ready to join').join('').replace(/[.\s]+/g, '') === '' ||
    (codeLower &&
      (lower === codeLower ||
        lower === `google meet (${codeLower})` ||
        lower.split(codeLower).join('').replace(/\s+/g, '') === ''))
  ) {
    return '';
  }
  return clean;
}

const RESERVED_MEET_SLUGS = new Set(['lookup', 'new', 'landing', 'about', 'join']);

export function normalizeMeetCodeFromString(input) {
  if (!input || typeof input !== 'string') return '';
  const trimmed = input.trim();
  if (!trimmed) return '';

  const standard = /\b([a-z]{3}-[a-z]{4}-[a-z]{3})\b/i.exec(trimmed);
  if (standard) {
    return standard[1].toLowerCase();
  }

  const lookup = /meet\.google\.com\/lookup\/([a-z0-9][a-z0-9_-]*)/i.exec(trimmed);
  if (lookup) {
    return lookup[1].toLowerCase();
  }

  const meetUrl = /(?:https?:\/\/)?meet\.google\.com\/([a-z0-9][a-z0-9_-]*)/i.exec(trimmed);
  if (meetUrl) {
    const slug = meetUrl[1].toLowerCase();
    if (!RESERVED_MEET_SLUGS.has(slug)) {
      return slug;
    }
  }

  if (/^[a-z0-9][a-z0-9_-]{1,63}$/i.test(trimmed)) {
    const slug = trimmed.toLowerCase();
    if (!RESERVED_MEET_SLUGS.has(slug)) {
      return slug;
    }
  }

  return '';
}

export function extractMeetCodesFromEvent(event) {
  const codes = new Set();
  if (!event || typeof event !== 'object') return [];

  const confId = normalizeMeetCodeFromString(event.conferenceData?.conferenceId);
  if (confId) codes.add(confId);

  if (Array.isArray(event.conferenceData?.entryPoints)) {
    for (const ep of event.conferenceData.entryPoints) {
      const fromUri = normalizeMeetCodeFromString(ep?.uri);
      if (fromUri) codes.add(fromUri);
      if (ep?.entryPointType === 'video' && typeof ep?.label === 'string') {
        const fromLabel = normalizeMeetCodeFromString(ep.label);
        if (fromLabel) codes.add(fromLabel);
      }
    }
  }

  const hangout = normalizeMeetCodeFromString(event.hangoutLink);
  if (hangout) codes.add(hangout);

  for (const field of [event.location, event.description]) {
    if (typeof field !== 'string' || !field.includes('meet.google.com')) continue;
    const re =
      /https?:\/\/meet\.google\.com\/(?:lookup\/)?([a-z]{3}-[a-z]{4}-[a-z]{3}|[a-z0-9_-]+)/gi;
    let match;
    while ((match = re.exec(field)) !== null) {
      const c = normalizeMeetCodeFromString(match[0]);
      if (c) codes.add(c);
    }
  }

  return Array.from(codes);
}

function parseEventBound(bound, isEnd = false) {
  if (!bound || typeof bound !== 'object') return NaN;
  if (typeof bound.dateTime === 'string' && bound.dateTime) {
    return Date.parse(bound.dateTime);
  }
  if (typeof bound.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(bound.date)) {
    const [y, m, d] = bound.date.split('-').map(Number);
    if (isEnd) {
      return new Date(y, m - 1, d, 0, 0, 0, 0).getTime() - 1;
    }
    return new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  }
  return NaN;
}

export function parseEventTimeRange(event) {
  if (!event || typeof event !== 'object') return null;

  const startMs = parseEventBound(event.start, false);
  const endMs = parseEventBound(event.end, true);
  if (!Number.isFinite(startMs)) return null;
  return {
    startMs,
    endMs: Number.isFinite(endMs) && endMs >= startMs ? endMs : startMs + 3600000,
    isAllDay: Boolean(event.start?.date && !event.start?.dateTime),
  };
}

export function isUntitledSession(session) {
  if (!session || typeof session !== 'object') return false;
  const code = String(session.meetingCode || '').trim();
  const cleaned = cleanMeetingTitle(session.title || '', code);
  if (!cleaned) return true;
  const normalized = cleaned.replace(/\s+/g, ' ').trim().toLowerCase();
  if (STATIC_TITLES.has(normalized)) return true;
  return Boolean(session.hasGenericNoteTitle);
}

function extractPerson(person) {
  if (!person || typeof person !== 'object') return null;
  const name =
    typeof person.displayName === 'string' && person.displayName.trim()
      ? person.displayName.trim()
      : typeof person.name === 'string' && person.name.trim()
        ? person.name.trim()
        : null;
  const email =
    typeof person.email === 'string' && person.email.trim() ? person.email.trim() : null;
  if (name === null && email === null) return null;
  return { name, email };
}

function extractAttendees(rawAttendees) {
  if (!Array.isArray(rawAttendees)) return [];
  const out = [];
  for (const att of rawAttendees) {
    if (!att || typeof att !== 'object') continue;
    const name =
      typeof att.displayName === 'string' && att.displayName.trim()
        ? att.displayName.trim()
        : typeof att.name === 'string' && att.name.trim()
          ? att.name.trim()
          : null;
    const email =
      typeof att.email === 'string' && att.email.trim() ? att.email.trim() : null;
    if (name === null && email === null) continue;
    const responseStatus =
      typeof att.responseStatus === 'string' && att.responseStatus.trim()
        ? att.responseStatus.trim()
        : null;
    out.push({
      name,
      email,
      responseStatus,
      self: Boolean(att.self),
    });
  }
  return out;
}

function extractOptionalString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function extractDescription(rawDescription) {
  return extractOptionalString(rawDescription);
}

export function extractDriveFileIdFromUrl(fileUrl) {
  if (typeof fileUrl !== 'string' || !fileUrl.trim()) return null;
  let parsed;
  try {
    parsed = new URL(fileUrl.trim());
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'docs.google.com' && host !== 'drive.google.com') {
    return null;
  }
  const pathMatch =
    /^\/(?:(?:document|spreadsheets|presentation|forms|file)\/(?:u\/\d+\/)?d\/|drive\/(?:u\/\d+\/)?folders\/)([A-Za-z0-9_-]{3,})/.exec(
      parsed.pathname,
    );
  if (pathMatch) {
    return pathMatch[1];
  }
  const idParam = parsed.searchParams.get('id');
  if (idParam && /^[A-Za-z0-9_-]{3,}$/.test(idParam.trim())) {
    return idParam.trim();
  }
  return null;
}

export function extractAttachments(rawAttachments) {
  if (!Array.isArray(rawAttachments)) return [];
  const out = [];
  for (const att of rawAttachments) {
    if (!att || typeof att !== 'object') continue;
    const title = extractOptionalString(att.title);
    const fileUrl = extractOptionalString(att.fileUrl);
    const explicitFileId = extractOptionalString(att.fileId);
    const fileId = explicitFileId ?? extractDriveFileIdFromUrl(fileUrl);
    const mimeType = extractOptionalString(att.mimeType);
    if (title === null && fileUrl === null && fileId === null && mimeType === null) {
      continue;
    }
    out.push({
      title,
      fileUrl,
      fileId,
      mimeType,
    });
  }
  return out;
}

function extractUrlsFromText(text) {
  if (typeof text !== 'string' || !text) return [];
  const urls = [];
  const re = /https?:\/\/[^\s<>"'`)\]]+/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const cleaned = match[0].replace(/[.,;:!?]+$/, '');
    if (cleaned) urls.push(cleaned);
  }
  return urls;
}

export function extractLinksFromEvent(event) {
  if (!event || typeof event !== 'object') return [];
  const links = new Set();

  const addIfHttpUrl = (value) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      links.add(trimmed);
    }
  };

  addIfHttpUrl(event.htmlLink);
  addIfHttpUrl(event.hangoutLink);

  if (Array.isArray(event.conferenceData?.entryPoints)) {
    for (const ep of event.conferenceData.entryPoints) {
      addIfHttpUrl(ep?.uri);
    }
  }

  for (const url of extractUrlsFromText(event.location)) {
    links.add(url);
  }
  for (const url of extractUrlsFromText(event.description)) {
    links.add(url);
  }

  if (Array.isArray(event.attachments)) {
    for (const att of event.attachments) {
      addIfHttpUrl(att?.fileUrl);
    }
  }

  return Array.from(links);
}

function buildMatchedResult(candidate, matchType) {
  const ev = candidate.event;
  return {
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType,
    eventId: typeof ev.id === 'string' && ev.id.trim() ? ev.id.trim() : null,
    recurringEventId:
      typeof ev.recurringEventId === 'string' && ev.recurringEventId.trim()
        ? ev.recurringEventId.trim()
        : null,
    title: candidate.summary,
    startTime: candidate.range ? candidate.range.startMs : null,
    endTime: candidate.range ? candidate.range.endMs : null,
    eventStart: ev.start?.dateTime || ev.start?.date || '',
    organizer: extractPerson(ev.organizer),
    attendees: extractAttendees(ev.attendees),
    description: extractDescription(ev.description),
    htmlLink: extractOptionalString(ev.htmlLink),
    location: extractOptionalString(ev.location),
    attachments: extractAttachments(ev.attachments),
    links: extractLinksFromEvent(ev),
  };
}

function buildUnmatchedResult(reason) {
  return {
    schemaVersion: 'calendar.v1',
    matched: false,
    reason,
    matchType: null,
    eventId: null,
    recurringEventId: null,
    title: null,
    startTime: null,
    endTime: null,
    organizer: null,
    attendees: [],
    description: null,
    htmlLink: null,
    location: null,
    attachments: [],
    links: [],
  };
}

export function matchSessionToGcalEvent(session, events) {
  if (!session || !session.meetingCode || !Array.isArray(events) || events.length === 0) {
    return buildUnmatchedResult('no-events');
  }

  const rawCode = String(session.meetingCode).trim();
  const targetCode = normalizeMeetCodeFromString(rawCode) || rawCode.toLowerCase();
  if (!targetCode) {
    return buildUnmatchedResult('no-events');
  }

  const sessionTime = Number(session.startTime) || 0;

  const candidates = [];
  for (const ev of events) {
    if (!ev || ev.status === 'cancelled') continue;
    const summary = typeof ev.summary === 'string' ? ev.summary.replace(/\s+/g, ' ').trim() : '';
    if (!summary) continue;
    const cleaned = cleanMeetingTitle(summary, targetCode);
    if (!cleaned || STATIC_TITLES.has(cleaned.toLowerCase())) continue;

    const codes = extractMeetCodesFromEvent(ev);
    if (!codes.includes(targetCode)) continue;

    const range = parseEventTimeRange(ev);
    candidates.push({ event: ev, summary: cleaned, range });
  }

  if (candidates.length === 0) {
    return buildUnmatchedResult('no-code-match');
  }

  // Score candidates against session startTime
  const WINDOW_PAD_MS = 60 * 60 * 1000; // 1 hour grace around scheduled slot
  const MAX_TIME_DISTANCE_MS = 24 * 60 * 60 * 1000; // 24 hours fallback

  const scored = candidates.map((c) => {
    if (!c.range || !sessionTime) {
      return { ...c, insideWindow: false, distMs: Number.POSITIVE_INFINITY };
    }
    const insideWindow =
      sessionTime >= c.range.startMs - WINDOW_PAD_MS &&
      sessionTime <= c.range.endMs + WINDOW_PAD_MS;
    const mid = (c.range.startMs + c.range.endMs) / 2;
    const distMs = insideWindow
      ? Math.abs(sessionTime - c.range.startMs)
      : Math.abs(sessionTime - mid);
    return { ...c, insideWindow, distMs };
  });

  scored.sort((a, b) => {
    if (a.insideWindow !== b.insideWindow) return a.insideWindow ? -1 : 1;
    const aAllDay = Boolean(a.range?.isAllDay);
    const bAllDay = Boolean(b.range?.isAllDay);
    if (aAllDay !== bAllDay) return aAllDay ? 1 : -1;
    return a.distMs - b.distMs;
  });

  const best = scored[0];
  if (best.insideWindow || best.distMs <= MAX_TIME_DISTANCE_MS) {
    return buildMatchedResult(best, best.insideWindow ? 'time-window' : 'nearest-24h');
  }

  // If all matching calendar entries share one unambiguous summary (recurring fixed room), use it
  const uniqueSummaries = new Set(candidates.map((c) => c.summary));
  if (uniqueSummaries.size === 1) {
    return buildMatchedResult(best, 'unique-code-summary');
  }

  return buildUnmatchedResult('ambiguous-multiple-titles');
}

export function toCalendarV1Payload(matchResult) {
  if (!matchResult || !matchResult.matched) {
    return {
      schemaVersion: 'calendar.v1',
      matched: false,
      matchType: null,
      eventId: null,
      recurringEventId: null,
      title: null,
      startTime: null,
      endTime: null,
      organizer: null,
      attendees: [],
      description: null,
      htmlLink: null,
      location: null,
      attachments: [],
      links: [],
    };
  }

  return {
    schemaVersion: 'calendar.v1',
    matched: true,
    matchType: typeof matchResult.matchType === 'string' ? matchResult.matchType : null,
    eventId: typeof matchResult.eventId === 'string' ? matchResult.eventId : null,
    recurringEventId:
      typeof matchResult.recurringEventId === 'string' ? matchResult.recurringEventId : null,
    title: typeof matchResult.title === 'string' ? matchResult.title : null,
    startTime:
      typeof matchResult.startTime === 'number' && Number.isFinite(matchResult.startTime)
        ? matchResult.startTime
        : null,
    endTime:
      typeof matchResult.endTime === 'number' && Number.isFinite(matchResult.endTime)
        ? matchResult.endTime
        : null,
    organizer: matchResult.organizer ?? null,
    attendees: Array.isArray(matchResult.attendees) ? matchResult.attendees : [],
    description: typeof matchResult.description === 'string' ? matchResult.description : null,
    htmlLink: extractOptionalString(matchResult.htmlLink),
    location: extractOptionalString(matchResult.location),
    attachments: extractAttachments(matchResult.attachments),
    links: Array.isArray(matchResult.links) ? matchResult.links : [],
  };
}

export function parseNdjsonPages(stdout) {
  const raw = String(stdout || '');
  const firstBrace = raw.indexOf('{');
  if (firstBrace === -1) return [];
  const jsonPart = raw.slice(firstBrace).trim();

  // Single pretty-printed JSON object
  try {
    const single = JSON.parse(jsonPart);
    if (single && Array.isArray(single.items)) {
      return single.items;
    }
  } catch {
    // Fall through to NDJSON (--page-all) line-by-line parsing
  }

  const events = [];
  for (const line of jsonPart.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed.items)) {
      events.push(...parsed.items);
    }
  }
  return events;
}
