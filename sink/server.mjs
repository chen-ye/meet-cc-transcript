import { Buffer } from 'node:buffer';
import crypto from 'node:crypto';
import http from 'node:http';

import { SinkNotFoundError, SinkValidationError, isValidSessionId } from './core.mjs';

export const SINK_VERSION = '1.7.0';
const MAX_BODY_BYTES = 32 * 1024 * 1024;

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
} = {}) {
  if (!engine) {
    throw new Error('createSinkServer requires an engine instance');
  }

  let tickTimer = null;
  let boundPort = port;

  const server = http.createServer(async (req, res) => {
    try {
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

      // Enforce auth token (when configured) on all /v1/sessions routes
      if (pathname === '/v1/sessions' || pathname.startsWith('/v1/sessions/')) {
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
        const result = await engine.runSessionHook(sessionId, {
          cmd: typeof body.cmd === 'string' ? body.cmd : undefined,
          dryRun: Boolean(body.dryRun),
          wait: false,
        });
        sendJson(res, 200, result);
        return;
      }

      // PUT /v1/sessions/:sessionId
      const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
      if (sessionMatch) {
        if (method !== 'PUT') {
          sendJson(res, 405, { ok: false, error: 'Method not allowed' }, { Allow: 'PUT' });
          return;
        }
        const sessionId = decodeSessionId(sessionMatch[1]);
        const body = await readJsonBody(req, { allowEmpty: false });
        const session = await engine.upsertSession(sessionId, body);
        sendJson(res, 200, { ok: true, session });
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
