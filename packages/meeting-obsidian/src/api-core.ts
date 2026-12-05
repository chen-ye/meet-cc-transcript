import type {
  ApiResult,
  ChatterMode,
  ConfusionPairPayload,
  ConfusionPairResponse,
  EnrichMetaResponse,
  EnrichOptions,
  EnrichStage,
  HealthResponse,
  RequestUrlDescriptor,
  RequestUrlLikeResponse,
  RequestUrlTransport,
  RunHookResponse,
  SessionDetailResponse,
  SinkClientConfig,
} from './types';

export const DEFAULT_SINK_URL = 'http://127.0.0.1:27182';

const VALID_STAGES: ReadonlySet<EnrichStage> = new Set([
  'calendar',
  'glossary',
  'minutes',
  'link',
  'summarize',
]);

const VALID_CHATTER: ReadonlySet<ChatterMode> = new Set(['aside', 'omit', 'keep']);

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set([
  '127.0.0.1',
  'localhost',
  '[::1]',
  '::1',
]);

export function parseLoopbackSinkUrl(rawUrl: string | undefined | null): string | null {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:') {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  if (
    (parsed.pathname && !/^\/+$/.test(parsed.pathname)) ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return parsed.origin;
}

export function normalizeSinkUrl(rawUrl: string | undefined | null): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  if (!trimmed) return DEFAULT_SINK_URL;
  return parseLoopbackSinkUrl(trimmed) ?? DEFAULT_SINK_URL;
}

export function buildSinkHeaders(
  authToken: string | undefined | null,
  includeJsonContentType: boolean,
): Record<string, string> {
  const headers: Record<string, string> = {
    'X-Meet-Sink': '1',
    Accept: 'application/json',
  };
  if (includeJsonContentType) {
    headers['Content-Type'] = 'application/json';
  }
  const token = typeof authToken === 'string' ? authToken.trim() : '';
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

/**
 * Strip empty or default-only fields before sending enrichOptions to meet-sink.
 */
export function sanitizeEnrichOptions(
  raw: EnrichOptions | null | undefined,
): EnrichOptions | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const out: EnrichOptions = {};

  if (Array.isArray(raw.stages) && raw.stages.length > 0) {
    const deduped: EnrichStage[] = [];
    for (const stage of raw.stages) {
      if (VALID_STAGES.has(stage) && !deduped.includes(stage)) {
        deduped.push(stage);
      }
    }
    if (deduped.length > 0) {
      out.stages = deduped;
    }
  }

  if (typeof raw.preset === 'string') {
    const preset = raw.preset.trim();
    if (preset) {
      out.preset = preset;
    }
  }

  if (typeof raw.instructions === 'string') {
    const instructions = raw.instructions.trim();
    if (instructions) {
      out.instructions = instructions;
    }
  }

  if (typeof raw.minutesModel === 'string') {
    const minutesModel = raw.minutesModel.trim();
    if (minutesModel) {
      out.minutesModel = minutesModel;
    }
  }

  if (typeof raw.summarizeModel === 'string') {
    const summarizeModel = raw.summarizeModel.trim();
    if (summarizeModel) {
      out.summarizeModel = summarizeModel;
    }
  }

  if (typeof raw.chatter === 'string' && VALID_CHATTER.has(raw.chatter)) {
    out.chatter = raw.chatter;
  }

  if (raw.noLink === true) {
    out.noLink = true;
  }

  if (raw.allowOverwriteEdited === true) {
    out.allowOverwriteEdited = true;
  }

  return Object.keys(out).length > 0 ? out : null;
}

export function validateConfusionPairInput(
  payload: ConfusionPairPayload,
): { ok: true; value: ConfusionPairPayload } | { ok: false; error: string } {
  const heard = typeof payload.heard === 'string' ? payload.heard.trim() : '';
  if (!heard) {
    return { ok: false, error: 'Enter the misheard phrase.' };
  }
  if (heard.length > 200 || /[\0\r\n]/.test(heard)) {
    return { ok: false, error: 'Heard phrase must be a single line (200 chars max).' };
  }

  const canonical = typeof payload.canonical === 'string' ? payload.canonical.trim() : '';
  if (!canonical) {
    return { ok: false, error: 'Enter the canonical term.' };
  }
  if (canonical.length > 200 || /[\0\r\n]/.test(canonical)) {
    return { ok: false, error: 'Canonical term must be a single line (200 chars max).' };
  }

  const note = typeof payload.note === 'string' ? payload.note.trim() : '';
  if (note.includes('\0') || note.length > 500) {
    return { ok: false, error: 'Note must be 500 characters or fewer.' };
  }

  return {
    ok: true,
    value: note ? { heard, canonical, note } : { heard, canonical },
  };
}

export function buildHealthRequest(config: SinkClientConfig): RequestUrlDescriptor {
  const baseUrl = normalizeSinkUrl(config.sinkUrl);
  return {
    url: `${baseUrl}/v1/health`,
    method: 'GET',
    headers: buildSinkHeaders(config.authToken, false),
    throw: false,
  };
}

export function buildGetSessionRequest(
  config: SinkClientConfig,
  sessionId: string,
): RequestUrlDescriptor {
  const baseUrl = normalizeSinkUrl(config.sinkUrl);
  return {
    url: `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}`,
    method: 'GET',
    headers: buildSinkHeaders(config.authToken, false),
    throw: false,
  };
}

export function buildRunHookRequest(
  config: SinkClientConfig,
  sessionId: string,
  options: { enrichOptions?: EnrichOptions | null; dryRun?: boolean } = {},
): RequestUrlDescriptor {
  const baseUrl = normalizeSinkUrl(config.sinkUrl);
  const sanitized = sanitizeEnrichOptions(options.enrichOptions);
  const bodyObj: Record<string, unknown> = {};
  if (options.dryRun === true) {
    bodyObj.dryRun = true;
  }
  if (sanitized) {
    bodyObj.enrichOptions = sanitized;
  }

  return {
    url: `${baseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/run-hook`,
    method: 'POST',
    contentType: 'application/json',
    headers: buildSinkHeaders(config.authToken, true),
    body: JSON.stringify(bodyObj),
    throw: false,
  };
}

export function buildGetMetaRequest(config: SinkClientConfig): RequestUrlDescriptor {
  const baseUrl = normalizeSinkUrl(config.sinkUrl);
  return {
    url: `${baseUrl}/v1/enrich/meta`,
    method: 'GET',
    headers: buildSinkHeaders(config.authToken, false),
    throw: false,
  };
}

export function buildCreateConfusionPairRequest(
  config: SinkClientConfig,
  payload: ConfusionPairPayload,
): RequestUrlDescriptor {
  const baseUrl = normalizeSinkUrl(config.sinkUrl);
  const validated = validateConfusionPairInput(payload);
  const bodyPayload = validated.ok ? validated.value : payload;
  return {
    url: `${baseUrl}/v1/enrich/confusion-pairs`,
    method: 'POST',
    contentType: 'application/json',
    headers: buildSinkHeaders(config.authToken, true),
    body: JSON.stringify(bodyPayload),
    throw: false,
  };
}

function parseJsonSafely(response: RequestUrlLikeResponse): unknown {
  if (response.json !== undefined) {
    try {
      return response.json;
    } catch {
      // Obsidian's response.json getter may throw when body is non-JSON text
    }
  }
  if (typeof response.text === 'string' && response.text.trim()) {
    try {
      return JSON.parse(response.text);
    } catch {
      return null;
    }
  }
  return null;
}

function extractErrorMessage(parsed: unknown, status: number): string {
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    const err = (parsed as Record<string, unknown>).error;
    if (typeof err === 'string' && err.trim()) {
      return err.trim();
    }
  }
  return `Request failed with HTTP ${status}`;
}

function describeNetworkError(err: unknown, sinkUrl: string): string {
  const raw = err instanceof Error ? err.message : String(err ?? '');
  const trimmed = raw.trim();
  if (!trimmed || /ERR_CONNECTION_REFUSED|ECONNREFUSED|Failed to fetch|net::/i.test(trimmed)) {
    return `Cannot reach meet-sink at ${sinkUrl}`;
  }
  return `meet-sink unreachable (${trimmed})`;
}

export interface MeetSinkClient {
  getHealth(): Promise<ApiResult<HealthResponse>>;
  getSession(sessionId: string): Promise<ApiResult<SessionDetailResponse>>;
  runHook(
    sessionId: string,
    options?: { enrichOptions?: EnrichOptions | null; dryRun?: boolean },
  ): Promise<ApiResult<RunHookResponse>>;
  getMeta(): Promise<ApiResult<EnrichMetaResponse>>;
  addConfusionPair(payload: ConfusionPairPayload): Promise<ApiResult<ConfusionPairResponse>>;
}

export function createMeetSinkClient(
  transport: RequestUrlTransport,
  getConfig: () => SinkClientConfig,
): MeetSinkClient {
  async function execute<T>(
    buildDescriptor: (config: SinkClientConfig) => RequestUrlDescriptor,
  ): Promise<ApiResult<T>> {
    const config = getConfig();
    const rawSinkUrl = typeof config.sinkUrl === 'string' ? config.sinkUrl.trim() : '';
    if (rawSinkUrl && !parseLoopbackSinkUrl(rawSinkUrl)) {
      return {
        ok: false,
        offline: false,
        status: 0,
        error:
          'Refused non-loopback meet-sink URL (must use http://127.0.0.1, http://localhost, or http://[::1])',
      };
    }
    const baseUrl = normalizeSinkUrl(config.sinkUrl);
    const descriptor = buildDescriptor({ ...config, sinkUrl: baseUrl });
    let response: RequestUrlLikeResponse;
    try {
      response = await transport(descriptor);
    } catch (err) {
      return {
        ok: false,
        offline: true,
        status: 0,
        error: describeNetworkError(err, baseUrl),
      };
    }

    const status = typeof response?.status === 'number' ? response.status : 0;
    const parsed = parseJsonSafely(response);

    if (status >= 200 && status < 300) {
      if (parsed && typeof parsed === 'object') {
        return {
          ok: true,
          status,
          data: parsed as T,
        };
      }
      return {
        ok: false,
        offline: false,
        status,
        error: 'Received invalid JSON response from meet-sink',
      };
    }

    if (status === 0) {
      return {
        ok: false,
        offline: true,
        status: 0,
        error: `Cannot reach meet-sink at ${baseUrl}`,
      };
    }

    return {
      ok: false,
      offline: false,
      status,
      error: extractErrorMessage(parsed, status),
      unauthorized: status === 401,
      notFound: status === 404,
    };
  }

  return {
    getHealth() {
      return execute<HealthResponse>((config) => buildHealthRequest(config));
    },

    getSession(sessionId: string) {
      return execute<SessionDetailResponse>((config) =>
        buildGetSessionRequest(config, sessionId),
      );
    },

    runHook(sessionId: string, options = {}) {
      return execute<RunHookResponse>((config) =>
        buildRunHookRequest(config, sessionId, options),
      );
    },

    getMeta() {
      return execute<EnrichMetaResponse>((config) => buildGetMetaRequest(config));
    },

    async addConfusionPair(payload: ConfusionPairPayload) {
      const validated = validateConfusionPairInput(payload);
      if (!validated.ok) {
        return {
          ok: false,
          offline: false,
          status: 400,
          error: validated.error,
        };
      }
      return execute<ConfusionPairResponse>((config) =>
        buildCreateConfusionPairRequest(config, validated.value),
      );
    },
  };
}
