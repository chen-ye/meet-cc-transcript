import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { runCli } from '../sink/cli.mjs';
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
});
