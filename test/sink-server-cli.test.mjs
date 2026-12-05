import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from '../sink/cli.mjs';
import { saveConfig } from '../sink/config.mjs';
import { SinkEngine } from '../sink/core.mjs';
import { SINK_VERSION, createSinkServer } from '../sink/server.mjs';
import {
  generateLaunchdPlist,
  generateSystemdUnit,
  getServiceStatus,
  installService,
  uninstallService,
} from '../sink/service.mjs';

const CLI_PATH = fileURLToPath(new URL('../sink/cli.mjs', import.meta.url));

let tempDirs = [];
let activeServers = [];

async function makeTempDir(prefix = 'meet-sink-srv-') {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeBufferStream() {
  let content = '';
  return {
    stream: {
      write(chunk) {
        content += String(chunk);
      },
    },
    read() {
      return content;
    },
  };
}

function execFileAsync(cmd, args, options = {}) {
  return new Promise((resolve) => {
    execFileCallback(cmd, args, { encoding: 'utf8', ...options }, (err, stdout, stderr) => {
      resolve({
        code: err ? (typeof err.code === 'number' ? err.code : 1) : 0,
        stdout: stdout || '',
        stderr: stderr || '',
      });
    });
  });
}

afterEach(async () => {
  for (const srv of activeServers) {
    await srv.close();
  }
  activeServers = [];
  for (const dir of tempDirs) {
    await fsp.rm(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('sink/server HTTP contract and CSRF/auth guards', () => {
  it('binds 127.0.0.1, emits zero CORS headers, rejects OPTIONS/missing CSRF, and handles all v1 endpoints', async () => {
    const homeDir = await makeTempDir();
    const vaultDir = path.join(homeDir, 'Vault');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });

    const openedUris = [];
    const hookResolvers = [];
    const hookJobs = [];

    const engine = new SinkEngine({
      config: {
        vaultDir,
        graceSeconds: 60,
        onSessionEndCommand: 'echo stage3',
      },
      homeDir,
      openExternal: async (uri) => {
        openedUris.push(uri);
      },
      spawnHook: async (job) => {
        hookJobs.push(job);
        await new Promise((resolve) => hookResolvers.push(resolve));
        return { code: 0, signal: null, stdout: '', stderr: '' };
      },
    });

    const sinkServer = createSinkServer({ engine, port: 0, tickIntervalMs: 0 });
    activeServers.push(sinkServer);
    const info = await sinkServer.start();
    assert.equal(info.host, '127.0.0.1');
    assert.ok(info.port > 0);

    // 1. GET /v1/health
    const healthResp = await fetch(`${info.url}/v1/health`);
    assert.equal(healthResp.status, 200);
    assert.equal(healthResp.headers.get('access-control-allow-origin'), null);
    assert.equal(healthResp.headers.get('access-control-allow-methods'), null);
    const healthBody = await healthResp.json();
    assert.deepEqual(healthBody, {
      ok: true,
      version: SINK_VERSION,
      vaultDir: '~/Vault',
      activeSessions: 0,
      totalSessions: 0,
    });

    // 2. OPTIONS rejected without CORS headers
    const optResp = await fetch(`${info.url}/v1/sessions/abc_1762984812000`, {
      method: 'OPTIONS',
    });
    assert.ok(optResp.status === 403 || optResp.status === 405);
    assert.equal(optResp.headers.get('access-control-allow-origin'), null);

    // 3. Missing X-Meet-Sink header -> 403
    const noCsrfResp = await fetch(`${info.url}/v1/sessions/abc_1762984812000`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ meetingCode: 'abc', title: 'Test', startTime: 1762984812000 }),
    });
    assert.equal(noCsrfResp.status, 403);

    // 4. Wrong Content-Type -> 415
    const wrongTypeResp = await fetch(`${info.url}/v1/sessions/abc_1762984812000`, {
      method: 'PUT',
      headers: { 'Content-Type': 'text/plain', 'X-Meet-Sink': '1' },
      body: JSON.stringify({ meetingCode: 'abc', title: 'Test', startTime: 1762984812000 }),
    });
    assert.equal(wrongTypeResp.status, 415);

    // 5. Path traversal sessionId -> 400
    const badIdResp = await fetch(`${info.url}/v1/sessions/..%2Fetc`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'X-Meet-Sink': '1' },
      body: JSON.stringify({ title: 'Bad' }),
    });
    assert.equal(badIdResp.status, 400);

    // 6. PUT /v1/sessions/:sessionId
    const putResp = await fetch(`${info.url}/v1/sessions/abc-defg-hij_1762984812000`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Meet-Sink': '1',
      },
      body: JSON.stringify({
        meetingCode: 'abc-defg-hij',
        title: 'Meet - HTTP Test',
        startTime: 1762984812000,
        lastUpdated: 1762984815000,
        lifecycle: 'live',
        utterances: [
          {
            speaker: 'Alice',
            timestamp: '14:00:13',
            startMs: 1762984813000,
            text: 'Hello over HTTP',
          },
        ],
      }),
    });
    assert.equal(putResp.status, 200);
    const putBody = await putResp.json();
    assert.equal(putBody.ok, true);
    assert.equal(putBody.session.sessionId, 'abc-defg-hij_1762984812000');
    assert.equal(putBody.session.status, 'live');
    assert.equal(putBody.session.title, 'HTTP Test');
    assert.equal(putBody.session.syncedUpdatedAt, 1762984815000);
    assert.ok(putBody.session.noteRelPath.endsWith(' HTTP Test.md'));

    // 7. GET /v1/sessions + updated /v1/health counts
    const listResp = await fetch(`${info.url}/v1/sessions`);
    assert.equal(listResp.status, 200);
    const listBody = await listResp.json();
    assert.equal(listBody.ok, true);
    assert.equal(listBody.sessions.length, 1);

    const healthAfter = await (await fetch(`${info.url}/v1/health`)).json();
    assert.equal(healthAfter.activeSessions, 1);
    assert.equal(healthAfter.totalSessions, 1);

    // 8. POST /v1/sessions/:sessionId/open
    const openResp = await fetch(`${info.url}/v1/sessions/abc-defg-hij_1762984812000/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Meet-Sink': '1' },
      body: '{}',
    });
    assert.equal(openResp.status, 200);
    const openBody = await openResp.json();
    assert.equal(openBody.ok, true);
    assert.equal(openBody.opened, true);
    assert.ok(openBody.obsidianUri.startsWith('obsidian://open?path='));
    assert.equal(openBody.session.noteOpened, true);
    assert.equal(openedUris.length, 1);

    // 9. POST /v1/sessions/:sessionId/run-hook (first triggers, second queues)
    const hookResp1 = await fetch(`${info.url}/v1/sessions/abc-defg-hij_1762984812000/run-hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Meet-Sink': '1' },
      body: '{}',
    });
    assert.equal(hookResp1.status, 200);
    const hookBody1 = await hookResp1.json();
    assert.equal(hookBody1.ok, true);
    assert.equal(hookBody1.triggered, true);
    assert.equal(hookBody1.queued, false);

    await new Promise((r) => setTimeout(r, 10));
    const hookResp2 = await fetch(`${info.url}/v1/sessions/abc-defg-hij_1762984812000/run-hook`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Meet-Sink': '1' },
      body: '{}',
    });
    assert.equal(hookResp2.status, 200);
    const hookBody2 = await hookResp2.json();
    assert.equal(hookBody2.ok, true);
    assert.equal(hookBody2.triggered, false);
    assert.equal(hookBody2.queued, true);

    hookResolvers[0]();
    await new Promise((r) => setTimeout(r, 10));
    hookResolvers[1]();
    await engine.waitForHooks();
    assert.equal(hookJobs.length, 2);
  });

  it('enforces constant-time Bearer authToken on sessions and mutating routes when configured', async () => {
    const homeDir = await makeTempDir();
    const vaultDir = path.join(homeDir, 'Vault');
    await fsp.mkdir(vaultDir, { recursive: true });

    const engine = new SinkEngine({
      config: { vaultDir, authToken: 'super-secret-token' },
      homeDir,
    });
    const sinkServer = createSinkServer({ engine, port: 0, tickIntervalMs: 0 });
    activeServers.push(sinkServer);
    const info = await sinkServer.start();

    // /v1/health stays accessible
    const healthResp = await fetch(`${info.url}/v1/health`);
    assert.equal(healthResp.status, 200);

    // /v1/sessions requires bearer token
    assert.equal((await fetch(`${info.url}/v1/sessions`)).status, 401);
    assert.equal(
      (
        await fetch(`${info.url}/v1/sessions`, {
          headers: { Authorization: 'Bearer wrong-token' },
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${info.url}/v1/sessions`, {
          headers: { Authorization: 'Bearer super-secret-token' },
        })
      ).status,
      200,
    );

    // PUT requires bearer token + CSRF
    assert.equal(
      (
        await fetch(`${info.url}/v1/sessions/tok_1762984812000`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', 'X-Meet-Sink': '1' },
          body: JSON.stringify({ title: 'No Auth' }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${info.url}/v1/sessions/tok_1762984812000`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            'X-Meet-Sink': '1',
            Authorization: 'Bearer super-secret-token',
          },
          body: JSON.stringify({ title: 'Authed Call' }),
        })
      ).status,
      200,
    );
  });

  it('blocks DNS-rebinding Host/Origin, hardens run-hook, serves GET session, and exposes /v1/enrich/meta + confusion-pairs', async () => {
    const homeDir = await makeTempDir();
    const vaultDir = path.join(homeDir, 'Vault');
    const artifactsDir = path.join(vaultDir, 'Meetings', '_artifacts');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    await fsp.mkdir(artifactsDir, { recursive: true });

    const enrichCfgDir = path.join(homeDir, '.config', 'meeting-enrich');
    await fsp.mkdir(enrichCfgDir, { recursive: true });
    const enrichCfgPath = path.join(enrichCfgDir, 'config.json');
    await fsp.writeFile(
      enrichCfgPath,
      JSON.stringify(
        {
          providers: {
            openai: { apiKey: 'sk-secret-value-123' },
            custom: {
              baseUrl: 'http://127.0.0.1:1234/v1',
              headers: { Authorization: 'Bearer secret-hdr-999' },
            },
          },
          authToken: 'secret-enrich-tok',
          summarize: { model: 'local:default', maxTokens: 4096 },
        },
        null,
        2,
      ),
      'utf8',
    );

    const engine = new SinkEngine({
      config: {
        vaultDir,
        authToken: 'srv-token',
        onSessionEndCommand: 'meeting-enrich run',
      },
      homeDir,
    });
    const sinkServer = createSinkServer({
      engine,
      port: 0,
      tickIntervalMs: 0,
      env: { ...process.env, MEETING_ENRICH_CONFIG: enrichCfgPath },
    });
    activeServers.push(sinkServer);
    const info = await sinkServer.start();

    // 1. Host header DNS rebinding -> 403
    const evilHostStatus = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: info.port,
          path: '/v1/health',
          method: 'GET',
          headers: { Host: `evil.example:${info.port}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(evilHostStatus, 403);

    // 2. Origin header validation -> evil origin 403, allowed origins 200
    const badOriginResp = await fetch(`${info.url}/v1/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(badOriginResp.status, 403);

    for (const allowedOrigin of [
      'https://meet.google.com',
      'app://obsidian.md',
      'http://localhost:3000',
      'http://127.0.0.1:8080',
    ]) {
      const okResp = await fetch(`${info.url}/v1/health`, {
        headers: { Origin: allowedOrigin },
      });
      assert.equal(okResp.status, 200, `expected 200 for Origin ${allowedOrigin}`);
    }

    // 3. GET /v1/sessions/:sessionId -> 404 when missing, 200 with enrichment when present
    const missingGet = await fetch(`${info.url}/v1/sessions/missing_1762984812000`, {
      headers: { Authorization: 'Bearer srv-token' },
    });
    assert.equal(missingGet.status, 404);

    const sid = 'meta-test_1762984812000';
    await engine.upsertSession(sid, {
      meetingCode: 'meta-test',
      title: 'Meta Test Call',
      startTime: 1762984812000,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'Hello', timestamp: '14:00:01' }],
    });
    const enrichDir = path.join(artifactsDir, '.enrich');
    await fsp.mkdir(enrichDir, { recursive: true });
    await fsp.writeFile(
      path.join(enrichDir, `${sid}.json`),
      JSON.stringify({ status: 'completed', stage: 'summarize', progress: 1 }),
      'utf8',
    );

    const unauthGet = await fetch(`${info.url}/v1/sessions/${sid}`);
    assert.equal(unauthGet.status, 401);

    const getOne = await fetch(`${info.url}/v1/sessions/${sid}`, {
      headers: { Authorization: 'Bearer srv-token' },
    });
    assert.equal(getOne.status, 200);
    const getOneJson = await getOne.json();
    assert.equal(getOneJson.ok, true);
    assert.equal(getOneJson.session.sessionId, sid);
    assert.equal(getOneJson.session.minutesRelPath, `Meetings/_artifacts/${sid}-minutes.md`);
    assert.deepEqual(getOneJson.session.enrichment, {
      status: 'completed',
      stage: 'summarize',
      progress: 1,
    });

    // 4. POST /v1/sessions/:sessionId/run-hook rejects body.cmd (400) & invalid enrichOptions (400)
    const cmdInjectResp = await fetch(`${info.url}/v1/sessions/${sid}/run-hook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Meet-Sink': '1',
        Authorization: 'Bearer srv-token',
      },
      body: JSON.stringify({ cmd: 'touch /tmp/pwn' }),
    });
    assert.equal(cmdInjectResp.status, 400);

    const badOptsResp = await fetch(`${info.url}/v1/sessions/${sid}/run-hook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Meet-Sink': '1',
        Authorization: 'Bearer srv-token',
      },
      body: JSON.stringify({ dryRun: true, enrichOptions: { stages: ['invalid_stage'] } }),
    });
    assert.equal(badOptsResp.status, 400);

    const goodHookResp = await fetch(`${info.url}/v1/sessions/${sid}/run-hook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Meet-Sink': '1',
        Authorization: 'Bearer srv-token',
      },
      body: JSON.stringify({
        dryRun: true,
        enrichOptions: { stages: ['summarize'], preset: 'standup', chatter: 'aside' },
      }),
    });
    assert.equal(goodHookResp.status, 200);
    const goodHookJson = await goodHookResp.json();
    assert.equal(goodHookJson.env.MEET_ENRICH_STAGES, 'summarize');
    assert.equal(goodHookJson.env.MEET_ENRICH_PRESET, 'standup');
    assert.equal(goodHookJson.env.MEET_ENRICH_CHATTER, 'aside');

    // 5. GET /v1/enrich/meta enforces Bearer auth & redacts secrets
    assert.equal((await fetch(`${info.url}/v1/enrich/meta`)).status, 401);
    const metaResp = await fetch(`${info.url}/v1/enrich/meta`, {
      headers: { Authorization: 'Bearer srv-token' },
    });
    assert.equal(metaResp.status, 200);
    const metaJson = await metaResp.json();
    assert.equal(metaJson.ok, true);
    assert.equal(metaJson.configExists, true);
    assert.equal(metaJson.config.providers.openai.apiKey, '[REDACTED]');
    assert.equal(metaJson.config.providers.custom.headers.Authorization, '[REDACTED]');
    assert.equal(metaJson.config.authToken, '[REDACTED]');
    assert.equal(metaJson.config.summarize.model, 'local:default');
    assert.equal(metaJson.config.summarize.maxTokens, 4096);

    // 6. POST /v1/enrich/confusion-pairs enforces Bearer auth, CSRF, validation, and atomic upsert
    assert.equal(
      (
        await fetch(`${info.url}/v1/enrich/confusion-pairs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Meet-Sink': '1' },
          body: JSON.stringify({ heard: 'gee rpc', canonical: 'gRPC' }),
        })
      ).status,
      401,
    );
    assert.equal(
      (
        await fetch(`${info.url}/v1/enrich/confusion-pairs`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer srv-token',
          },
          body: JSON.stringify({ heard: 'gee rpc', canonical: 'gRPC' }),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${info.url}/v1/enrich/confusion-pairs`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Meet-Sink': '1',
            Authorization: 'Bearer srv-token',
          },
          body: JSON.stringify({ heard: '', canonical: 'gRPC' }),
        })
      ).status,
      400,
    );

    const cpResp1 = await fetch(`${info.url}/v1/enrich/confusion-pairs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Meet-Sink': '1',
        Authorization: 'Bearer srv-token',
      },
      body: JSON.stringify({ heard: 'gee rpc', canonical: 'gRPC', note: 'RPC framework' }),
    });
    assert.equal(cpResp1.status, 200);
    const cpJson1 = await cpResp1.json();
    assert.equal(cpJson1.totalPairs, 1);
    assert.equal(cpJson1.pair.canonical, 'gRPC');

    // Upsert same heard phrase (case-insensitive) updates instead of duplicating
    const cpResp2 = await fetch(`${info.url}/v1/enrich/confusion-pairs`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Meet-Sink': '1',
        Authorization: 'Bearer srv-token',
      },
      body: JSON.stringify({ heard: 'Gee RPC', canonical: 'gRPC-v2' }),
    });
    assert.equal(cpResp2.status, 200);
    const cpJson2 = await cpResp2.json();
    assert.equal(cpJson2.totalPairs, 1);
    const diskPairs = JSON.parse(
      await fsp.readFile(path.join(enrichCfgDir, 'confusion-pairs.json'), 'utf8'),
    );
    assert.equal(diskPairs.pairs.length, 1);
    assert.equal(diskPairs.pairs[0].canonical, 'gRPC-v2');
  });
});

describe('sink/service generators and management', () => {
  it('generates valid macOS launchd plist XML and Linux systemd unit with PATH preservation', () => {
    const plist = generateLaunchdPlist({
      nodePath: '/opt/homebrew/bin/node',
      cliPath: '/usr/local/lib/meet-sink/cli.mjs',
      configPath: '/Users/alice/.config/meet-sink/custom & test.json',
      envPath: '/Users/alice/.local/share/mise/shims:/opt/homebrew/bin:/usr/bin',
      homeDir: '/Users/alice',
    });

    assert.ok(plist.includes('<key>Label</key>'));
    assert.ok(plist.includes('<string>com.cye.meet-sink</string>'));
    assert.ok(plist.includes('<string>/opt/homebrew/bin/node</string>'));
    assert.ok(plist.includes('<string>/usr/local/lib/meet-sink/cli.mjs</string>'));
    assert.ok(plist.includes('<string>serve</string>'));
    assert.ok(plist.includes('<key>PATH</key>'));
    assert.ok(
      plist.includes('<string>/Users/alice/.local/share/mise/shims:/opt/homebrew/bin:/usr/bin</string>'),
    );
    assert.ok(plist.includes('custom &amp; test.json'));
    assert.ok(plist.includes('<key>RunAtLoad</key>\n  <true/>'));
    assert.ok(plist.includes('<key>KeepAlive</key>\n  <true/>'));

    const unit = generateSystemdUnit({
      nodePath: '/home/alice/.local/share/mise/shims/node',
      cliPath: '/home/alice/meet-cc/sink/cli.mjs',
      configPath: '',
      envPath: '/home/alice/.local/share/mise/shims:/usr/local/bin:/usr/bin',
      homeDir: '/home/alice',
    });

    assert.ok(unit.includes('[Unit]'));
    assert.ok(unit.includes('[Service]'));
    assert.ok(unit.includes('[Install]'));
    assert.ok(
      unit.includes('ExecStart=/home/alice/.local/share/mise/shims/node /home/alice/meet-cc/sink/cli.mjs serve'),
    );
    assert.ok(unit.includes('Environment="PATH=/home/alice/.local/share/mise/shims:/usr/local/bin:/usr/bin"'));
    assert.ok(unit.includes('WantedBy=default.target'));
  });

  it('installs, uninstalls, and reports service status using mocked service commands', async () => {
    const homeDir = await makeTempDir();
    const darwinCalls = [];
    const mockExec = async (cmd, args) => {
      darwinCalls.push(`${cmd} ${args.join(' ')}`);
      return { stdout: 'active\n', stderr: '' };
    };

    const dryDarwin = await installService({
      platform: 'darwin',
      homeDir,
      dryRun: true,
      execFile: mockExec,
      uid: 501,
    });
    assert.equal(dryDarwin.dryRun, true);
    assert.equal(dryDarwin.servicePathDisplay, '~/Library/LaunchAgents/com.cye.meet-sink.plist');
    assert.equal(fs.existsSync(dryDarwin.servicePath), false);
    assert.equal(darwinCalls.length, 0);

    const liveDarwin = await installService({
      platform: 'darwin',
      homeDir,
      dryRun: false,
      execFile: mockExec,
      uid: 501,
    });
    assert.equal(fs.existsSync(liveDarwin.servicePath), true);
    assert.deepEqual(darwinCalls, [
      'launchctl bootout gui/501/com.cye.meet-sink',
      `launchctl bootstrap gui/501 ${liveDarwin.servicePath}`,
      'launchctl kickstart -k gui/501/com.cye.meet-sink',
    ]);

    const status = await getServiceStatus({
      platform: 'darwin',
      homeDir,
      port: 1,
      execFile: mockExec,
      fetchFn: null,
      uid: 501,
    });
    assert.equal(status.installed, true);
    assert.equal(status.serviceActive, true);
    assert.equal(status.servicePathDisplay, '~/Library/LaunchAgents/com.cye.meet-sink.plist');

    await uninstallService({
      platform: 'darwin',
      homeDir,
      dryRun: false,
      execFile: mockExec,
      uid: 501,
    });
    assert.equal(fs.existsSync(liveDarwin.servicePath), false);

    // Linux install + uninstall flow
    const linuxCalls = [];
    const liveLinux = await installService({
      platform: 'linux',
      homeDir,
      dryRun: false,
      execFile: async (cmd, args) => {
        linuxCalls.push(`${cmd} ${args.join(' ')}`);
        return { stdout: 'active\n', stderr: '' };
      },
    });
    assert.equal(liveLinux.servicePathDisplay, '~/.config/systemd/user/meet-sink.service');
    assert.equal(fs.existsSync(liveLinux.servicePath), true);
    assert.deepEqual(linuxCalls, [
      'systemctl --user daemon-reload',
      'systemctl --user enable --now meet-sink.service',
    ]);
  });
});

describe('sink/cli commands, help layers, and subprocess execution', () => {
  it('renders layered --help with Examples on root and every subcommand', async () => {
    const helpPaths = [
      ['--help'],
      ['serve', '--help'],
      ['config', '--help'],
      ['config', 'show', '--help'],
      ['config', 'set', '--help'],
      ['service', '--help'],
      ['service', 'install', '--help'],
      ['service', 'uninstall', '--help'],
      ['service', 'status', '--help'],
      ['session', '--help'],
      ['session', 'list', '--help'],
      ['hook', '--help'],
      ['hook', 'run', '--help'],
      ['transcript', '--help'],
      ['transcript', 'backfill-ids', '--help'],
      ['plugin', '--help'],
      ['plugin', 'install', '--help'],
    ];

    for (const args of helpPaths) {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(args, { stdout: out.stream, stderr: err.stream });
      assert.equal(code, 0, `expected exit 0 for ${args.join(' ')}`);
      assert.ok(out.read().includes('Examples:'), `missing Examples: in ${args.join(' ')}`);
      assert.equal(err.read(), '');
    }
  });

  it('returns actionable error when vaultDir is missing for serve/session/hook/install', async () => {
    const homeDir = await makeTempDir();
    const cfgPath = path.join(homeDir, '.config', 'meet-sink', 'config.json');

    for (const args of [
      ['serve'],
      ['service', 'install', '--dry-run'],
      ['session', 'list'],
      ['hook', 'run', 'abc_1762984812000'],
    ]) {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(args, {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env: { MEET_SINK_CONFIG: cfgPath },
      });
      assert.equal(code, 1);
      assert.ok(err.read().includes('vaultDir is not configured'));
      assert.ok(err.read().includes('meet-sink config set --vault-dir'));
    }
  });

  it('supports config set/show, service --dry-run, session list, hook run, and serve', async () => {
    const homeDir = await makeTempDir();
    const cfgPath = path.join(homeDir, '.config', 'meet-sink', 'config.json');
    const vaultDir = path.join(homeDir, 'Obsidian');
    await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });
    const env = { MEET_SINK_CONFIG: cfgPath, PATH: process.env.PATH };

    // config set
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(
        [
          'config',
          'set',
          '--vault-dir',
          vaultDir,
          '--port',
          '27991',
          '--grace-seconds',
          '45',
          '--on-session-end',
          'echo hooked',
          '--run-hook-on-backfill',
          'true',
          '--json',
        ],
        { stdout: out.stream, stderr: err.stream, homeDir, env },
      );
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.vaultDir, '~/Obsidian');
      assert.equal(parsed.port, 27991);
      assert.equal(parsed.graceSeconds, 45);
      assert.equal(parsed.runHookOnBackfill, true);
    }

    // config show --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['config', 'show', '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.configPath, '~/.config/meet-sink/config.json');
      assert.equal(parsed.vaultDir, '~/Obsidian');
    }

    // service install --platform darwin --dry-run & linux --dry-run
    for (const plat of ['darwin', 'linux']) {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['service', 'install', '--platform', plat, '--dry-run', '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.platform, plat);
      assert.ok(parsed.content.length > 0);
    }

    // Seed a session in vault via SinkEngine
    const engine = new SinkEngine({ config: { vaultDir }, homeDir });
    const sid = 'cli-test_1762984812000';
    await engine.upsertSession(sid, {
      meetingCode: 'cli-test',
      title: 'CLI Session',
      startTime: 1762984812000,
      lifecycle: 'live',
      utterances: [{ speaker: 'Alice', text: 'CLI check', timestamp: '14:00:15' }],
    });

    // session list --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['session', 'list', '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.vaultDir, '~/Obsidian');
      assert.equal(parsed.sessions.length, 1);
      assert.equal(parsed.sessions[0].sessionId, sid);
    }

    // hook run --dry-run --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['hook', 'run', sid, '--dry-run', '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.command, 'echo hooked');
      assert.equal(parsed.env.MEET_SESSION_ID, sid);
      assert.equal(parsed.env.MEET_CODE, 'cli-test');
    }

    // serve in-process with ephemeral port 0
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      let observedUrl = '';
      const code = await runCli(['serve', '--port', '0'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
        waitForShutdown: async ({ info }) => {
          observedUrl = info.url;
          const resp = await fetch(`${info.url}/v1/health`);
          assert.equal(resp.status, 200);
          const json = await resp.json();
          assert.equal(json.vaultDir, '~/Obsidian');
          assert.equal(json.totalSessions, 1);
        },
      });
      assert.equal(code, 0, err.read());
      assert.ok(out.read().includes(observedUrl));
    }

    // Real subprocess execution of sink/cli.mjs verifying shebang/ESM entrypoint & real hook env
    const subRes = await execFileAsync(
      process.execPath,
      [
        CLI_PATH,
        'hook',
        'run',
        sid,
        '--cmd',
        'printf "%s|%s" "$MEET_SESSION_ID" "$MEET_TITLE"',
        '--json',
      ],
      {
        env: { ...process.env, HOME: homeDir, MEET_SINK_CONFIG: cfgPath },
      },
    );
    assert.equal(subRes.code, 0, subRes.stderr);
    const subJson = JSON.parse(subRes.stdout);
    assert.equal(subJson.triggered, true);
    assert.equal(subJson.exitCode, 0);
    assert.equal(subJson.stdout, `${sid}|CLI Session`);
  });

  it('supports transcript backfill-ids and plugin install CLI commands', async () => {
    const homeDir = await makeTempDir();
    const cfgPath = path.join(homeDir, '.config', 'meet-sink', 'config.json');
    const obsidianRoot = path.join(homeDir, 'Obsidian');
    const subVault = path.join(obsidianRoot, 'Work');
    await fsp.mkdir(path.join(obsidianRoot, '.obsidian'), { recursive: true });
    await fsp.mkdir(subVault, { recursive: true });
    const env = { MEET_SINK_CONFIG: cfgPath, PATH: process.env.PATH };

    await saveConfig({ vaultDir: subVault }, { configPath: cfgPath, homeDir });

    const engine = new SinkEngine({ config: { vaultDir: subVault }, homeDir });
    const sid = 'cli-bf_1762984812000';
    const sess = await engine.upsertSession(sid, {
      meetingCode: 'cli-bf',
      title: 'CLI Backfill',
      startTime: 1762984812000,
      lifecycle: 'backfill',
      utterances: [{ speaker: 'Alice', text: 'Line one', timestamp: '14:00:10' }],
    });
    const transcriptAbs = path.join(obsidianRoot, sess.transcriptRelPath);
    await fsp.writeFile(transcriptAbs, '# Legacy without IDs\n', 'utf8');

    // transcript backfill-ids --dry-run --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['transcript', 'backfill-ids', '--dry-run', '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.updated, 1);
      assert.equal(await fsp.readFile(transcriptAbs, 'utf8'), '# Legacy without IDs\n');
    }

    // transcript backfill-ids --json
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['transcript', 'backfill-ids', '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.dryRun, false);
      assert.equal(parsed.updated, 1);
      assert.ok((await fsp.readFile(transcriptAbs, 'utf8')).includes('^u001'));
    }

    // plugin install fails when manifest.json / main.js are missing
    const badPluginDir = path.join(homeDir, 'empty-plugin-dist');
    await fsp.mkdir(badPluginDir, { recursive: true });
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['plugin', 'install', '--plugin-dir', badPluginDir], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 1);
      assert.ok(err.read().includes('manifest.json'));
    }

    // Prepare valid plugin dist directory
    const pluginDist = path.join(homeDir, 'plugin-dist');
    await fsp.mkdir(pluginDist, { recursive: true });
    await fsp.writeFile(
      path.join(pluginDist, 'manifest.json'),
      JSON.stringify({ id: 'meeting-enrich', name: 'Meeting Enrich', version: '0.1.0' }),
      'utf8',
    );
    await fsp.writeFile(path.join(pluginDist, 'main.js'), 'module.exports = {};\n', 'utf8');
    await fsp.writeFile(path.join(pluginDist, 'styles.css'), '.me-pill { display: inline; }\n', 'utf8');

    // plugin install --dry-run
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(
        ['plugin', 'install', '--plugin-dir', pluginDist, '--enable', '--dry-run', '--json'],
        { stdout: out.stream, stderr: err.stream, homeDir, env },
      );
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.baseFileStatus, 'would_create');
      assert.equal(
        fs.existsSync(path.join(obsidianRoot, '.obsidian', 'plugins', 'meeting-enrich', 'main.js')),
        false,
      );
    }

    // plugin install --enable --json
    const baseFileAbs = path.join(subVault, 'Meetings', 'Meetings.base');
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(
        ['plugin', 'install', '--plugin-dir', pluginDist, '--enable', '--json'],
        { stdout: out.stream, stderr: err.stream, homeDir, env },
      );
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.ok, true);
      assert.equal(parsed.enabled, true);
      assert.equal(parsed.baseFileStatus, 'created');
      assert.equal(parsed.meetingsRelFolder, 'Work/Meetings');
      assert.deepEqual(parsed.copiedFiles, ['manifest.json', 'main.js', 'styles.css']);

      const installedMain = await fsp.readFile(
        path.join(obsidianRoot, '.obsidian', 'plugins', 'meeting-enrich', 'main.js'),
        'utf8',
      );
      assert.equal(installedMain, 'module.exports = {};\n');

      const communityPlugins = JSON.parse(
        await fsp.readFile(path.join(obsidianRoot, '.obsidian', 'community-plugins.json'), 'utf8'),
      );
      assert.deepEqual(communityPlugins, ['meeting-enrich']);

      const baseYaml = await fsp.readFile(baseFileAbs, 'utf8');
      assert.ok(baseYaml.includes('filters:'));
      assert.ok(baseYaml.includes('file.inFolder("Work/Meetings")'));
      assert.ok(baseYaml.includes('views:'));
      assert.ok(baseYaml.includes('type: table'));
      assert.ok(baseYaml.includes('name: "All Meetings"'));
      assert.ok(baseYaml.includes('property: date'));
      assert.ok(baseYaml.includes('direction: DESC'));
    }

    // Existing Meetings.base is NEVER overwritten (wx guard)
    await fsp.writeFile(baseFileAbs, '# custom user base\n', 'utf8');
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['plugin', 'install', '--plugin-dir', pluginDist, '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const parsed = JSON.parse(out.read());
      assert.equal(parsed.baseFileStatus, 'already_exists');
      assert.equal(await fsp.readFile(baseFileAbs, 'utf8'), '# custom user base\n');
    }

    // plugin install rejects manifest.json whose id !== 'meeting-enrich'
    const wrongIdPluginDir = path.join(homeDir, 'wrong-id-plugin-dist');
    await fsp.mkdir(wrongIdPluginDir, { recursive: true });
    await fsp.writeFile(
      path.join(wrongIdPluginDir, 'manifest.json'),
      JSON.stringify({ id: 'other-plugin', name: 'Other', version: '0.1.0' }),
      'utf8',
    );
    await fsp.writeFile(path.join(wrongIdPluginDir, 'main.js'), 'module.exports = {};\n', 'utf8');
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['plugin', 'install', '--plugin-dir', wrongIdPluginDir], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 1);
      assert.ok(err.read().includes('expected "meeting-enrich"'));
    }

    // Meetings.base escapes negated artifacts filter with JSON.stringify when folder has quotes
    const quotedVault = path.join(homeDir, 'QuotedVault');
    await fsp.mkdir(path.join(quotedVault, '.obsidian'), { recursive: true });
    await saveConfig(
      {
        vaultDir: quotedVault,
        meetingsSubdir: "Bob's Meetings",
        artifactsSubdir: "Bob's Meetings/_artifacts",
      },
      { configPath: cfgPath, homeDir },
    );
    {
      const out = makeBufferStream();
      const err = makeBufferStream();
      const code = await runCli(['plugin', 'install', '--plugin-dir', pluginDist, '--json'], {
        stdout: out.stream,
        stderr: err.stream,
        homeDir,
        env,
      });
      assert.equal(code, 0, err.read());
      const quotedBaseYaml = await fsp.readFile(
        path.join(quotedVault, "Bob's Meetings", 'Meetings.base'),
        'utf8',
      );
      assert.ok(
        quotedBaseYaml.includes(
          `- ${JSON.stringify(`!file.inFolder(${JSON.stringify("Bob's Meetings/_artifacts")})`)}`,
        ),
      );
    }
  });
});
