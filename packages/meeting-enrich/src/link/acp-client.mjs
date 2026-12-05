import { spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { Readable, Writable } from 'node:stream';

import * as acp from '@agentclientprotocol/sdk';

import {
  DEFAULT_ALLOWED_COMMANDS,
  buildAcpChildEnv,
  evaluateToolPermission,
  selectPermissionOutcome,
} from './permissions.mjs';

const MAX_STDERR_BYTES = 16 * 1024;
const GRACEFUL_EOF_WAIT_MS = 250;
const SIGKILL_GRACE_MS = 300;
const CONTAINMENT_ERROR_TAG = Symbol('containmentError');

export function parseAgentCommand(agentCmd) {
  if (Array.isArray(agentCmd)) {
    const parts = agentCmd.map((p) => String(p).trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new Error('ACP agent command array must not be empty');
    }
    return { command: parts[0], args: parts.slice(1), display: parts.join(' ') };
  }

  if (typeof agentCmd !== 'string' || !agentCmd.trim()) {
    throw new Error(
      'No ACP agent command configured. Pass --agent-cmd (for example: "opencode acp") or set link.acpCommand in meeting-enrich config.',
    );
  }

  const input = agentCmd.trim();
  const tokens = [];
  let current = '';
  let quote = '';
  let hasToken = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = '';
      } else if (ch === '\\' && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }

    if (ch === '\\' && i + 1 < input.length) {
      i += 1;
      current += input[i];
      hasToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (quote) {
    throw new Error(`Unterminated quote in ACP agent command: ${input}`);
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0) {
    throw new Error('ACP agent command must not be empty');
  }

  return { command: tokens[0], args: tokens.slice(1), display: input };
}

export function isPathWithinRoot(targetPath, rootPath) {
  const rel = path.relative(rootPath, targetPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

async function resolveRootPaths(roots) {
  const lexicalRoots = [];
  const realRoots = [];
  const seenLexical = new Set();
  const seenReal = new Set();

  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    const abs = path.resolve(root.trim());
    if (!seenLexical.has(abs)) {
      seenLexical.add(abs);
      lexicalRoots.push(abs);
    }
    try {
      const real = await fsp.realpath(abs);
      if (!seenReal.has(real)) {
        seenReal.add(real);
        realRoots.push(real);
      }
    } catch {
      if (!seenReal.has(abs)) {
        seenReal.add(abs);
        realRoots.push(abs);
      }
    }
  }

  return { lexicalRoots, realRoots };
}

function makeContainmentError(filePath, detail) {
  const err = acp.RequestError.invalidParams({ path: filePath }, detail);
  err[CONTAINMENT_ERROR_TAG] = true;
  return err;
}

export async function readContainedTextFile(
  params,
  { cwd, allowedReadRoots = [] },
) {
  const rawPath = typeof params?.path === 'string' ? params.path : '';
  if (!rawPath.trim() || rawPath.includes('\0')) {
    throw makeContainmentError(rawPath, 'Invalid file path');
  }

  const baseCwd = path.resolve(cwd);
  const { lexicalRoots, realRoots } = await resolveRootPaths([baseCwd, ...allowedReadRoots]);
  const lexicalTarget = path.isAbsolute(rawPath)
    ? path.resolve(rawPath)
    : path.resolve(baseCwd, rawPath);

  const allowedLexically =
    lexicalRoots.some((root) => isPathWithinRoot(lexicalTarget, root)) ||
    realRoots.some((root) => isPathWithinRoot(lexicalTarget, root));
  if (!allowedLexically) {
    throw makeContainmentError(
      rawPath,
      `Access denied: "${rawPath}" escapes allowed read roots`,
    );
  }

  let realTarget;
  try {
    realTarget = await fsp.realpath(lexicalTarget);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      throw acp.RequestError.resourceNotFound(rawPath);
    }
    throw err;
  }

  if (!realRoots.some((root) => isPathWithinRoot(realTarget, root))) {
    throw makeContainmentError(
      rawPath,
      `Access denied: "${rawPath}" resolves outside allowed read roots`,
    );
  }

  const stat = await fsp.stat(realTarget);
  if (!stat.isFile()) {
    throw acp.RequestError.invalidParams({ path: rawPath }, `Path is not a file: ${rawPath}`);
  }

  const fullText = await fsp.readFile(realTarget, 'utf8');
  const line = params?.line;
  const limit = params?.limit;

  if ((typeof line === 'number' && Number.isFinite(line)) || (typeof limit === 'number' && Number.isFinite(limit))) {
    const lines = fullText.split('\n');
    const startIdx = typeof line === 'number' && Number.isFinite(line) && line >= 1 ? Math.floor(line) - 1 : 0;
    const endIdx =
      typeof limit === 'number' && Number.isFinite(limit) && limit >= 0
        ? startIdx + Math.floor(limit)
        : undefined;
    return { content: lines.slice(startIdx, endIdx).join('\n') };
  }

  return { content: fullText };
}

function appendStderrTail(current, chunk) {
  const next = current + String(chunk);
  if (next.length <= MAX_STDERR_BYTES) return next;
  return next.slice(next.length - MAX_STDERR_BYTES);
}

async function terminateChildProcess(child, { immediate = false } = {}) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return;
  }

  await new Promise((resolve) => {
    let settled = false;
    let eofTimer = null;
    let killTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (eofTimer) clearTimeout(eofTimer);
      if (killTimer) clearTimeout(killTimer);
      child.removeListener('exit', finish);
      child.removeListener('error', finish);
      resolve();
    };

    child.once('exit', finish);
    child.once('error', finish);

    const sendSigtermAndEscalate = () => {
      if (settled || child.exitCode !== null || child.signalCode !== null) {
        finish();
        return;
      }
      try {
        child.kill('SIGTERM');
      } catch {
        finish();
        return;
      }
      killTimer = setTimeout(() => {
        if (!settled && child.exitCode === null && child.signalCode === null) {
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore already exited
          }
        }
        finish();
      }, SIGKILL_GRACE_MS);
      killTimer.unref?.();
    };

    if (immediate) {
      sendSigtermAndEscalate();
    } else {
      eofTimer = setTimeout(sendSigtermAndEscalate, GRACEFUL_EOF_WAIT_MS);
      eofTimer.unref?.();
    }
  });
}

export async function runAcpSession({
  agentCmd,
  cwd = process.cwd(),
  allowedReadRoots = [],
  allowedCommands = DEFAULT_ALLOWED_COMMANDS,
  allowedExactToolNames = [],
  mcpServers = [],
  prepareMcpServers,
  timeoutMs = 120000,
  signal,
  env = process.env,
  onProgress,
  run,
}) {
  if (typeof run !== 'function') {
    throw new Error('runAcpSession requires a run(sessionApi) callback');
  }

  const parsedCmd = parseAgentCommand(agentCmd);
  const resolvedCwd = path.resolve(cwd);
  const resolvedExtraRoots = allowedReadRoots
    .filter((r) => typeof r === 'string' && r.trim())
    .map((r) => path.resolve(r.trim()));

  const childEnv = buildAcpChildEnv(parsedCmd.command, parsedCmd.args, env);
  const child = spawn(parsedCmd.command, parsedCmd.args, {
    cwd: resolvedCwd,
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: false,
  });

  let stderrTail = '';
  child.stderr.on('data', (chunk) => {
    stderrTail = appendStderrTail(stderrTail, chunk);
  });
  child.stdin.on('error', () => {});
  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});

  const spawnErrorPromise = new Promise((_, reject) => {
    child.once('error', (err) => {
      reject(
        new Error(
          `Failed to spawn ACP agent "${parsedCmd.display}": ${err.message}`,
          { cause: err },
        ),
      );
    });
  });

  const stats = {
    steps: 0,
    rejectedCount: 0,
    permissionCalls: 0,
    fsReadCalls: 0,
  };
  const seenToolCallIds = new Set();

  const emitProgress = (event) => {
    if (typeof onProgress === 'function') {
      try {
        onProgress(event);
      } catch {
        // Progress callbacks must never break the ACP protocol loop
      }
    }
  };

  const stream = acp.ndJsonStream(
    Writable.toWeb(child.stdin),
    Readable.toWeb(child.stdout),
  );

  const clientApp = acp.client({ name: 'meeting-link' });

  clientApp.onRequest(
    acp.methods.client.session.requestPermission,
    async ({ params, signal: reqSignal }) => {
      if (reqSignal.aborted) {
        return { outcome: { outcome: 'cancelled' } };
      }

      const toolCall = params?.toolCall;
      if (toolCall?.toolCallId) {
        seenToolCallIds.add(toolCall.toolCallId);
      }
      stats.permissionCalls += 1;

      const decision = evaluateToolPermission(toolCall, {
        allowedCommands,
        allowedReadRoots: [resolvedCwd, ...resolvedExtraRoots],
        allowedExactToolNames,
      });
      if (!decision.allowed) {
        stats.rejectedCount += 1;
      }

      emitProgress({
        type: 'permission',
        toolCallId: toolCall?.toolCallId ?? null,
        kind: toolCall?.kind ?? null,
        name: toolCall?.name ?? null,
        title: toolCall?.title ?? null,
        allowed: decision.allowed,
        reason: decision.reason,
      });

      return selectPermissionOutcome(params?.options, decision.allowed);
    },
  );

  clientApp.onRequest(acp.methods.client.fs.readTextFile, async ({ params }) => {
    stats.fsReadCalls += 1;
    emitProgress({
      type: 'fs_read',
      path: params?.path ?? null,
    });
    try {
      return await readContainedTextFile(params, {
        cwd: resolvedCwd,
        allowedReadRoots: resolvedExtraRoots,
      });
    } catch (err) {
      if (err && err[CONTAINMENT_ERROR_TAG]) {
        stats.rejectedCount += 1;
      }
      throw err;
    }
  });

  const connection = clientApp.connect(stream);

  const abortController = new AbortController();
  let timeoutId = null;
  let abortedBySignalOrTimeout = false;

  const abortPromise = new Promise((_, reject) => {
    const onAbort = () => {
      abortedBySignalOrTimeout = true;
      const reason =
        abortController.signal.reason instanceof Error
          ? abortController.signal.reason
          : new Error(String(abortController.signal.reason || 'ACP session aborted'));
      connection.close(reason);
      reject(reason);
    };
    if (abortController.signal.aborted) {
      onAbort();
    } else {
      abortController.signal.addEventListener('abort', onAbort, { once: true });
    }
  });
  abortPromise.catch(() => {});

  const onExternalAbort = () => {
    abortController.abort(
      signal?.reason instanceof Error ? signal.reason : new Error('ACP session aborted by caller'),
    );
  };
  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      abortController.abort(new Error(`ACP agent timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeoutId.unref?.();
  }

  const closedPromise = connection.closed.then(() => {
    const detail = stderrTail.trim() ? `\nAgent stderr:\n${stderrTail.trim()}` : '';
    throw new Error(`ACP connection closed unexpectedly${detail}`);
  });
  closedPromise.catch(() => {});

  const startedAt = Date.now();
  const mcpCleanups = [];

  try {
    const workflowPromise = (async () => {
      const initResponse = await connection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: true,
            writeTextFile: false,
          },
        },
        clientInfo: {
          name: 'meeting-link',
          version: '0.1.0',
        },
      });

      const agentLabel = initResponse?.agentInfo?.name
        ? `${initResponse.agentInfo.name}${initResponse.agentInfo.version ? `@${initResponse.agentInfo.version}` : ''}`
        : parsedCmd.display;

      const resolvedMcpServers = [...(Array.isArray(mcpServers) ? mcpServers : [])];
      if (typeof prepareMcpServers === 'function') {
        const prepared = await prepareMcpServers({ initResponse, agentLabel });
        if (Array.isArray(prepared)) {
          resolvedMcpServers.push(...prepared);
        } else if (prepared && typeof prepared === 'object') {
          if (Array.isArray(prepared.mcpServers)) {
            resolvedMcpServers.push(...prepared.mcpServers);
          }
          if (typeof prepared.cleanup === 'function') {
            mcpCleanups.push(prepared.cleanup);
          }
        }
      }

      let sessionBuilder = connection.agent.buildSession(resolvedCwd);
      if (resolvedExtraRoots.length > 0) {
        sessionBuilder = sessionBuilder.withAdditionalDirectories(resolvedExtraRoots);
      }
      for (const mcpServer of resolvedMcpServers) {
        sessionBuilder = sessionBuilder.withMcpServer(mcpServer);
      }

      return await sessionBuilder.withSession(async (session) => {
        const promptAndCollectText = async (promptText) => {
          stats.steps += 1;
          const promptPromise = session.prompt(promptText);
          promptPromise.catch(() => {});

          let output = '';
          for (;;) {
            const msg = await session.nextUpdate();
            if (msg.kind === 'stop') {
              break;
            }
            const { update } = msg;
            if (update.sessionUpdate === 'tool_call') {
              if (update.toolCallId) {
                seenToolCallIds.add(update.toolCallId);
              }
              emitProgress({
                type: 'tool_call',
                toolCallId: update.toolCallId ?? null,
                kind: update.kind ?? null,
                name: update.name ?? null,
                title: update.title ?? null,
                status: update.status ?? 'pending',
              });
            } else if (update.sessionUpdate === 'tool_call_update') {
              if (update.toolCallId) {
                seenToolCallIds.add(update.toolCallId);
              }
              emitProgress({
                type: 'tool_call_update',
                toolCallId: update.toolCallId ?? null,
                kind: update.kind ?? null,
                name: update.name ?? null,
                title: update.title ?? null,
                status: update.status ?? null,
              });
            } else if (update.sessionUpdate === 'agent_message_chunk') {
              if (update.content?.type === 'text' && typeof update.content.text === 'string') {
                output += update.content.text;
              }
            }
          }

          const promptResult = await promptPromise;
          return {
            text: output,
            stopReason: promptResult?.stopReason ?? null,
          };
        };

        const result = await run({
          session,
          initResponse,
          agentLabel,
          promptAndCollectText,
        });

        const toolCalls = Math.max(seenToolCallIds.size, stats.permissionCalls) +
          (seenToolCallIds.size === 0 && stats.permissionCalls === 0 ? stats.fsReadCalls : 0);

        return {
          result,
          agentLabel,
          initResponse,
          trace: {
            steps: stats.steps,
            toolCalls,
            rejectedCount: stats.rejectedCount,
            durationMs: Math.max(0, Date.now() - startedAt),
          },
        };
      });
    })();

    return await Promise.race([
      workflowPromise,
      abortPromise,
      spawnErrorPromise,
      closedPromise,
    ]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
    if (abortedBySignalOrTimeout) {
      // Best-effort cancel notification before teardown is handled by closing connection/child
    }
    connection.close();
    try {
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // Ignore stream close errors
    }
    await terminateChildProcess(child, { immediate: abortedBySignalOrTimeout });
    for (const cleanup of mcpCleanups) {
      try {
        await cleanup();
      } catch {
        // Best-effort MCP server cleanup
      }
    }
  }
}
