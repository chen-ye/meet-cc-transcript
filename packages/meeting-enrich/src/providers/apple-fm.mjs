import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { customProvider } from 'ai';
import { expandHomePath } from '../config.mjs';

const DEFAULT_SWIFT_SOURCE = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../swift/apple-fm.swift',
);

const compileLocks = new Map();
const probeCache = new WeakMap();
const defaultProbeCache = new Map();

export function clearAppleFmProbeCache() {
  defaultProbeCache.clear();
}

export async function getAppleFmBinaryInfo({
  swiftSourcePath = DEFAULT_SWIFT_SOURCE,
  cacheDir = '~/.cache/meeting-enrich',
  platform = process.platform,
  release = os.release(),
} = {}) {
  const source = await fsp.readFile(swiftSourcePath, 'utf8');
  const hash = crypto
    .createHash('sha256')
    .update(`${platform}:${release}\n`, 'utf8')
    .update(source, 'utf8')
    .digest('hex')
    .slice(0, 12);
  const resolvedCacheDir = expandHomePath(cacheDir);
  const binaryPath = path.join(resolvedCacheDir, 'bin', `apple-fm-${hash}`);
  return {
    swiftSourcePath,
    hash,
    cacheDir: resolvedCacheDir,
    binaryPath,
  };
}

function runSubprocess(command, args, { input = '', abortSignal, timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    if (abortSignal?.aborted) {
      reject(abortSignal.reason || new Error('Aborted'));
      return;
    }

    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let settled = false;
    let timer = null;

    function onAbort() {
      if (settled) return;
      settled = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
      child.kill('SIGTERM');
      reject(abortSignal.reason || new Error('Aborted'));
    }

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        abortSignal.removeEventListener('abort', onAbort);
      }
    }

    if (abortSignal) {
      abortSignal.addEventListener('abort', onAbort, { once: true });
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill('SIGTERM');
        reject(new Error(`${path.basename(command)} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }

    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });

    if (input) {
      child.stdin.write(input, 'utf8');
    }
    child.stdin.end();
  });
}

/**
 * Lazily and atomically compile `swift/apple-fm.swift` to
 * `<cacheDir>/bin/apple-fm-<sha256(src).slice(0,12)>` using an in-process mutex.
 */
export async function ensureAppleFmBinary({
  swiftSourcePath = DEFAULT_SWIFT_SOURCE,
  cacheDir = '~/.cache/meeting-enrich',
  compileRunner = runSubprocess,
} = {}) {
  const { binaryPath } = await getAppleFmBinaryInfo({ swiftSourcePath, cacheDir });

  try {
    await fsp.access(binaryPath, fs.constants.X_OK);
    return binaryPath;
  } catch {
    // Needs compilation
  }

  if (compileLocks.has(binaryPath)) {
    return compileLocks.get(binaryPath);
  }

  const compilePromise = (async () => {
    try {
      await fsp.access(binaryPath, fs.constants.X_OK);
      return binaryPath;
    } catch {
      // Proceed to compile
    }

    await fsp.mkdir(path.dirname(binaryPath), { recursive: true });
    const tmpPath = `${binaryPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

    try {
      const res = await compileRunner(
        'swiftc',
        ['-O', '-parse-as-library', swiftSourcePath, '-o', tmpPath],
        { timeoutMs: 180000 },
      );
      if (res.code !== 0) {
        const detail = (res.stderr || res.stdout || '').trim();
        throw new Error(
          `Failed to compile apple-fm Swift bridge (exit ${res.code})${detail ? `: ${detail}` : ''}`,
        );
      }
      await fsp.rename(tmpPath, binaryPath);
      return binaryPath;
    } catch (err) {
      try {
        await fsp.unlink(tmpPath);
      } catch {
        // Best-effort temp cleanup
      }
      throw err;
    }
  })().finally(() => {
    compileLocks.delete(binaryPath);
  });

  compileLocks.set(binaryPath, compilePromise);
  return compilePromise;
}

export async function probeAppleFoundationModels({
  swiftSourcePath = DEFAULT_SWIFT_SOURCE,
  cacheDir = '~/.cache/meeting-enrich',
  binaryPath: explicitBinaryPath = '',
  runCommand = runSubprocess,
  platform = process.platform,
} = {}) {
  if (platform !== 'darwin') {
    return {
      ok: false,
      available: false,
      reason: 'unsupported_platform',
      contextSize: 0,
      supportsLocale: false,
    };
  }

  const resolvedCacheDir = expandHomePath(cacheDir);
  const cacheKey = `${platform}\0${resolvedCacheDir}\0${swiftSourcePath}\0${explicitBinaryPath}`;

  let runnerCache;
  if (runCommand === runSubprocess) {
    runnerCache = defaultProbeCache;
  } else {
    runnerCache = probeCache.get(runCommand);
    if (!runnerCache) {
      runnerCache = new Map();
      probeCache.set(runCommand, runnerCache);
    }
  }

  if (runnerCache.has(cacheKey)) {
    return runnerCache.get(cacheKey);
  }

  const probePromise = (async () => {
    const binPath =
      explicitBinaryPath || (await ensureAppleFmBinary({ swiftSourcePath, cacheDir }));
    const res = await runCommand(binPath, ['--probe'], { timeoutMs: 30000 });
    const raw = res.stdout.trim();
    if (!raw) {
      throw new Error(
        `apple-fm --probe produced no output (exit ${res.code}): ${res.stderr.trim()}`,
      );
    }
    return JSON.parse(raw);
  })().catch((err) => {
    runnerCache.delete(cacheKey);
    throw err;
  });

  runnerCache.set(cacheKey, probePromise);
  return probePromise;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      parts.push(part.text);
    } else if (part.type === 'tool-call') {
      parts.push(`[Tool call ${part.toolName}: ${JSON.stringify(part.input)}]`);
    } else if (part.type === 'tool-result') {
      parts.push(`[Tool result ${part.toolName}: ${JSON.stringify(part.output)}]`);
    }
  }
  return parts.join('\n');
}

export function convertV4PromptToAppleInput(prompt) {
  const instructionsParts = [];
  const turnMessages = [];

  for (const msg of prompt || []) {
    if (!msg || typeof msg !== 'object') continue;
    const text = extractMessageText(msg.content);
    if (!text) continue;
    if (msg.role === 'system') {
      instructionsParts.push(text);
    } else {
      turnMessages.push({ role: msg.role, text });
    }
  }

  let promptText = '';
  if (turnMessages.length === 1 && turnMessages[0].role === 'user') {
    promptText = turnMessages[0].text;
  } else if (turnMessages.length > 0) {
    promptText = turnMessages
      .map((m) => {
        const label = m.role.charAt(0).toUpperCase() + m.role.slice(1);
        return `${label}: ${m.text}`;
      })
      .join('\n\n');
  }

  return {
    instructions: instructionsParts.join('\n\n'),
    prompt: promptText,
  };
}

function isSchemaNullable(schema) {
  if (!schema || typeof schema !== 'object') return false;
  if (schema.type === 'null') return true;
  if (Array.isArray(schema.type) && schema.type.includes('null')) return true;
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key]) && schema[key].some((b) => isSchemaNullable(b))) {
      return true;
    }
  }
  return false;
}

function resolveNonNullSchema(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  if (Array.isArray(schema.type)) {
    const nonNullTypes = schema.type.filter((t) => t !== 'null');
    if (nonNullTypes.length === 1) {
      return { ...schema, type: nonNullTypes[0] };
    }
  }
  for (const key of ['anyOf', 'oneOf']) {
    if (Array.isArray(schema[key])) {
      const nonNull = schema[key].filter((b) => b && b.type !== 'null');
      if (nonNull.length === 1) {
        return nonNull[0];
      }
    }
  }
  return schema;
}

export function backfillMissingNullableKeys(value, rawSchema) {
  if (value === null || value === undefined || !rawSchema || typeof rawSchema !== 'object') {
    return value;
  }

  const schema = resolveNonNullSchema(rawSchema);

  if (Array.isArray(value)) {
    if (schema.items && typeof schema.items === 'object') {
      return value.map((item) => backfillMissingNullableKeys(item, schema.items));
    }
    return value;
  }

  if (typeof value === 'object') {
    const props = schema.properties;
    if (props && typeof props === 'object') {
      const requiredSet = new Set(Array.isArray(schema.required) ? schema.required : []);
      const out = { ...value };
      for (const [key, propSchema] of Object.entries(props)) {
        if (!Object.hasOwn(out, key) || out[key] === undefined) {
          if (requiredSet.has(key) && isSchemaNullable(propSchema)) {
            out[key] = null;
          }
        } else {
          out[key] = backfillMissingNullableKeys(out[key], propSchema);
        }
      }
      return out;
    }
  }

  return value;
}

function collectUnsupportedWarnings(callOptions) {
  const warnings = [];
  if (Array.isArray(callOptions.tools) && callOptions.tools.length > 0) {
    warnings.push({
      type: 'unsupported',
      feature: 'tools',
      details: 'apple:system LanguageModelV4 bridge does not execute tool definitions.',
    });
  }
  for (const key of ['topP', 'topK', 'presencePenalty', 'frequencyPenalty', 'seed']) {
    if (callOptions[key] !== undefined) {
      warnings.push({ type: 'unsupported', feature: key });
    }
  }
  if (Array.isArray(callOptions.stopSequences) && callOptions.stopSequences.length > 0) {
    warnings.push({ type: 'unsupported', feature: 'stopSequences' });
  }
  return warnings;
}

export function createAppleFmLanguageModel(
  modelId = 'system',
  {
    swiftSourcePath = DEFAULT_SWIFT_SOURCE,
    cacheDir = '~/.cache/meeting-enrich',
    binaryPath: explicitBinaryPath = '',
    runCommand = runSubprocess,
    platform = process.platform,
    timeoutMs = 120000,
  } = {},
) {
  return {
    specificationVersion: 'v4',
    provider: 'apple',
    modelId,
    supportedUrls: {},

    async getContextSize() {
      try {
        const probe = await probeAppleFoundationModels({
          swiftSourcePath,
          cacheDir,
          binaryPath: explicitBinaryPath,
          runCommand,
          platform,
        });
        const ctx = probe?.contextSize;
        return typeof ctx === 'number' && Number.isFinite(ctx) && ctx > 0 ? ctx : 4096;
      } catch {
        return 4096;
      }
    },

    async doGenerate(callOptions) {
      if (platform !== 'darwin') {
        throw new Error('apple:system provider is only supported on macOS (darwin).');
      }

      const warnings = collectUnsupportedWarnings(callOptions);
      const { instructions, prompt } = convertV4PromptToAppleInput(callOptions.prompt);
      const binPath =
        explicitBinaryPath || (await ensureAppleFmBinary({ swiftSourcePath, cacheDir }));

      const bridgeRequest = {
        instructions: instructions || null,
        prompt,
        ...(callOptions.temperature !== undefined ? { temperature: callOptions.temperature } : {}),
        ...(callOptions.maxOutputTokens !== undefined
          ? { maxOutputTokens: callOptions.maxOutputTokens }
          : {}),
        ...(callOptions.responseFormat ? { responseFormat: callOptions.responseFormat } : {}),
      };

      const res = await runCommand(binPath, [], {
        input: JSON.stringify(bridgeRequest),
        abortSignal: callOptions.abortSignal,
        timeoutMs,
      });

      const rawOut = res.stdout.trim();
      if (!rawOut) {
        throw new Error(
          `apple-fm bridge produced empty stdout (exit ${res.code}): ${res.stderr.trim()}`,
        );
      }

      let parsed;
      try {
        parsed = JSON.parse(rawOut);
      } catch (err) {
        throw new Error(`apple-fm bridge returned invalid JSON: ${err.message}`, { cause: err });
      }

      if (!parsed.ok) {
        const codeTag = parsed.errorCode ? ` (${parsed.errorCode})` : '';
        const bridgeErr = new Error(
          `apple-fm bridge error${codeTag}: ${parsed.error || 'unknown error'}`,
        );
        if (typeof parsed.errorCode === 'string' && parsed.errorCode) {
          bridgeErr.code = parsed.errorCode;
        }
        if (typeof parsed.finishReason === 'string' && parsed.finishReason) {
          bridgeErr.finishReason = parsed.finishReason;
        }
        throw bridgeErr;
      }

      let text = typeof parsed.text === 'string' ? parsed.text : '';
      if (
        callOptions.responseFormat?.type === 'json' &&
        callOptions.responseFormat?.schema &&
        text.trim()
      ) {
        try {
          const decoded = JSON.parse(text);
          const backfilled = backfillMissingNullableKeys(decoded, callOptions.responseFormat.schema);
          text = JSON.stringify(backfilled);
        } catch {
          // Leave raw text untouched if not valid JSON so caller surfaces parse failure
        }
      }
      const inputTotal = Number.isFinite(parsed.inputTokens) ? parsed.inputTokens : undefined;
      const outputTotal = Number.isFinite(parsed.outputTokens) ? parsed.outputTokens : undefined;

      const unifiedFinish =
        parsed.finishReason === 'length' ||
        parsed.finishReason === 'content-filter' ||
        parsed.finishReason === 'error'
          ? parsed.finishReason
          : 'stop';

      return {
        content: [{ type: 'text', text }],
        ...(callOptions.responseFormat?.type === 'json' ? { structuredOutputText: text } : {}),
        finishReason: {
          unified: unifiedFinish,
          raw: typeof parsed.rawFinishReason === 'string' ? parsed.rawFinishReason : unifiedFinish,
        },
        usage: {
          inputTokens: {
            total: inputTotal,
            noCache: inputTotal,
            cacheRead: 0,
            cacheWrite: 0,
          },
          outputTokens: {
            total: outputTotal,
            text: outputTotal,
            reasoning: 0,
          },
        },
        warnings,
      };
    },

    async doStream(callOptions) {
      const result = await this.doGenerate(callOptions);
      const text = result.content
        .filter((c) => c.type === 'text')
        .map((c) => c.text)
        .join('');
      const textId = 'text-0';

      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue({
            type: 'stream-start',
            warnings: result.warnings || [],
          });
          controller.enqueue({ type: 'text-start', id: textId });
          if (text) {
            controller.enqueue({ type: 'text-delta', id: textId, delta: text });
          }
          controller.enqueue({ type: 'text-end', id: textId });
          controller.enqueue({
            type: 'finish',
            usage: result.usage,
            finishReason: result.finishReason,
          });
          controller.close();
        },
      });

      return { stream };
    },
  };
}

export function createAppleFmProvider(options = {}) {
  const systemModel = createAppleFmLanguageModel('system', options);
  return customProvider({
    languageModels: {
      system: systemModel,
    },
  });
}
