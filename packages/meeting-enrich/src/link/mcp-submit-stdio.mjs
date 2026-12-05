#!/usr/bin/env node
import fsp from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';

import { createSubmitLinksMcpHandler } from './mcp-submit.mjs';

function resolveOutputPath(argv, env) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && i + 1 < argv.length) {
      return argv[i + 1];
    }
  }
  return env.MEETING_LINK_SUBMIT_OUT || '';
}

async function writeResultAtomic(filePath, payload) {
  const absPath = path.resolve(filePath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  const tmpPath = `${absPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await fsp.writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await fsp.rename(tmpPath, absPath);
  } catch (err) {
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // Ignore cleanup failures
    }
    throw err;
  }
}

const outPath = resolveOutputPath(process.argv.slice(2), process.env);
if (!outPath) {
  process.stderr.write('mcp-submit-stdio: missing --out <path> or MEETING_LINK_SUBMIT_OUT\n');
  process.exit(1);
}

const handler = createSubmitLinksMcpHandler({
  onValidPayload: async (payload) => {
    await writeResultAtomic(outPath, payload);
  },
});

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let queue = Promise.resolve();

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;

  queue = queue.then(async () => {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      process.stdout.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error' },
        })}\n`,
      );
      return;
    }

    const res = await handler.handleMessage(parsed);
    if (res.body !== null) {
      process.stdout.write(`${JSON.stringify(res.body)}\n`);
    }
  });
});

rl.on('close', () => {
  queue.catch((err) => {
    process.stderr.write(`mcp-submit-stdio error: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
});
