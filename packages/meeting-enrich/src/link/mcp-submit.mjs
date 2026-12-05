import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import { LinksAgentOutputSchema } from '../schemas/links.mjs';

export const SUBMIT_LINKS_SERVER_NAME = 'meeting_link_output';
export const SUBMIT_LINKS_TOOL_NAME = 'submit_links';
export const SUBMIT_LINKS_ALLOWED_TOOL_NAMES = Object.freeze([
  `${SUBMIT_LINKS_SERVER_NAME}_${SUBMIT_LINKS_TOOL_NAME}`,
  SUBMIT_LINKS_TOOL_NAME,
]);

const SUPPORTED_MCP_PROTOCOL_VERSIONS = new Set([
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
const DEFAULT_MCP_PROTOCOL_VERSION = '2025-03-26';
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const TOKEN_HMAC_KEY = 'meeting-link-mcp-auth';

export function constantTimeTokenMatch(provided, expected) {
  const a = crypto.createHmac('sha256', TOKEN_HMAC_KEY).update(String(provided)).digest();
  const b = crypto.createHmac('sha256', TOKEN_HMAC_KEY).update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

export function buildSubmitLinksInputSchema() {
  const { $schema: _ignoredSchema, ...schema } = z.toJSONSchema(LinksAgentOutputSchema);
  return schema;
}

function formatZodIssues(error) {
  return error.issues
    .slice(0, 12)
    .map((issue) => `${issue.path.join('.') || '<root>'}: ${issue.message}`)
    .join('; ');
}

export function createSubmitLinksMcpHandler({ onValidPayload } = {}) {
  let capturedPayload = null;
  const inputSchema = buildSubmitLinksInputSchema();

  async function handleMessage(message) {
    if (!message || typeof message !== 'object' || Array.isArray(message)) {
      return {
        statusCode: 400,
        isNotification: false,
        body: {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid Request' },
        },
      };
    }

    const id = message.id;
    const isNotification = id === undefined;

    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method) {
      return {
        statusCode: 400,
        isNotification: false,
        body: {
          jsonrpc: '2.0',
          id: id ?? null,
          error: { code: -32600, message: 'Invalid Request' },
        },
      };
    }

    const { method, params } = message;

    if (method === 'notifications/initialized' || (isNotification && method.startsWith('notifications/'))) {
      return {
        statusCode: 202,
        isNotification: true,
        body: null,
      };
    }

    if (method === 'initialize') {
      const requestedVersion =
        typeof params?.protocolVersion === 'string' &&
        SUPPORTED_MCP_PROTOCOL_VERSIONS.has(params.protocolVersion)
          ? params.protocolVersion
          : DEFAULT_MCP_PROTOCOL_VERSION;

      return {
        statusCode: 200,
        isNotification: false,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'meeting-link-output',
              version: '0.1.0',
            },
          },
        },
      };
    }

    if (method === 'ping') {
      return {
        statusCode: 200,
        isNotification: false,
        body: {
          jsonrpc: '2.0',
          id,
          result: {},
        },
      };
    }

    if (method === 'tools/list') {
      return {
        statusCode: 200,
        isNotification: false,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            tools: [
              {
                name: SUBMIT_LINKS_TOOL_NAME,
                description:
                  'Submit the final validated meeting links discovery payload (cues, verified, possibleRelated).',
                inputSchema,
              },
            ],
          },
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      if (toolName !== SUBMIT_LINKS_TOOL_NAME) {
        return {
          statusCode: 200,
          isNotification: false,
          body: {
            jsonrpc: '2.0',
            id,
            error: {
              code: -32602,
              message: `Unknown tool: ${String(toolName ?? '')}`,
            },
          },
        };
      }

      const validated = LinksAgentOutputSchema.safeParse(params?.arguments);
      if (!validated.success) {
        const issues = formatZodIssues(validated.error);
        return {
          statusCode: 200,
          isNotification: false,
          body: {
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `Validation error: ${issues}` }],
              isError: true,
            },
          },
        };
      }

      capturedPayload = validated.data;
      if (typeof onValidPayload === 'function') {
        await onValidPayload(validated.data);
      }

      return {
        statusCode: 200,
        isNotification: false,
        body: {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: 'Accepted links payload.' }],
            isError: false,
          },
        },
      };
    }

    if (isNotification) {
      return {
        statusCode: 202,
        isNotification: true,
        body: null,
      };
    }

    return {
      statusCode: 200,
      isNotification: false,
      body: {
        jsonrpc: '2.0',
        id,
        error: {
          code: -32601,
          message: `Method not found: ${method}`,
        },
      },
    };
  }

  return {
    handleMessage,
    getSubmittedPayload: () => capturedPayload,
  };
}

function sendHttpJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

async function readRequestBodyUtf8(req, maxBytes = MAX_HTTP_BODY_BYTES) {
  return await new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > maxBytes) {
        settled = true;
        const err = new Error('Request body too large');
        err.statusCode = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });

    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

export async function startSubmitLinksHttpServer() {
  const token = crypto.randomBytes(24).toString('hex');
  const sessionId = crypto.randomUUID();
  const handler = createSubmitLinksMcpHandler();

  const server = http.createServer(async (req, res) => {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : '';
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    if (!bearerMatch || !constantTimeTokenMatch(bearerMatch[1], token)) {
      sendHttpJson(
        res,
        401,
        { error: 'Unauthorized' },
        { 'WWW-Authenticate': 'Bearer' },
      );
      return;
    }

    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    if (reqUrl.pathname !== '/mcp') {
      sendHttpJson(res, 404, { error: 'Not Found' });
      return;
    }

    if (req.method !== 'POST') {
      sendHttpJson(
        res,
        405,
        { error: 'Method Not Allowed' },
        { Allow: 'POST', 'Mcp-Session-Id': sessionId },
      );
      return;
    }

    const rawSessionHeader = req.headers['mcp-session-id'];
    if (typeof rawSessionHeader === 'string' && rawSessionHeader.trim()) {
      if (!constantTimeTokenMatch(rawSessionHeader.trim(), sessionId)) {
        sendHttpJson(res, 404, { error: 'Unknown MCP session' });
        return;
      }
    }

    let rawBody;
    try {
      rawBody = await readRequestBodyUtf8(req);
    } catch (err) {
      const code = err?.statusCode === 413 ? 413 : 400;
      sendHttpJson(res, code, { error: err?.message || 'Failed to read request body' });
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      sendHttpJson(
        res,
        400,
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        },
        { 'Mcp-Session-Id': sessionId },
      );
      return;
    }

    const result = await handler.handleMessage(parsed);
    if (result.body === null) {
      res.writeHead(result.statusCode, {
        'Mcp-Session-Id': sessionId,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end();
      return;
    }

    sendHttpJson(res, result.statusCode, result.body, {
      'Mcp-Session-Id': sessionId,
    });
  });

  await new Promise((resolve, reject) => {
    function onError(err) {
      server.removeListener('listening', onListening);
      reject(err);
    }
    function onListening() {
      server.removeListener('error', onError);
      resolve();
    }
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(0, '127.0.0.1');
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  const url = `http://127.0.0.1:${port}/mcp`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    server.closeAllConnections?.();
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  };

  return {
    transport: 'http',
    url,
    token,
    sessionId,
    mcpServerConfig: {
      type: 'http',
      name: SUBMIT_LINKS_SERVER_NAME,
      url,
      headers: [{ name: 'Authorization', value: `Bearer ${token}` }],
    },
    getSubmittedPayload: async () => handler.getSubmittedPayload(),
    close,
  };
}

export async function createSubmitLinksStdioServer() {
  const realTmp = fs.realpathSync(os.tmpdir());
  const tmpDir = await fsp.mkdtemp(path.join(realTmp, 'meeting-link-submit-'));
  const resultPath = path.join(tmpDir, 'submit-links-result.json');
  const stdioEntrypoint = fileURLToPath(new URL('./mcp-submit-stdio.mjs', import.meta.url));

  let cleaned = false;
  const close = async () => {
    if (cleaned) return;
    cleaned = true;
    await fsp.rm(tmpDir, { recursive: true, force: true });
  };

  return {
    transport: 'stdio',
    resultPath,
    mcpServerConfig: {
      name: SUBMIT_LINKS_SERVER_NAME,
      command: process.execPath,
      args: [stdioEntrypoint, '--out', resultPath],
      env: [],
    },
    getSubmittedPayload: async () => {
      try {
        const raw = await fsp.readFile(resultPath, 'utf8');
        const parsed = LinksAgentOutputSchema.safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    close,
  };
}
