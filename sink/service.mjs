import { execFile as execFileCallback } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { contractHomePath } from './config.mjs';

export const LAUNCHD_LABEL = 'com.cye.meet-sink';
export const SYSTEMD_UNIT_NAME = 'meet-sink.service';

const DEFAULT_CLI_PATH = fileURLToPath(new URL('./cli.mjs', import.meta.url));

function escapeXml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeSystemdArg(arg) {
  const str = String(arg).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  if (/[\s"'\\$`]/.test(arg) || str.length === 0) {
    return `"${str}"`;
  }
  return str;
}

function escapeSystemdEnvValue(key, val) {
  const escaped = `${key}=${String(val)}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%');
  return `"${escaped}"`;
}

export function normalizeServicePlatform(platform = process.platform) {
  const p = String(platform || process.platform).trim().toLowerCase();
  if (p !== 'darwin' && p !== 'linux') {
    throw new Error(`Unsupported service platform "${p}". Supported platforms: darwin, linux`);
  }
  return p;
}

export function buildServicePath(rawPath = process.env.PATH || '', homeDir = os.homedir()) {
  const parts = String(rawPath || '')
    .split(':')
    .map((p) => p.trim())
    .filter(Boolean);
  const seen = new Set(parts);
  const fallbacks = [
    path.join(homeDir, '.local', 'share', 'mise', 'shims'),
    path.join(homeDir, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  for (const dir of fallbacks) {
    if (!seen.has(dir)) {
      seen.add(dir);
      parts.push(dir);
    }
  }
  return parts.join(':');
}

export function getServicePaths({ platform = process.platform, homeDir = os.homedir() } = {}) {
  const p = normalizeServicePlatform(platform);
  const resolvedHome = path.resolve(homeDir);
  if (p === 'darwin') {
    return {
      platform: p,
      servicePath: path.join(resolvedHome, 'Library', 'LaunchAgents', `${LAUNCHD_LABEL}.plist`),
      stdoutPath: path.join(resolvedHome, 'Library', 'Logs', 'meet-sink.out.log'),
      stderrPath: path.join(resolvedHome, 'Library', 'Logs', 'meet-sink.err.log'),
    };
  }
  return {
    platform: p,
    servicePath: path.join(resolvedHome, '.config', 'systemd', 'user', SYSTEMD_UNIT_NAME),
  };
}

export function generateLaunchdPlist({
  label = LAUNCHD_LABEL,
  nodePath = process.execPath,
  cliPath = DEFAULT_CLI_PATH,
  configPath = '',
  envPath = buildServicePath(),
  homeDir = os.homedir(),
  stdoutPath = path.join(homeDir, 'Library', 'Logs', 'meet-sink.out.log'),
  stderrPath = path.join(homeDir, 'Library', 'Logs', 'meet-sink.err.log'),
} = {}) {
  const programArgs = [nodePath, cliPath, 'serve'];
  if (configPath) {
    programArgs.push('--config', configPath);
  }

  const envEntries = [
    ['PATH', envPath],
    ['HOME', path.resolve(homeDir)],
  ];
  if (configPath) {
    envEntries.push(['MEET_SINK_CONFIG', configPath]);
  }

  const argsXml = programArgs.map((arg) => `      <string>${escapeXml(arg)}</string>`).join('\n');
  const envXml = envEntries
    .map(([k, v]) => `      <key>${escapeXml(k)}</key>\n      <string>${escapeXml(v)}</string>`)
    .join('\n');

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${escapeXml(label)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    argsXml,
    '  </array>',
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    envXml,
    '  </dict>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${escapeXml(stdoutPath)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${escapeXml(stderrPath)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

export function generateSystemdUnit({
  nodePath = process.execPath,
  cliPath = DEFAULT_CLI_PATH,
  configPath = '',
  envPath = buildServicePath(),
  homeDir = os.homedir(),
} = {}) {
  const execArgs = [nodePath, cliPath, 'serve'];
  if (configPath) {
    execArgs.push('--config', configPath);
  }
  const execStart = execArgs.map(escapeSystemdArg).join(' ');

  const envLines = [
    `Environment=${escapeSystemdEnvValue('PATH', envPath)}`,
    `Environment=${escapeSystemdEnvValue('HOME', path.resolve(homeDir))}`,
  ];
  if (configPath) {
    envLines.push(`Environment=${escapeSystemdEnvValue('MEET_SINK_CONFIG', configPath)}`);
  }

  return [
    '[Unit]',
    'Description=Google Meet to Obsidian Transcript Sink (meet-sink)',
    'After=network.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${execStart}`,
    'Restart=on-failure',
    'RestartSec=3',
    ...envLines,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

function defaultExecFile(cmd, args) {
  return new Promise((resolve, reject) => {
    execFileCallback(cmd, args, { encoding: 'utf8' }, (err, stdout, stderr) => {
      if (err) {
        const wrapped = new Error(`${cmd} ${args.join(' ')} failed: ${stderr || err.message}`);
        wrapped.code = err.code;
        wrapped.stdout = stdout || '';
        wrapped.stderr = stderr || '';
        reject(wrapped);
        return;
      }
      resolve({ stdout: stdout || '', stderr: stderr || '' });
    });
  });
}

function getUid() {
  return typeof process.getuid === 'function' ? process.getuid() : 501;
}

export async function installService({
  platform = process.platform,
  homeDir = os.homedir(),
  nodePath = process.execPath,
  cliPath = DEFAULT_CLI_PATH,
  configPath = '',
  envPath = buildServicePath(process.env.PATH, homeDir),
  dryRun = false,
  execFile = defaultExecFile,
  uid = getUid(),
} = {}) {
  const p = normalizeServicePlatform(platform);
  const paths = getServicePaths({ platform: p, homeDir });

  let content;
  let commands;

  if (p === 'darwin') {
    content = generateLaunchdPlist({
      label: LAUNCHD_LABEL,
      nodePath,
      cliPath,
      configPath,
      envPath,
      homeDir,
      stdoutPath: paths.stdoutPath,
      stderrPath: paths.stderrPath,
    });
    const domain = `gui/${uid}`;
    commands = [
      { cmd: 'launchctl', args: ['bootout', `${domain}/${LAUNCHD_LABEL}`], ignoreError: true },
      { cmd: 'launchctl', args: ['bootstrap', domain, paths.servicePath], ignoreError: false },
      { cmd: 'launchctl', args: ['kickstart', '-k', `${domain}/${LAUNCHD_LABEL}`], ignoreError: false },
    ];
  } else {
    content = generateSystemdUnit({
      nodePath,
      cliPath,
      configPath,
      envPath,
      homeDir,
    });
    commands = [
      { cmd: 'systemctl', args: ['--user', 'daemon-reload'], ignoreError: false },
      { cmd: 'systemctl', args: ['--user', 'enable', '--now', SYSTEMD_UNIT_NAME], ignoreError: false },
    ];
  }

  if (!dryRun) {
    await fsp.mkdir(path.dirname(paths.servicePath), { recursive: true });
    if (paths.stdoutPath) {
      await fsp.mkdir(path.dirname(paths.stdoutPath), { recursive: true });
    }
    await fsp.writeFile(paths.servicePath, content, 'utf8');

    for (const step of commands) {
      try {
        await execFile(step.cmd, step.args);
      } catch (err) {
        if (!step.ignoreError) {
          throw err;
        }
      }
    }
  }

  return {
    ok: true,
    dryRun,
    platform: p,
    servicePath: paths.servicePath,
    servicePathDisplay: contractHomePath(paths.servicePath, homeDir),
    content,
    commands: commands.map((c) => `${c.cmd} ${c.args.join(' ')}`),
  };
}

export async function uninstallService({
  platform = process.platform,
  homeDir = os.homedir(),
  dryRun = false,
  execFile = defaultExecFile,
  uid = getUid(),
} = {}) {
  const p = normalizeServicePlatform(platform);
  const paths = getServicePaths({ platform: p, homeDir });

  const commands =
    p === 'darwin'
      ? [{ cmd: 'launchctl', args: ['bootout', `gui/${uid}/${LAUNCHD_LABEL}`], ignoreError: true }]
      : [
          {
            cmd: 'systemctl',
            args: ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME],
            ignoreError: true,
          },
          { cmd: 'systemctl', args: ['--user', 'daemon-reload'], ignoreError: true },
        ];

  if (!dryRun) {
    if (p === 'darwin') {
      for (const step of commands) {
        try {
          await execFile(step.cmd, step.args);
        } catch (err) {
          if (!step.ignoreError) throw err;
        }
      }
      try {
        await fsp.unlink(paths.servicePath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    } else {
      try {
        await execFile(commands[0].cmd, commands[0].args);
      } catch {
        // Service may already be stopped or disabled
      }
      try {
        await fsp.unlink(paths.servicePath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
      try {
        await execFile(commands[1].cmd, commands[1].args);
      } catch {
        // daemon-reload may fail if systemd user session is unavailable
      }
    }
  }

  return {
    ok: true,
    dryRun,
    platform: p,
    servicePath: paths.servicePath,
    servicePathDisplay: contractHomePath(paths.servicePath, homeDir),
    commands: commands.map((c) => `${c.cmd} ${c.args.join(' ')}`),
  };
}

export async function getServiceStatus({
  platform = process.platform,
  homeDir = os.homedir(),
  port = 27182,
  execFile = defaultExecFile,
  fetchFn = typeof fetch === 'function' ? fetch : null,
  uid = getUid(),
} = {}) {
  const p = normalizeServicePlatform(platform);
  const paths = getServicePaths({ platform: p, homeDir });
  const installed = fs.existsSync(paths.servicePath);

  let serviceActive = false;
  let serviceManagerState = 'unknown';

  try {
    if (p === 'darwin') {
      await execFile('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`]);
      serviceActive = true;
      serviceManagerState = 'loaded';
    } else {
      const res = await execFile('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME]);
      const state = res.stdout.trim();
      serviceManagerState = state || 'unknown';
      serviceActive = state === 'active';
    }
  } catch (err) {
    serviceActive = false;
    serviceManagerState = err?.stdout?.trim() || 'inactive';
  }

  let daemonReachable = false;
  let health = null;

  if (fetchFn) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try {
        const resp = await fetchFn(`http://127.0.0.1:${port}/v1/health`, {
          signal: controller.signal,
        });
        if (resp.ok) {
          health = await resp.json();
          daemonReachable = Boolean(health && health.ok);
        }
      } finally {
        clearTimeout(timer);
      }
    } catch {
      // Daemon is not listening on localhost
      daemonReachable = false;
    }
  }

  return {
    ok: true,
    platform: p,
    servicePath: paths.servicePath,
    servicePathDisplay: contractHomePath(paths.servicePath, homeDir),
    installed,
    serviceActive,
    serviceManagerState,
    daemonReachable,
    port,
    health,
  };
}
