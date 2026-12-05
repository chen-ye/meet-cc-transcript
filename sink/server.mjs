import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import process from 'node:process';

import { contractHomePath, expandHomePath } from './config.mjs';
import {
  SinkNotFoundError,
  SinkValidationError,
  isValidSessionId,
  writeFileAtomic,
} from './core.mjs';

export const SINK_VERSION = '1.7.0';
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const ALLOWED_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const ALLOWED_ORIGIN_RE =
  /^(https:\/\/meet\.google\.com|app:\/\/obsidian\.md|http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?)$/i;
const SENSITIVE_KEY_RE =
  /(api[-_]?key|secret|password|passwd|credential|private[-_]?key|authorization|x-api-key|auth[-_]?token|access[-_]?token|refresh[-_]?token|bearer|token$)/i;

function constantTimeTokenMatch(provided, expected) {
  const hmacKey = 'meet-sink-auth-compare';
  const a = crypto.createHmac('sha256', hmacKey).update(String(provided)).digest();
  const b = crypto.createHmac('sha256', hmacKey).update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

async function readJsonBody(req, { allowEmpty = false } = {}) {
  const chunks = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) {
      const err = new Error('Request body too large');
      err.statusCode = 413;
      throw err;
    }
    chunks.push(buf);
  }

  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (allowEmpty) return {};
    throw new SinkValidationError('Request body must be a JSON object');
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SinkValidationError('Invalid JSON request body');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SinkValidationError('Request body must be a JSON object');
  }

  return parsed;
}

function decodeSessionId(rawSegment) {
  let decoded;
  try {
    decoded = decodeURIComponent(rawSegment);
  } catch {
    throw new SinkValidationError('Malformed sessionId encoding');
  }
  if (!isValidSessionId(decoded)) {
    throw new SinkValidationError(`Invalid sessionId: "${decoded}"`);
  }
  return decoded;
}

function checkHostAndOrigin(req) {
  const host = req.headers.host;
  if (typeof host !== 'string' || !ALLOWED_HOST_RE.test(host.trim())) {
    return {
      ok: false,
      statusCode: 403,
      error: 'Forbidden Host header',
    };
  }

  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (typeof origin !== 'string' || !ALLOWED_ORIGIN_RE.test(origin.trim())) {
      return {
        ok: false,
        statusCode: 403,
        error: 'Forbidden Origin header',
      };
    }
  }

  return { ok: true };
}

function redactSecretsDeep(value, insideSensitive = false) {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item, insideSensitive));
  }
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const keySensitive = insideSensitive || SENSITIVE_KEY_RE.test(k);
      if (keySensitive && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) {
        out[k] = v === '' ? '' : '[REDACTED]';
      } else {
        out[k] = redactSecretsDeep(v, keySensitive);
      }
    }
    return out;
  }
  if (insideSensitive) {
    return value === '' ? '' : '[REDACTED]';
  }
  return value;
}

function resolveEnrichConfigPath(engine, env) {
  const raw =
    env && typeof env.MEETING_ENRICH_CONFIG === 'string' && env.MEETING_ENRICH_CONFIG.trim()
      ? env.MEETING_ENRICH_CONFIG.trim()
      : '';
  if (raw) {
    return expandHomePath(raw, engine.homeDir);
  }
  return path.join(engine.homeDir, '.config', 'meeting-enrich', 'config.json');
}

async function readEnrichConfigRaw(configPath) {
  try {
    const raw = await fsp.readFile(configPath, 'utf8');
    if (!raw.trim()) {
      return { exists: true, parsed: {}, parseError: null };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { exists: true, parsed: null, parseError: 'Config root must be a JSON object' };
    }
    return { exists: true, parsed, parseError: null };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, parsed: null, parseError: null };
    }
    return { exists: true, parsed: null, parseError: err?.message || String(err) };
  }
}

function resolveConfusionPairsPath(engine, env, parsedConfig) {
  const rawEnv =
    env &&
    typeof env.MEETING_ENRICH_CONFUSION_PAIRS === 'string' &&
    env.MEETING_ENRICH_CONFUSION_PAIRS.trim()
      ? env.MEETING_ENRICH_CONFUSION_PAIRS.trim()
      : '';
  if (rawEnv) {
    return expandHomePath(rawEnv, engine.homeDir);
  }
  const fromConfig =
    (typeof parsedConfig?.glossary?.confusionPairsPath === 'string' &&
      parsedConfig.glossary.confusionPairsPath.trim()) ||
    (typeof parsedConfig?.confusionPairsPath === 'string' &&
      parsedConfig.confusionPairsPath.trim()) ||
    '';
  if (fromConfig) {
    return expandHomePath(fromConfig, engine.homeDir);
  }
  const configPath = resolveEnrichConfigPath(engine, env);
  return path.join(path.dirname(configPath), 'confusion-pairs.json');
}

function validateConfusionPairPayload(body) {
  if (typeof body.heard !== 'string') {
    throw new SinkValidationError('heard must be a non-empty string');
  }
  const heard = body.heard.trim();
  if (!heard || heard.length > 200 || /[\0\r\n]/.test(heard)) {
    throw new SinkValidationError('heard must be a non-empty single-line string (<= 200 chars)');
  }

  if (typeof body.canonical !== 'string') {
    throw new SinkValidationError('canonical must be a non-empty string');
  }
  const canonical = body.canonical.trim();
  if (!canonical || canonical.length > 200 || /[\0\r\n]/.test(canonical)) {
    throw new SinkValidationError('canonical must be a non-empty single-line string (<= 200 chars)');
  }

  let note = '';
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== 'string') {
      throw new SinkValidationError('note must be a string');
    }
    if (body.note.includes('\0')) {
      throw new SinkValidationError('note contains invalid NUL byte');
    }
    note = body.note.trim();
    if (note.length > 500) {
      throw new SinkValidationError('note exceeds 500 characters');
    }
  }

  return { heard, canonical, note };
}

function checkBearerAuth(req, expectedToken) {
  if (!expectedToken) return true;
  const authHeader = req.headers.authorization;
  if (typeof authHeader !== 'string') return false;
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match) return false;
  return constantTimeTokenMatch(match[1], expectedToken);
}

function checkCsrfHeaders(req) {
  const sinkHeader = req.headers['x-meet-sink'];
  if (sinkHeader !== '1') {
    return {
      ok: false,
      statusCode: 403,
      error: 'Missing or invalid X-Meet-Sink header',
    };
  }

  const contentType = String(req.headers['content-type'] || '')
    .trim()
    .toLowerCase();
  if (!contentType.startsWith('application/json')) {
    return {
      ok: false,
      statusCode: 415,
      error: 'Content-Type must start with application/json',
    };
  }

  return { ok: true };
}

export function createSinkServer({
  engine,
  port = 27182,
  tickIntervalMs = 5000,
  version = SINK_VERSION,
  env = process.env,
} = {}) {
  if (!engine) {
    throw new Error('createSinkServer requires an engine instance');
  }

  let tickTimer = null;
  let boundPort = port;
  let confusionPairsLock = Promise.resolve();

  const withConfusionPairsLock = (fn) => {
    const next = confusionPairsLock.then(fn, fn);
    confusionPairsLock = next.catch(() => {});
    return next;
  };

  const server = http.createServer(async (req, res) => {
    try {
      const hostOriginCheck = checkHostAndOrigin(req);
      if (!hostOriginCheck.ok) {
        sendJson(res, hostOriginCheck.statusCode, { ok: false, error: hostOriginCheck.error });
        return;
      }

      const method = (req.method || 'GET').toUpperCase();
      if (method === 'OPTIONS') {
        sendJson(
          res,
          405,
          { ok: false, error: 'OPTIONS preflight is not supported' },
          { Allow: 'GET, PUT, POST' },
        );
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = url.pathname;
      const authToken = typeof engine.config?.authToken === 'string' ? engine.config.authToken : '';

      // GET /v1/health
      if (pathname === '/v1/health') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
        const stats = await engine.getStats();
        sendJson(res, 200, {
          ok: true,
          version,
          vaultDir: stats.vaultDir,
          activeSessions: stats.activeSessions,
          totalSessions: stats.totalSessions,
        });
        return;
      }

      // Enforce auth token (when configured) on all /v1/sessions* and /v1/enrich* routes
      if (
        pathname === '/v1/sessions' ||
        pathname.startsWith('/v1/sessions/') ||
        pathname === '/v1/enrich' ||
        pathname.startsWith('/v1/enrich/')
      ) {
        if (!checkBearerAuth(req, authToken)) {
          sendJson(res, 401, { ok: false, error: 'Unauthorized' });
          return;
        }
      }

      // Enforce CSRF headers on all mutating methods
      if (method === 'PUT' || method === 'POST') {
        const csrf = checkCsrfHeaders(req);
        if (!csrf.ok) {
          sendJson(res, csrf.statusCode, { ok: false, error: csrf.error });
          return;
        }
      }

      // GET /v1/enrich/meta
      if (pathname === '/v1/enrich/meta') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
        const configPath = resolveEnrichConfigPath(engine, env);
        const { exists, parsed, parseError } = await readEnrichConfigRaw(configPath);
        const confusionPairsPath = resolveConfusionPairsPath(engine, env, parsed);
        const paths = engine._ensurePaths();
        sendJson(res, 200, {
          ok: true,
          configExists: exists,
          configPath: contractHomePath(configPath, engine.homeDir),
          config: parsed ? redactSecretsDeep(parsed) : null,
          ...(parseError ? { parseError } : {}),
          vaultDir: engine.getVaultDirDisplay(),
          artifactsDir: contractHomePath(paths.artifactsDirAbs, engine.homeDir),
          confusionPairsPath: contractHomePath(confusionPairsPath, engine.homeDir),
        });
        return;
      }

      // POST /v1/enrich/confusion-pairs
      if (pathname === '/v1/enrich/confusion-pairs') {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const body = await readJsonBody(req, { allowEmpty: false });
        const { heard, canonical, note } = validateConfusionPairPayload(body);

        const result = await withConfusionPairsLock(async () => {
          const configPath = resolveEnrichConfigPath(engine, env);
          const { parsed } = await readEnrichConfigRaw(configPath);
          const pairsPath = resolveConfusionPairsPath(engine, env, parsed);

          let doc = { version: 1, pairs: [] };
          try {
            const rawPairs = await fsp.readFile(pairsPath, 'utf8');
            if (rawPairs.trim()) {
              const existing = JSON.parse(rawPairs);
              if (Array.isArray(existing)) {
                doc = { version: 1, pairs: [...existing] };
              } else if (existing && typeof existing === 'object' && Array.isArray(existing.pairs)) {
                doc = { ...existing, pairs: [...existing.pairs] };
              } else {
                throw new Error('confusion-pairs.json must be an array or { pairs: [] }');
              }
            }
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              throw err;
            }
          }

          const entry = {
            heard,
            canonical,
            ...(note ? { note } : {}),
            updatedAt: new Date(engine.now()).toISOString(),
          };
          const heardKey = heard.toLowerCase();
          const idx = doc.pairs.findIndex(
            (p) => p && typeof p.heard === 'string' && p.heard.trim().toLowerCase() === heardKey,
          );
          if (idx >= 0) {
            doc.pairs[idx] = entry;
          } else {
            doc.pairs.push(entry);
          }

          await writeFileAtomic(pairsPath, `${JSON.stringify(doc, null, 2)}\n`);
          return {
            ok: true,
            path: contractHomePath(pairsPath, engine.homeDir),
            pair: entry,
            totalPairs: doc.pairs.length,
          };
        });

        sendJson(res, 200, result);
        return;
      }

      // GET /v1/sessions
      if (pathname === '/v1/sessions') {
        if (method !== 'GET') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'GET' });
          return;
        }
        const sessions = await engine.listSessions();
        sendJson(res, 200, { ok: true, sessions });
        return;
      }

      // POST /v1/sessions/:sessionId/open
      const openMatch = /^\/v1\/sessions\/([^/]+)\/open$/.exec(pathname);
      if (openMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const sessionId = decodeSessionId(openMatch[1]);
        const body = await readJsonBody(req, { allowEmpty: true });
        const result = await engine.openSessionNote(sessionId, body);
        sendJson(res, 200, {
          ok: true,
          opened: result.opened,
          obsidianUri: result.obsidianUri,
          session: result.session,
        });
        return;
      }

      // POST /v1/sessions/:sessionId/run-hook
      const hookMatch = /^\/v1\/sessions\/([^/]+)\/run-hook$/.exec(pathname);
      if (hookMatch) {
        if (method !== 'POST') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'POST' });
          return;
        }
        const sessionId = decodeSessionId(hookMatch[1]);
        const body = await readJsonBody(req, { allowEmpty: true });
        if (Object.hasOwn(body, 'cmd') && body.cmd !== undefined) {
          throw new SinkValidationError('Overriding hook command via HTTP body.cmd is not allowed');
        }
        const result = await engine.runSessionHook(sessionId, {
          dryRun: Boolean(body.dryRun),
          wait: false,
          enrichOptions: body.enrichOptions,
        });
        sendJson(res, 200, result);
        return;
      }

      // GET | PUT /v1/sessions/:sessionId
      const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        if (method === 'GET') {
          const sessionId = decodeSessionId(sessionMatch[1]);
          const session = await engine.getSession(sessionId);
          if (!session) {
            sendJson(res, 404, { ok: false, error: `Session not found: ${sessionId}` });
            return;
          }
          sendJson(res, 200, { ok: true, session });
          return;
        }
        if (method === 'PUT') {
          const sessionId = decodeSessionId(sessionMatch[1]);
          const body = await readJsonBody(req, { allowEmpty: false });
          const session = await engine.upsertSession(sessionId, body);
          sendJson(res, 200, { ok: true, session });
          return;
        }
        sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'GET, PUT' });
        return;
      }

      sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      if (err instanceof SinkValidationError || err?.statusCode === 400) {
        sendJson(res, 400, { ok: false, error: err.message });
        return;
      }
      if (err instanceof SinkNotFoundError || err?.statusCode === 404) {
        sendJson(res, 404, { ok: false, error: err.message });
        return;
      }
      if (err?.statusCode === 413) {
        sendJson(res, 413, { ok: false, error: err.message });
        return;
      }
      engine.logger?.error?.('[meet-sink] Unhandled server error:', err);
      sendJson(res, 500, { ok: false, error: 'Internal server error' });
    }
  });

  async function start() {
    await engine.init();

    await new Promise((resolve, reject) => {
      function onError(err) {
        server.off('listening', onListening);
        reject(err);
      }
      function onListening() {
        server.off('error', onError);
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          boundPort = addr.port;
        }
        resolve();
      }
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

    if (tickIntervalMs > 0) {
      tickTimer = setInterval(() => {
        engine.tick().catch((err) => {
          engine.logger?.warn?.('[meet-sink] Tick error:', err);
        });
      }, tickIntervalMs);
      if (typeof tickTimer.unref === 'function') {
        tickTimer.unref();
      }
    }

    return {
      host: '127.0.0.1',
      port: boundPort,
      url: `http://127.0.0.1:${boundPort}`,
    };
  }

  async function close() {
    if (tickTimer) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }

  return {
    server,
    start,
    close,
    get port() {
      return boundPort;
    },
  };
}
