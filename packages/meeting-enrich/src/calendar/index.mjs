import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';

import { DEFAULT_ENRICH_CONFIG, expandHomePath, loadEnrichConfig } from '../config.mjs';
import { CalendarV1Schema } from '../schemas/calendar.mjs';
import { fetchEventsForWindow, loadEventsFromFile } from './gws.mjs';
import {
  isUntitledSession,
  matchSessionToGcalEvent,
  toCalendarV1Payload,
} from './match.mjs';

export * from './match.mjs';
export * from './gws.mjs';

const DAY_MS = 86_400_000;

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
  gwsCommand = 'gws',
  configCalendarId = '',
  runner,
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

  const rawMatch = matchSessionToGcalEvent(
    {
      meetingCode: resolvedCode,
      startTime: resolvedStartTime,
    },
    candidateEvents,
  );

  return CalendarV1Schema.parse(toCalendarV1Payload(rawMatch));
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
