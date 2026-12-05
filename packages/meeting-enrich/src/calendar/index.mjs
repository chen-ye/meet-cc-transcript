import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { DEFAULT_ENRICH_CONFIG, expandHomePath, loadEnrichConfig } from '../config.mjs';
import { CalendarV1Schema } from '../schemas/calendar.mjs';
import { fetchEventsForWindow, loadEventsFromFile } from './gws.mjs';
import {
  cleanMeetingTitle,
  isUntitledSession,
  matchSessionToGcalEvent,
  parseEventTimeRange,
  toCalendarV1Payload,
} from './match.mjs';

export * from './match.mjs';
export * from './gws.mjs';

const DAY_MS = 86_400_000;

const RELATED_CALENDAR_STOPWORDS = new Set([
  'HTTPS', 'HTTP', 'URL', 'UTC', 'GMT', 'PST', 'PDT', 'EST', 'EDT',
  'CST', 'CDT', 'MST', 'MDT', 'AM', 'PM', 'ID', 'PIN', 'TEL',
  'US', 'UK', 'EU', 'OK', 'FYI', 'RSVP', 'RE', 'FW',
]);

export async function writeJsonAtomic(filePath, data) {
  const absPath = path.resolve(filePath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await fsp.writeFile(tmpPath, payload, 'utf8');
    await fsp.rename(tmpPath, absPath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
  return absPath;
}

async function readSinkConfigFile(sinkConfigPath) {
  if (!sinkConfigPath) return null;
  try {
    const raw = await fsp.readFile(sinkConfigPath, 'utf8');
    if (!raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return null;
  }
}

export async function resolveSinkConnection({
  sinkUrl = '',
  authToken = '',
  configPath = '',
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const loadedEnrich = await loadEnrichConfig({ configPath, env, homeDir });
  const enrichCfg = loadedEnrich.config;
  const sinkCfg = await readSinkConfigFile(
    env?.MEET_SINK_CONFIG
      ? expandHomePath(env.MEET_SINK_CONFIG, homeDir)
      : enrichCfg.sinkConfigPath,
  );

  const explicitUrl = typeof sinkUrl === 'string' ? sinkUrl.trim().replace(/\/+$/, '') : '';
  const envUrl =
    typeof env?.MEET_SINK_URL === 'string' ? env.MEET_SINK_URL.trim().replace(/\/+$/, '') : '';

  let resolvedUrl = explicitUrl || envUrl;
  if (!resolvedUrl) {
    if (enrichCfg.sinkUrl && enrichCfg.sinkUrl !== DEFAULT_ENRICH_CONFIG.sinkUrl) {
      resolvedUrl = enrichCfg.sinkUrl.replace(/\/+$/, '');
    } else if (sinkCfg && Number.isInteger(sinkCfg.port) && sinkCfg.port > 0) {
      resolvedUrl = `http://127.0.0.1:${sinkCfg.port}`;
    } else {
      resolvedUrl = (enrichCfg.sinkUrl || DEFAULT_ENRICH_CONFIG.sinkUrl).replace(/\/+$/, '');
    }
  }

  const resolvedToken =
    (typeof authToken === 'string' && authToken.trim()) ||
    (typeof env?.MEET_SINK_AUTH_TOKEN === 'string' && env.MEET_SINK_AUTH_TOKEN.trim()) ||
    (typeof sinkCfg?.authToken === 'string' && sinkCfg.authToken.trim()) ||
    '';

  return {
    sinkUrl: resolvedUrl,
    authToken: resolvedToken,
    enrichConfig: enrichCfg,
  };
}

function buildDaemonUnreachableError(sinkUrl, cause) {
  const detail = cause?.cause?.code || cause?.code || cause?.message || String(cause);
  return new Error(
    `meet-sink daemon is unreachable at ${sinkUrl} (${detail}). Start it with \`meet-sink serve\` or check \`meet-sink service status\`.`,
    { cause },
  );
}

export function createSinkHttpClient({
  sinkUrl,
  authToken = '',
  fetchImpl = globalThis.fetch,
} = {}) {
  const baseUrl = String(sinkUrl || DEFAULT_ENRICH_CONFIG.sinkUrl)
    .trim()
    .replace(/\/+$/, '');

  const buildHeaders = (withJson = false) => {
    const headers = {
      'X-Meet-Sink': '1',
    };
    if (withJson) {
      headers['Content-Type'] = 'application/json';
    }
    if (authToken) {
      headers.Authorization = `Bearer ${authToken}`;
    }
    return headers;
  };

  async function requestJson(urlPath, { method = 'GET', body } = {}) {
    const url = `${baseUrl}${urlPath}`;
    let res;
    try {
      res = await fetchImpl(url, {
        method,
        headers: buildHeaders(body !== undefined),
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (err) {
      throw buildDaemonUnreachableError(baseUrl, err);
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      // Response body may be empty or non-JSON on errors
    }

    if (!res.ok) {
      const msg = data?.error || `HTTP ${res.status} from ${url}`;
      const err = new Error(msg);
      err.statusCode = res.status;
      throw err;
    }

    return data;
  }

  return {
    sinkUrl: baseUrl,
    async listSessions() {
      const data = await requestJson('/v1/sessions', { method: 'GET' });
      if (!Array.isArray(data?.sessions)) {
        throw new Error(`Invalid /v1/sessions response from ${baseUrl}: missing sessions array`);
      }
      return data.sessions;
    },
    async getSession(sessionId) {
      const data = await requestJson(`/v1/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'GET',
      });
      return data?.session ?? null;
    },
    async updateSessionTitle(session, newTitle) {
      const data = await requestJson(
        `/v1/sessions/${encodeURIComponent(session.sessionId)}`,
        {
          method: 'PUT',
          body: {
            meetingCode: session.meetingCode,
            title: newTitle,
            startTime: session.startTime,
            lastUpdated: session.syncedUpdatedAt || session.startTime,
            lifecycle: session.status === 'prejoin' ? 'prejoin' : 'backfill',
          },
        },
      );
      return data?.session ?? null;
    },
  };
}

function resolveCalendarIdsFromConfig(calendarIds, primaryOnly, configCalendarId) {
  if (Array.isArray(calendarIds) && calendarIds.length > 0) {
    return calendarIds;
  }
  if (primaryOnly) {
    return ['primary'];
  }
  if (typeof configCalendarId === 'string' && configCalendarId.trim()) {
    return configCalendarId
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

function computeWindowIso(startTimes, { padDays = 2, fallbackDays = 30 } = {}) {
  const valid = startTimes.filter((t) => typeof t === 'number' && Number.isFinite(t) && t > 0);
  if (valid.length === 0) {
    const now = Date.now();
    return {
      timeMinIso: new Date(now - fallbackDays * DAY_MS).toISOString(),
      timeMaxIso: new Date(now + fallbackDays * DAY_MS).toISOString(),
    };
  }
  const minMs = Math.min(...valid) - padDays * DAY_MS;
  const maxMs = Math.max(...valid) + padDays * DAY_MS;
  return {
    timeMinIso: new Date(minMs).toISOString(),
    timeMaxIso: new Date(maxMs).toISOString(),
  };
}

export async function matchMeetingCalendar({
  transcript = null,
  meetingCode = '',
  startTime = null,
  events = null,
  eventsFile = '',
  calendarIds = [],
  primaryOnly = false,
  pageLimit = 20,
  padDays = 2,
  gwsCommand = 'gws',
  configCalendarId = '',
  runner,
  onEventsFetched,
  onWarning,
} = {}) {
  const resolvedCode = String(meetingCode || transcript?.meetingCode || '').trim();
  const resolvedStartTime =
    typeof startTime === 'number' && Number.isFinite(startTime)
      ? startTime
      : typeof transcript?.startTime === 'number' && Number.isFinite(transcript.startTime)
        ? transcript.startTime
        : null;

  if (!resolvedCode) {
    return CalendarV1Schema.parse(toCalendarV1Payload({ matched: false }));
  }

  let candidateEvents;
  if (Array.isArray(events)) {
    candidateEvents = events;
  } else if (eventsFile) {
    candidateEvents = await loadEventsFromFile(eventsFile);
  } else {
    const { timeMinIso, timeMaxIso } = computeWindowIso(
      resolvedStartTime !== null ? [resolvedStartTime] : [],
      { padDays },
    );
    const effectiveCalendarIds = resolveCalendarIdsFromConfig(
      calendarIds,
      primaryOnly,
      configCalendarId,
    );
    const fetched = await fetchEventsForWindow({
      timeMinIso,
      timeMaxIso,
      calendarIds: effectiveCalendarIds,
      primaryOnly,
      pageLimit,
      command: gwsCommand,
      runner,
      onWarning,
    });
    candidateEvents = fetched.events;
  }

  if (typeof onEventsFetched === 'function') {
    onEventsFetched(candidateEvents);
  }

  const rawMatch = matchSessionToGcalEvent(
    {
      meetingCode: resolvedCode,
      startTime: resolvedStartTime,
    },
    candidateEvents,
  );

  return CalendarV1Schema.parse(toCalendarV1Payload(rawMatch));
}

export function extractRelatedCalendarTerms(
  currentCalendar,
  events,
  { windowDays = 14 } = {},
) {
  if (
    !currentCalendar ||
    !currentCalendar.matched ||
    !Array.isArray(events) ||
    events.length === 0 ||
    typeof currentCalendar.startTime !== 'number' ||
    !Number.isFinite(currentCalendar.startTime)
  ) {
    return { siblingEvents: [], relatedCalendarTerms: [] };
  }

  const effectiveDays =
    typeof windowDays === 'number' && Number.isFinite(windowDays) && windowDays > 0
      ? windowDays
      : 14;
  const windowMs = effectiveDays * DAY_MS;

  const targetEmails = new Set();
  const targetNames = new Set();
  for (const att of currentCalendar.attendees || []) {
    if (!att || att.self) continue;
    if (typeof att.email === 'string' && att.email.trim()) {
      targetEmails.add(att.email.trim().toLowerCase());
    }
    if (typeof att.name === 'string' && att.name.trim()) {
      targetNames.add(att.name.trim().toLowerCase());
    }
  }
  if (currentCalendar.organizer) {
    const orgEmail = currentCalendar.organizer.email?.trim().toLowerCase() || '';
    const orgName = currentCalendar.organizer.name?.trim().toLowerCase() || '';
    const orgIsSelf = (currentCalendar.attendees || []).some(
      (a) => a?.self && ((orgEmail && a.email?.toLowerCase() === orgEmail) || (orgName && a.name?.toLowerCase() === orgName)),
    );
    if (!orgIsSelf) {
      if (orgEmail) targetEmails.add(orgEmail);
      if (orgName) targetNames.add(orgName);
    }
  }

  const currentRecId =
    typeof currentCalendar.recurringEventId === 'string' && currentCalendar.recurringEventId.trim()
      ? currentCalendar.recurringEventId.trim()
      : '';

  const siblingEvents = [];
  const termMap = new Map();
  const addTerm = (term) => {
    if (!term || typeof term.canonical !== 'string' || !term.canonical.trim()) return;
    const key = term.canonical.trim().toLowerCase();
    if (!termMap.has(key)) {
      termMap.set(key, {
        canonical: term.canonical.trim(),
        abbreviation: term.abbreviation || null,
        definition: term.definition || null,
        aliases: Array.isArray(term.aliases) ? [...term.aliases] : [],
        sourceTier: 'session-implicit',
        entityType: term.entityType || 'term',
      });
    }
  };

  const tokenRe =
    /\b([A-Z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|[A-Z][A-Z0-9]{1,9}|[a-z][A-Z][A-Za-z0-9]{1,20}|[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]{0,20})\b/g;

  for (const ev of events) {
    if (!ev || ev.status === 'cancelled') continue;
    if (currentCalendar.eventId && ev.id === currentCalendar.eventId) continue;

    const range = parseEventTimeRange(ev);
    if (!range) continue;
    if (Math.abs(range.startMs - currentCalendar.startTime) > windowMs) continue;

    const evRecId = typeof ev.recurringEventId === 'string' ? ev.recurringEventId.trim() : '';
    const sameSeries = Boolean(currentRecId && evRecId && currentRecId === evRecId);

    const evAttendees = Array.isArray(ev.attendees) ? ev.attendees : [];
    const sharesAttendee = evAttendees.some((att) => {
      if (!att || att.self) return false;
      const email = typeof att.email === 'string' ? att.email.trim().toLowerCase() : '';
      const name =
        typeof att.displayName === 'string'
          ? att.displayName.trim().toLowerCase()
          : typeof att.name === 'string'
            ? att.name.trim().toLowerCase()
            : '';
      return (email && targetEmails.has(email)) || (name && targetNames.has(name));
    });

    if (!sameSeries && !sharesAttendee) continue;

    const cleanedTitle = cleanMeetingTitle(typeof ev.summary === 'string' ? ev.summary : '');
    siblingEvents.push({
      eventId: typeof ev.id === 'string' ? ev.id : null,
      title: cleanedTitle || null,
      startTime: range.startMs,
      sameSeries,
    });

    const eventLabel = cleanedTitle ? `related calendar event "${cleanedTitle}"` : 'related calendar event';

    if (ev.organizer && typeof ev.organizer === 'object') {
      const orgName =
        typeof ev.organizer.displayName === 'string' && ev.organizer.displayName.trim()
          ? ev.organizer.displayName.trim()
          : typeof ev.organizer.name === 'string' && ev.organizer.name.trim()
            ? ev.organizer.name.trim()
            : '';
      if (orgName) {
        addTerm({
          canonical: orgName,
          definition: `Organizer in ${eventLabel}`,
          entityType: 'person',
        });
      }
    }

    for (const att of evAttendees) {
      if (!att) continue;
      const attName =
        typeof att.displayName === 'string' && att.displayName.trim()
          ? att.displayName.trim()
          : typeof att.name === 'string' && att.name.trim()
            ? att.name.trim()
            : '';
      if (attName) {
        addTerm({
          canonical: attName,
          definition: `Attendee in ${eventLabel}`,
          entityType: 'person',
        });
      }
    }

    for (const blob of [cleanedTitle, ev.description]) {
      if (typeof blob !== 'string' || !blob.trim()) continue;
      const stripped = blob.replace(/https?:\/\/\S+/gi, ' ');
      tokenRe.lastIndex = 0;
      let m;
      while ((m = tokenRe.exec(stripped)) !== null) {
        const tok = m[1];
        if (RELATED_CALENDAR_STOPWORDS.has(tok.toUpperCase())) continue;
        addTerm({
          canonical: tok,
          abbreviation: /^[A-Z0-9-]{2,10}$/.test(tok) ? tok : null,
          definition: `Term from ${eventLabel}`,
          entityType: 'term',
        });
      }
    }
  }

  return {
    siblingEvents,
    relatedCalendarTerms: Array.from(termMap.values()),
  };
}

export async function fetchRelatedCalendarTerms({
  calendar,
  events = null,
  eventsFile = '',
  windowDays = 14,
  calendarIds = [],
  primaryOnly = false,
  pageLimit = 20,
  gwsCommand = 'gws',
  configCalendarId = '',
  runner,
  onWarning,
} = {}) {
  if (!calendar || !calendar.matched || !Number.isFinite(calendar.startTime)) {
    return { siblingEvents: [], relatedCalendarTerms: [] };
  }

  let candidateEvents = null;
  try {
    if (Array.isArray(events)) {
      candidateEvents = events;
    } else if (eventsFile) {
      candidateEvents = await loadEventsFromFile(eventsFile);
    } else {
      const { timeMinIso, timeMaxIso } = computeWindowIso([calendar.startTime], {
        padDays: windowDays,
      });
      const effectiveCalendarIds = resolveCalendarIdsFromConfig(
        calendarIds,
        primaryOnly,
        configCalendarId,
      );
      const fetched = await fetchEventsForWindow({
        timeMinIso,
        timeMaxIso,
        calendarIds: effectiveCalendarIds,
        primaryOnly,
        pageLimit,
        command: gwsCommand,
        runner,
        onWarning,
      });
      candidateEvents = fetched.events;
    }
  } catch {
    return { siblingEvents: [], relatedCalendarTerms: [] };
  }

  return extractRelatedCalendarTerms(calendar, candidateEvents, { windowDays });
}

export async function backfillSinkCalendarTitles({
  sinkUrl,
  authToken = '',
  dryRun = false,
  primaryOnly = false,
  calendarIds = [],
  pageLimit = 20,
  gwsCommand = 'gws',
  configCalendarId = '',
  runner,
  events = null,
  eventsFile = '',
  fetchImpl = globalThis.fetch,
  onWarning,
} = {}) {
  const sink = createSinkHttpClient({ sinkUrl, authToken, fetchImpl });
  const sessions = await sink.listSessions();
  const untitled = sessions.filter((s) => s?.status !== 'prejoin' && isUntitledSession(s));

  if (untitled.length === 0) {
    return {
      ok: true,
      dryRun,
      mode: 'http',
      sinkUrl: sink.sinkUrl,
      calendarsQueried: [],
      eventsFetched: 0,
      totalSessions: sessions.length,
      untitledSessions: 0,
      updated: [],
      unmatched: [],
    };
  }

  let queriedCalendars = [];
  let allEvents;
  if (Array.isArray(events)) {
    allEvents = events;
  } else if (eventsFile) {
    allEvents = await loadEventsFromFile(eventsFile);
  } else {
    const { timeMinIso, timeMaxIso } = computeWindowIso(
      untitled.map((s) => Number(s.startTime)),
    );
    const effectiveCalendarIds = resolveCalendarIdsFromConfig(
      calendarIds,
      primaryOnly,
      configCalendarId,
    );
    const fetched = await fetchEventsForWindow({
      timeMinIso,
      timeMaxIso,
      calendarIds: effectiveCalendarIds,
      primaryOnly,
      pageLimit,
      command: gwsCommand,
      runner,
      onWarning,
    });
    queriedCalendars = fetched.calendarIds;
    allEvents = fetched.events;
  }

  const updated = [];
  const unmatched = [];

  for (const session of untitled) {
    const rawMatch = matchSessionToGcalEvent(session, allEvents);
    if (!rawMatch.matched) {
      unmatched.push({
        sessionId: session.sessionId,
        meetingCode: session.meetingCode,
        startedAt: session.startTime ? new Date(session.startTime).toISOString() : '',
        reason: rawMatch.reason,
      });
      continue;
    }

    const calendarV1 = CalendarV1Schema.parse(toCalendarV1Payload(rawMatch));
    let nextNoteRelPath = session.noteRelPath;

    if (!dryRun) {
      const updatedRecord = await sink.updateSessionTitle(session, calendarV1.title);
      if (updatedRecord?.noteRelPath) {
        nextNoteRelPath = updatedRecord.noteRelPath;
      }
    }

    updated.push({
      sessionId: session.sessionId,
      meetingCode: session.meetingCode,
      oldTitle: session.title,
      newTitle: calendarV1.title,
      matchType: calendarV1.matchType,
      eventId: calendarV1.eventId,
      noteRelPath: nextNoteRelPath,
    });
  }

  return {
    ok: true,
    dryRun,
    mode: 'http',
    sinkUrl: sink.sinkUrl,
    calendarsQueried: queriedCalendars,
    eventsFetched: allEvents.length,
    totalSessions: sessions.length,
    untitledSessions: untitled.length,
    updated,
    unmatched,
  };
}
