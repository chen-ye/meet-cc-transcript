#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import {
  contractHomePath,
  expandHomePath,
  loadConfig,
  normalizeConfig,
  resolveConfigPath,
  resolveVaultPaths,
  saveConfig,
} from './config.mjs';
import {
  SinkEngine,
  SinkNotFoundError,
  SinkValidationError,
  toPosixRelPath,
  writeFileAtomic,
} from './core.mjs';
import { SINK_VERSION, createSinkServer } from './server.mjs';
import { getServiceStatus, installService, uninstallService } from './service.mjs';

const DEFAULT_PLUGIN_DIR = fileURLToPath(
  new URL('../packages/meeting-obsidian/dist', import.meta.url),
);

const ROOT_HELP = `meet-sink v${SINK_VERSION} — Local Obsidian Markdown sink & service manager for Google Meet

Usage:
  meet-sink <command> [options]

Commands:
  serve                    Start the local HTTP sink daemon on 127.0.0.1
  config show | set        Inspect or update ~/.config/meet-sink/config.json
  service install | uninstall | status
                           Manage native launchd (macOS) or systemd --user (Linux) service
  session list             List recorded sessions from the vault state store
  hook run <session-id>    Execute or dry-run the Stage 3 post-call hook command
  transcript backfill-ids  Re-render *-transcript.md with deterministic ^u### block IDs
  plugin install           Install the Obsidian plugin and Meetings.base view into the vault

Global Options:
  --config <path>          Override config file path (or set MEET_SINK_CONFIG)
  -h, --help               Show help for a command or subcommand

Examples:
  meet-sink config set --vault-dir "~/Documents/Obsidian"
  meet-sink serve --port 27182 --vault-dir "~/Documents/Obsidian"
  meet-sink service install --vault-dir "~/Documents/Obsidian" --dry-run
  meet-sink session list --json
  meet-sink hook run abc-defg-hij_1762984812000 --dry-run
  meet-sink transcript backfill-ids --dry-run
  meet-sink plugin install --enable
`;

const SERVE_HELP = `Usage:
  meet-sink serve [--port <n>] [--vault-dir <path>] [--config <path>]

Options:
  --port <n>               Port to bind on 127.0.0.1 (default: from config or 27182)
  --vault-dir <path>       Obsidian vault directory override (accepts ~/...)
  --config <path>          Override config file path
  -h, --help               Show this help

Examples:
  meet-sink serve
  meet-sink serve --port 27182 --vault-dir "~/Documents/Obsidian"
`;

const CONFIG_HELP = `Usage:
  meet-sink config <show|set> [options]

Subcommands:
  show                     Print active configuration (with ~/ paths)
  set                      Persist configuration values to config.json

Examples:
  meet-sink config show
  meet-sink config show --json
  meet-sink config set --vault-dir "~/Documents/Obsidian" --grace-seconds 60
`;

const CONFIG_SHOW_HELP = `Usage:
  meet-sink config show [--json] [--config <path>]

Options:
  --json                   Output configuration as JSON
  --config <path>          Override config file path
  -h, --help               Show this help

Examples:
  meet-sink config show
  meet-sink config show --json
`;

const CONFIG_SET_HELP = `Usage:
  meet-sink config set [options]

Options:
  --vault-dir <path>                 Obsidian vault directory (accepts ~/...)
  --meetings-subdir <dir>            Subfolder for human notes (default: Meetings)
  --artifacts-subdir <dir>           Subfolder for artifacts (default: Meetings/_artifacts)
  --port <n>                         HTTP port on 127.0.0.1 (default: 27182)
  --grace-seconds <n>                Hangup grace window in seconds (default: 60)
  --heartbeat-timeout-seconds <n>    Missed heartbeat timeout in seconds (default: 180)
  --on-session-end <cmd>             Shell command triggered when a call ends
  --run-hook-on-backfill <bool>      Run hook on historical backfill (true|false)
  --auth-token <tok>                 Optional bearer token for mutating/session endpoints
  --config <path>                    Override config file path
  --json                             Output saved configuration as JSON
  -h, --help                         Show this help

Examples:
  meet-sink config set --vault-dir "~/Documents/Obsidian"
  meet-sink config set --port 27182 --grace-seconds 45 --on-session-end "opencode run ..."
  meet-sink config set --run-hook-on-backfill true --auth-token "secret-token"
`;

const SERVICE_HELP = `Usage:
  meet-sink service <install|uninstall|status> [options]

Subcommands:
  install                  Generate and register launchd (macOS) or systemd --user (Linux) service
  uninstall                Stop, unregister, and remove the native service definition
  status                   Check installed service state and probe /v1/health

Examples:
  meet-sink service install --vault-dir "~/Documents/Obsidian" --dry-run
  meet-sink service install --vault-dir "~/Documents/Obsidian"
  meet-sink service status --json
  meet-sink service uninstall --dry-run
`;

const SERVICE_INSTALL_HELP = `Usage:
  meet-sink service install [options]

Options:
  --vault-dir <path>       Configure vault directory before installing (accepts ~/...)
  --port <n>               Configure port before installing
  --on-session-end <cmd>   Configure post-call hook command before installing
  --platform <darwin|linux>
                           Target platform service generator (default: current OS)
  --dry-run                Print generated plist/unit and commands without writing or running
  --config <path>          Override config file path
  --json                   Output install result as JSON
  -h, --help               Show this help

Examples:
  meet-sink service install --vault-dir "~/Documents/Obsidian" --dry-run
  meet-sink service install --vault-dir "~/Documents/Obsidian" --platform darwin --dry-run
  meet-sink service install --vault-dir "~/Documents/Obsidian" --platform linux --dry-run
`;

const SERVICE_UNINSTALL_HELP = `Usage:
  meet-sink service uninstall [--platform darwin|linux] [--dry-run] [--json]

Options:
  --platform <darwin|linux>
                           Target platform service manager (default: current OS)
  --dry-run                Print uninstall commands without executing or deleting files
  --json                   Output result as JSON
  -h, --help               Show this help

Examples:
  meet-sink service uninstall --dry-run
  meet-sink service uninstall --platform linux --dry-run
`;

const SERVICE_STATUS_HELP = `Usage:
  meet-sink service status [--json] [--platform darwin|linux] [--config <path>]

Options:
  --platform <darwin|linux>
                           Target platform service manager (default: current OS)
  --config <path>          Override config file path
  --json                   Output status as JSON
  -h, --help               Show this help

Examples:
  meet-sink service status
  meet-sink service status --json
`;

const SESSION_HELP = `Usage:
  meet-sink session <list> [options]

Subcommands:
  list                     List recorded sessions in the configured Obsidian vault

Examples:
  meet-sink session list
  meet-sink session list --json
`;

const SESSION_LIST_HELP = `Usage:
  meet-sink session list [--json] [--config <path>]

Options:
  --config <path>          Override config file path
  --json                   Output sessions as JSON
  -h, --help               Show this help

Examples:
  meet-sink session list
  meet-sink session list --json
`;

const HOOK_HELP = `Usage:
  meet-sink hook <run> <session-id> [options]

Subcommands:
  run <session-id>         Run or dry-run the Stage 3 post-call hook for a session

Examples:
  meet-sink hook run abc-defg-hij_1762984812000 --dry-run
  meet-sink hook run abc-defg-hij_1762984812000 --cmd "echo done"
`;

const HOOK_RUN_HELP = `Usage:
  meet-sink hook run <session-id> [--cmd <cmd>] [--dry-run] [--config <path>] [--json]

Options:
  --cmd <cmd>              Override configured onSessionEndCommand for this run
  --dry-run                Print resolved command and MEET_* env vars without executing
  --config <path>          Override config file path
  --json                   Output hook result as JSON
  -h, --help               Show this help

Examples:
  meet-sink hook run abc-defg-hij_1762984812000 --dry-run
  meet-sink hook run abc-defg-hij_1762984812000 --cmd "env | grep ^MEET_"
`;

const TRANSCRIPT_HELP = `Usage:
  meet-sink transcript <backfill-ids> [options]

Subcommands:
  backfill-ids             Re-render *-transcript.md from canonical *-transcript.json with ^u### IDs

Examples:
  meet-sink transcript backfill-ids --dry-run
  meet-sink transcript backfill-ids --json
`;

const TRANSCRIPT_BACKFILL_HELP = `Usage:
  meet-sink transcript backfill-ids [--vault-dir <path>] [--config <path>] [--dry-run] [--json]

Options:
  --vault-dir <path>       Obsidian vault directory override (accepts ~/...)
  --config <path>          Override config file path
  --dry-run                Report changes without writing *-transcript.md files
  --json                   Output backfill summary as JSON
  -h, --help               Show this help

Examples:
  meet-sink transcript backfill-ids --dry-run
  meet-sink transcript backfill-ids --json
`;

const PLUGIN_HELP = `Usage:
  meet-sink plugin <install> [options]

Subcommands:
  install                  Copy meeting-enrich Obsidian plugin into .obsidian/plugins/ and write Meetings.base

Examples:
  meet-sink plugin install --enable
  meet-sink plugin install --plugin-dir ./packages/meeting-obsidian/dist --dry-run
`;

const PLUGIN_INSTALL_HELP = `Usage:
  meet-sink plugin install [--plugin-dir <path>] [--enable] [--vault-dir <path>] [--config <path>] [--dry-run] [--json]

Options:
  --plugin-dir <path>      Source directory containing manifest.json and main.js
  --enable                 Add "meeting-enrich" to .obsidian/community-plugins.json
  --vault-dir <path>       Obsidian vault directory override (accepts ~/...)
  --config <path>          Override config file path
  --dry-run                Validate and print planned plugin install actions without writing
  --json                   Output install result as JSON
  -h, --help               Show this help

Examples:
  meet-sink plugin install --enable
  meet-sink plugin install --plugin-dir /tmp/dist --vault-dir "~/Documents/Obsidian" --json
`;

function renderMeetingsBaseYaml({ meetingsRelFolder, artifactsRelFolder }) {
  const lines = ['filters:', '  and:'];
  if (meetingsRelFolder && meetingsRelFolder !== '.') {
    lines.push(`    - file.inFolder(${JSON.stringify(meetingsRelFolder)})`);
  }
  if (
    artifactsRelFolder &&
    artifactsRelFolder !== '.' &&
    artifactsRelFolder !== meetingsRelFolder
  ) {
    lines.push(`    - ${JSON.stringify(`!file.inFolder(${JSON.stringify(artifactsRelFolder)})`)}`);
  }
  lines.push(
    '    - note.type == "meeting"',
    'views:',
    '  - type: table',
    '    name: "All Meetings"',
    '    order:',
    '      - file.name',
    '      - date',
    '      - meeting_code',
    '      - started_at',
    '    sort:',
    '      - property: date',
    '        direction: DESC',
    '',
  );
  return lines.join('\n');
}

function parseFlags(tokens, { valueFlags = [], booleanFlags = [] } = {}, helpHint = 'meet-sink --help') {
  const valueSet = new Set(valueFlags);
  const boolSet = new Set(booleanFlags);
  const flags = {};
  const positionals = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (token === '-h' || token === '--help') {
      flags.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const name = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      if (valueSet.has(name)) {
        if (eqIdx !== -1) {
          flags[name] = token.slice(eqIdx + 1);
        } else {
          if (i + 1 >= tokens.length) {
            throw new Error(`Missing value for --${name}\nRun "${helpHint}" for usage.`);
          }
          flags[name] = tokens[i + 1];
          i += 1;
        }
      } else if (boolSet.has(name)) {
        if (eqIdx !== -1) {
          const rawVal = token.slice(eqIdx + 1).toLowerCase();
          if (rawVal === 'true' || rawVal === '1') flags[name] = true;
          else if (rawVal === 'false' || rawVal === '0') flags[name] = false;
          else throw new Error(`Invalid boolean value for --${name}: "${rawVal}"`);
        } else {
          flags[name] = true;
        }
      } else {
        throw new Error(`Unknown option "--${name}".\nRun "${helpHint}" for usage.`);
      }
      continue;
    }
    if (token.startsWith('-') && token.length > 1) {
      throw new Error(`Unknown option "${token}".\nRun "${helpHint}" for usage.`);
    }
    positionals.push(token);
  }

  return { flags, positionals };
}

function parsePortFlag(rawPort, { allowZero = false } = {}) {
  const num = Number(rawPort);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(num) || num < min || num > 65535) {
    throw new Error(`Invalid port "${rawPort}". Expected an integer between ${min} and 65535.`);
  }
  return num;
}

function parseNonNegInt(rawVal, flagName, min = 0) {
  const num = Number(rawVal);
  if (!Number.isInteger(num) || num < min) {
    throw new Error(`Invalid value for --${flagName}: "${rawVal}". Expected integer >= ${min}.`);
  }
  return num;
}

function parseBoolArg(rawVal, flagName) {
  const lower = String(rawVal).trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw new Error(`Invalid boolean for --${flagName}: "${rawVal}". Expected true or false.`);
}

function missingVaultError() {
  return [
    'Error: vaultDir is not configured.',
    'Set it once or pass --vault-dir:',
    '  meet-sink config set --vault-dir "~/Documents/Obsidian"',
    '  meet-sink serve --vault-dir "~/Documents/Obsidian"',
  ].join('\n');
}

export async function runCli(
  argv = process.argv.slice(2),
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    homeDir = os.homedir(),
    platform = process.platform,
    waitForShutdown = null,
    fetchFn = typeof fetch === 'function' ? fetch : null,
    execFile = undefined,
    openExternal = undefined,
    spawnHook = undefined,
  } = {},
) {
  const writeOut = (text) => stdout.write(text.endsWith('\n') ? text : `${text}\n`);
  const writeErr = (text) => stderr.write(text.endsWith('\n') ? text : `${text}\n`);

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    writeOut(ROOT_HELP);
    return 0;
  }

  const command = argv[0];
  const rest = argv.slice(1);

  try {
    // --- serve ---
    if (command === 'serve') {
      const { flags, positionals } = parseFlags(
        rest,
        { valueFlags: ['port', 'vault-dir', 'config'] },
        'meet-sink serve --help',
      );
      if (flags.help) {
        writeOut(SERVE_HELP);
        return 0;
      }
      if (positionals.length > 0) {
        writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink serve --help" for usage.`);
        return 1;
      }

      const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
      const servePort =
        flags.port !== undefined ? parsePortFlag(flags.port, { allowZero: true }) : loaded.config.port;
      const effectiveConfig = normalizeConfig(
        {
          ...loaded.config,
          ...(flags['vault-dir'] !== undefined ? { vaultDir: flags['vault-dir'] } : undefined),
        },
        { homeDir },
      );

      if (!effectiveConfig.vaultDir) {
        writeErr(missingVaultError());
        return 1;
      }

      const engine = new SinkEngine({
        config: effectiveConfig,
        homeDir,
        openExternal,
        spawnHook,
      });
      const sinkServer = createSinkServer({
        engine,
        port: servePort,
      });

      const info = await sinkServer.start();
      writeOut(
        `meet-sink v${SINK_VERSION} listening on ${info.url} (vault: ${engine.getVaultDirDisplay()})`,
      );

      if (typeof waitForShutdown === 'function') {
        await waitForShutdown({ server: sinkServer, engine, info });
        await sinkServer.close();
        return 0;
      }

      await new Promise((resolve) => {
        const shutdown = async () => {
          process.off('SIGINT', shutdown);
          process.off('SIGTERM', shutdown);
          try {
            await sinkServer.close();
          } finally {
            resolve();
          }
        };
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
      });
      return 0;
    }

    // --- config ---
    if (command === 'config') {
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        writeOut(CONFIG_HELP);
        return 0;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);

      if (sub === 'show') {
        const { flags, positionals } = parseFlags(
          subRest,
          { valueFlags: ['config'], booleanFlags: ['json'] },
          'meet-sink config show --help',
        );
        if (flags.help) {
          writeOut(CONFIG_SHOW_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink config show --help" for usage.`);
          return 1;
        }
        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        const output = {
          configPath: loaded.configPathDisplay,
          exists: loaded.exists,
          ...loaded.config,
        };
        if (flags.json) {
          writeOut(JSON.stringify(output, null, 2));
        } else {
          writeOut(`Config file: ${output.configPath}${output.exists ? '' : ' (not created yet, showing defaults)'}`);
          writeOut(`port: ${output.port}`);
          writeOut(`vaultDir: ${output.vaultDir || '(unset)'}`);
          writeOut(`meetingsSubdir: ${output.meetingsSubdir}`);
          writeOut(`artifactsSubdir: ${output.artifactsSubdir}`);
          writeOut(`graceSeconds: ${output.graceSeconds}`);
          writeOut(`heartbeatTimeoutSeconds: ${output.heartbeatTimeoutSeconds}`);
          writeOut(`onSessionEndCommand: ${output.onSessionEndCommand || '(unset)'}`);
          writeOut(`runHookOnBackfill: ${output.runHookOnBackfill}`);
          writeOut(`authToken: ${output.authToken ? '(configured)' : '(unset)'}`);
        }
        return 0;
      }

      if (sub === 'set') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: [
              'vault-dir',
              'meetings-subdir',
              'artifacts-subdir',
              'port',
              'grace-seconds',
              'heartbeat-timeout-seconds',
              'on-session-end',
              'run-hook-on-backfill',
              'auth-token',
              'config',
            ],
            booleanFlags: ['json'],
          },
          'meet-sink config set --help',
        );
        if (flags.help) {
          writeOut(CONFIG_SET_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink config set --help" for usage.`);
          return 1;
        }

        const updates = {};
        if (flags['vault-dir'] !== undefined) updates.vaultDir = flags['vault-dir'];
        if (flags['meetings-subdir'] !== undefined) updates.meetingsSubdir = flags['meetings-subdir'];
        if (flags['artifacts-subdir'] !== undefined) updates.artifactsSubdir = flags['artifacts-subdir'];
        if (flags.port !== undefined) updates.port = parsePortFlag(flags.port);
        if (flags['grace-seconds'] !== undefined) {
          updates.graceSeconds = parseNonNegInt(flags['grace-seconds'], 'grace-seconds', 0);
        }
        if (flags['heartbeat-timeout-seconds'] !== undefined) {
          updates.heartbeatTimeoutSeconds = parseNonNegInt(
            flags['heartbeat-timeout-seconds'],
            'heartbeat-timeout-seconds',
            1,
          );
        }
        if (flags['on-session-end'] !== undefined) {
          updates.onSessionEndCommand = flags['on-session-end'];
        }
        if (flags['run-hook-on-backfill'] !== undefined) {
          updates.runHookOnBackfill = parseBoolArg(flags['run-hook-on-backfill'], 'run-hook-on-backfill');
        }
        if (flags['auth-token'] !== undefined) {
          updates.authToken = flags['auth-token'];
        }

        if (Object.keys(updates).length === 0) {
          writeErr(
            'Error: No configuration options specified.\nExample:\n  meet-sink config set --vault-dir "~/Documents/Obsidian"',
          );
          return 1;
        }

        const saved = await saveConfig(updates, { configPath: flags.config, env, homeDir });
        const output = {
          ok: true,
          configPath: saved.configPathDisplay,
          ...saved.config,
        };
        if (flags.json) {
          writeOut(JSON.stringify(output, null, 2));
        } else {
          writeOut(`Saved configuration to ${saved.configPathDisplay}`);
          writeOut(`vaultDir: ${saved.config.vaultDir || '(unset)'}`);
          writeOut(`port: ${saved.config.port}`);
        }
        return 0;
      }

      writeErr(`Unknown config subcommand "${sub}".\nRun "meet-sink config --help" for usage.`);
      return 1;
    }

    // --- service ---
    if (command === 'service') {
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        writeOut(SERVICE_HELP);
        return 0;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);

      if (sub === 'install') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: ['vault-dir', 'port', 'on-session-end', 'platform', 'config'],
            booleanFlags: ['dry-run', 'json'],
          },
          'meet-sink service install --help',
        );
        if (flags.help) {
          writeOut(SERVICE_INSTALL_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink service install --help" for usage.`);
          return 1;
        }

        const dryRun = Boolean(flags['dry-run']);
        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        const overrides = {};
        if (flags['vault-dir'] !== undefined) overrides.vaultDir = flags['vault-dir'];
        if (flags.port !== undefined) overrides.port = parsePortFlag(flags.port);
        if (flags['on-session-end'] !== undefined) {
          overrides.onSessionEndCommand = flags['on-session-end'];
        }

        const effective = normalizeConfig({ ...loaded.config, ...overrides }, { homeDir });
        if (!effective.vaultDir) {
          writeErr(missingVaultError());
          return 1;
        }

        if (!dryRun && (Object.keys(overrides).length > 0 || !loaded.exists)) {
          await saveConfig(overrides, { configPath: flags.config, env, homeDir });
        }

        const hasExplicitConfig =
          Boolean(flags.config) || Boolean(env && env.MEET_SINK_CONFIG && env.MEET_SINK_CONFIG.trim());
        const resolvedCfgPath = hasExplicitConfig
          ? resolveConfigPath({ configPath: flags.config, env, homeDir })
          : '';

        const result = await installService({
          platform: flags.platform || platform,
          homeDir,
          configPath: resolvedCfgPath,
          envPath: env?.PATH,
          dryRun,
          execFile,
        });

        const payload = {
          ...result,
          vaultDir: effective.vaultDir,
          port: effective.port,
        };

        if (flags.json) {
          writeOut(JSON.stringify(payload, null, 2));
        } else {
          writeOut(
            `${dryRun ? '[dry-run] Would install' : 'Installed'} ${result.platform} service at ${result.servicePathDisplay}`,
          );
          writeOut(`Vault: ${effective.vaultDir} | Port: ${effective.port}`);
          writeOut('Commands:');
          for (const cmdLine of result.commands) {
            writeOut(`  ${cmdLine}`);
          }
          if (dryRun) {
            writeOut('--- Service Definition ---');
            writeOut(result.content);
          }
        }
        return 0;
      }

      if (sub === 'uninstall') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: ['platform'],
            booleanFlags: ['dry-run', 'json'],
          },
          'meet-sink service uninstall --help',
        );
        if (flags.help) {
          writeOut(SERVICE_UNINSTALL_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink service uninstall --help" for usage.`);
          return 1;
        }

        const result = await uninstallService({
          platform: flags.platform || platform,
          homeDir,
          dryRun: Boolean(flags['dry-run']),
          execFile,
        });

        if (flags.json) {
          writeOut(JSON.stringify(result, null, 2));
        } else {
          writeOut(
            `${result.dryRun ? '[dry-run] Would uninstall' : 'Uninstalled'} ${result.platform} service at ${result.servicePathDisplay}`,
          );
          for (const cmdLine of result.commands) {
            writeOut(`  ${cmdLine}`);
          }
        }
        return 0;
      }

      if (sub === 'status') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: ['platform', 'config'],
            booleanFlags: ['json'],
          },
          'meet-sink service status --help',
        );
        if (flags.help) {
          writeOut(SERVICE_STATUS_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink service status --help" for usage.`);
          return 1;
        }

        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        const status = await getServiceStatus({
          platform: flags.platform || platform,
          homeDir,
          port: loaded.config.port,
          execFile,
          fetchFn,
        });

        const payload = {
          ...status,
          configPath: loaded.configPathDisplay,
          vaultDir: loaded.config.vaultDir || '',
        };

        if (flags.json) {
          writeOut(JSON.stringify(payload, null, 2));
        } else {
          writeOut(`Platform: ${payload.platform}`);
          writeOut(`Service file: ${payload.servicePathDisplay} (${payload.installed ? 'installed' : 'not installed'})`);
          writeOut(`Service state: ${payload.serviceManagerState}`);
          writeOut(
            `Daemon (127.0.0.1:${payload.port}): ${payload.daemonReachable ? 'reachable' : 'not reachable'}`,
          );
          if (payload.health) {
            writeOut(
              `Health: v${payload.health.version} | vault=${contractHomePath(payload.health.vaultDir, homeDir)} | active=${payload.health.activeSessions}/${payload.health.totalSessions}`,
            );
          }
        }
        return 0;
      }

      writeErr(`Unknown service subcommand "${sub}".\nRun "meet-sink service --help" for usage.`);
      return 1;
    }

    // --- session ---
    if (command === 'session') {
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        writeOut(SESSION_HELP);
        return 0;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);

      if (sub === 'list') {
        const { flags, positionals } = parseFlags(
          subRest,
          { valueFlags: ['config'], booleanFlags: ['json'] },
          'meet-sink session list --help',
        );
        if (flags.help) {
          writeOut(SESSION_LIST_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(`Unexpected argument "${positionals[0]}".\nRun "meet-sink session list --help" for usage.`);
          return 1;
        }

        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        if (!loaded.config.vaultDir) {
          writeErr(missingVaultError());
          return 1;
        }

        const engine = new SinkEngine({ config: loaded.config, homeDir });
        const sessions = await engine.listSessions();

        if (flags.json) {
          writeOut(
            JSON.stringify(
              {
                ok: true,
                vaultDir: engine.getVaultDirDisplay(),
                sessions,
              },
              null,
              2,
            ),
          );
        } else if (sessions.length === 0) {
          writeOut(`No recorded sessions in ${engine.getVaultDirDisplay()}.`);
        } else {
          writeOut(`Sessions in ${engine.getVaultDirDisplay()} (${sessions.length}):`);
          for (const s of sessions) {
            writeOut(
              `  ${s.sessionId}  [${s.status}]  ${s.title}  (${s.utteranceCount} lines)  -> ${s.noteRelPath}`,
            );
          }
        }
        return 0;
      }

      writeErr(`Unknown session subcommand "${sub}".\nRun "meet-sink session --help" for usage.`);
      return 1;
    }

    // --- hook ---
    if (command === 'hook') {
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        writeOut(HOOK_HELP);
        return 0;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);

      if (sub === 'run') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: ['cmd', 'config'],
            booleanFlags: ['dry-run', 'json'],
          },
          'meet-sink hook run --help',
        );
        if (flags.help) {
          writeOut(HOOK_RUN_HELP);
          return 0;
        }
        if (positionals.length === 0) {
          writeErr(
            'Error: Missing <session-id>.\nUsage: meet-sink hook run <session-id> [--cmd <cmd>] [--dry-run]\nRun "meet-sink session list" to see available session IDs.',
          );
          return 1;
        }
        if (positionals.length > 1) {
          writeErr(`Unexpected argument "${positionals[1]}".\nRun "meet-sink hook run --help" for usage.`);
          return 1;
        }

        const sessionId = positionals[0];
        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        if (!loaded.config.vaultDir) {
          writeErr(missingVaultError());
          return 1;
        }

        const engine = new SinkEngine({
          config: loaded.config,
          homeDir,
          spawnHook,
        });

        const dryRun = Boolean(flags['dry-run']);
        const result = await engine.runSessionHook(sessionId, {
          cmd: flags.cmd,
          dryRun,
          wait: true,
        });

        if (!dryRun && result.reason === 'no_command_configured') {
          writeErr(
            [
              'Error: No hook command configured.',
              'Pass --cmd or configure onSessionEndCommand:',
              `  meet-sink hook run ${sessionId} --cmd "echo done"`,
              '  meet-sink config set --on-session-end "opencode run ..."',
            ].join('\n'),
          );
          return 1;
        }

        if (flags.json) {
          writeOut(JSON.stringify(result, null, 2));
        } else if (dryRun) {
          writeOut(`[dry-run] session: ${sessionId}`);
          writeOut(`command: ${result.command || '(none configured)'}`);
          writeOut('env:');
          for (const [k, v] of Object.entries(result.env || {})) {
            writeOut(`  ${k}=${v}`);
          }
        } else {
          if (result.stdout) stdout.write(result.stdout);
          if (result.stderr) stderr.write(result.stderr);
          writeOut(`Hook finished for ${sessionId} (exitCode=${result.exitCode ?? 0})`);
        }

        return typeof result.exitCode === 'number' ? result.exitCode : 0;
      }

      writeErr(`Unknown hook subcommand "${sub}".\nRun "meet-sink hook --help" for usage.`);
      return 1;
    }

    // --- transcript ---
    if (command === 'transcript') {
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        writeOut(TRANSCRIPT_HELP);
        return 0;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);

      if (sub === 'backfill-ids') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: ['vault-dir', 'config'],
            booleanFlags: ['dry-run', 'json'],
          },
          'meet-sink transcript backfill-ids --help',
        );
        if (flags.help) {
          writeOut(TRANSCRIPT_BACKFILL_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(
            `Unexpected argument "${positionals[0]}".\nRun "meet-sink transcript backfill-ids --help" for usage.`,
          );
          return 1;
        }

        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        const effectiveConfig = normalizeConfig(
          {
            ...loaded.config,
            ...(flags['vault-dir'] !== undefined ? { vaultDir: flags['vault-dir'] } : undefined),
          },
          { homeDir },
        );
        if (!effectiveConfig.vaultDir) {
          writeErr(missingVaultError());
          return 1;
        }

        const dryRun = Boolean(flags['dry-run']);
        const engine = new SinkEngine({ config: effectiveConfig, homeDir });
        const result = await engine.backfillTranscriptBlockIds({ dryRun });

        if (flags.json) {
          writeOut(JSON.stringify(result, null, 2));
        } else {
          writeOut(
            `${dryRun ? '[dry-run] ' : ''}Backfilled transcript block IDs in ${engine.getVaultDirDisplay()}: ${result.updated} updated, ${result.unchanged} unchanged, ${result.skipped} skipped (total: ${result.total})`,
          );
        }
        return 0;
      }

      writeErr(`Unknown transcript subcommand "${sub}".\nRun "meet-sink transcript --help" for usage.`);
      return 1;
    }

    // --- plugin ---
    if (command === 'plugin') {
      if (rest.length === 0 || rest[0] === '--help' || rest[0] === '-h') {
        writeOut(PLUGIN_HELP);
        return 0;
      }
      const sub = rest[0];
      const subRest = rest.slice(1);

      if (sub === 'install') {
        const { flags, positionals } = parseFlags(
          subRest,
          {
            valueFlags: ['plugin-dir', 'vault-dir', 'config'],
            booleanFlags: ['enable', 'dry-run', 'json'],
          },
          'meet-sink plugin install --help',
        );
        if (flags.help) {
          writeOut(PLUGIN_INSTALL_HELP);
          return 0;
        }
        if (positionals.length > 0) {
          writeErr(
            `Unexpected argument "${positionals[0]}".\nRun "meet-sink plugin install --help" for usage.`,
          );
          return 1;
        }

        const loaded = await loadConfig({ configPath: flags.config, env, homeDir });
        const effectiveConfig = normalizeConfig(
          {
            ...loaded.config,
            ...(flags['vault-dir'] !== undefined ? { vaultDir: flags['vault-dir'] } : undefined),
          },
          { homeDir },
        );
        if (!effectiveConfig.vaultDir) {
          writeErr(missingVaultError());
          return 1;
        }

        const paths = resolveVaultPaths(effectiveConfig.vaultDir, {
          meetingsSubdir: effectiveConfig.meetingsSubdir,
          artifactsSubdir: effectiveConfig.artifactsSubdir,
          homeDir,
        });

        const pluginDirAbs = flags['plugin-dir']
          ? expandHomePath(flags['plugin-dir'], homeDir)
          : DEFAULT_PLUGIN_DIR;

        const manifestSrc = path.join(pluginDirAbs, 'manifest.json');
        const mainJsSrc = path.join(pluginDirAbs, 'main.js');
        const stylesCssSrc = path.join(pluginDirAbs, 'styles.css');

        let manifestRaw;
        try {
          const st = await fsp.stat(manifestSrc);
          if (!st.isFile()) {
            throw new Error('manifest.json is not a regular file');
          }
          manifestRaw = await fsp.readFile(manifestSrc, 'utf8');
        } catch (err) {
          writeErr(
            `Error: Missing plugin manifest.json in ${pluginDirAbs}: ${err?.message || err}`,
          );
          return 1;
        }

        let manifestJson;
        try {
          manifestJson = JSON.parse(manifestRaw);
        } catch (err) {
          writeErr(`Error: Invalid JSON in ${manifestSrc}: ${err?.message || err}`);
          return 1;
        }
        if (!manifestJson || typeof manifestJson !== 'object' || Array.isArray(manifestJson)) {
          writeErr(`Error: manifest.json in ${pluginDirAbs} must be a JSON object.`);
          return 1;
        }
        if (manifestJson.id !== 'meeting-enrich') {
          writeErr(
            `Error: manifest.json in ${pluginDirAbs} has id "${manifestJson.id ?? ''}", expected "meeting-enrich".`,
          );
          return 1;
        }

        try {
          const st = await fsp.stat(mainJsSrc);
          if (!st.isFile()) {
            throw new Error('main.js is not a regular file');
          }
        } catch (err) {
          writeErr(`Error: Missing plugin main.js in ${pluginDirAbs}: ${err?.message || err}`);
          return 1;
        }

        const filesToCopy = ['manifest.json', 'main.js'];
        try {
          const st = await fsp.stat(stylesCssSrc);
          if (st.isFile()) {
            filesToCopy.push('styles.css');
          }
        } catch {
          // styles.css is optional
        }

        const dryRun = Boolean(flags['dry-run']);
        const enablePlugin = Boolean(flags.enable);
        const pluginId = 'meeting-enrich';
        const targetPluginDir = path.join(
          paths.obsidianRootAbs,
          '.obsidian',
          'plugins',
          pluginId,
        );
        const communityPluginsPath = path.join(
          paths.obsidianRootAbs,
          '.obsidian',
          'community-plugins.json',
        );

        let enabledList = null;
        if (enablePlugin) {
          let existingList = [];
          try {
            const rawPlugins = await fsp.readFile(communityPluginsPath, 'utf8');
            if (rawPlugins.trim()) {
              const parsed = JSON.parse(rawPlugins);
              if (!Array.isArray(parsed)) {
                throw new Error('community-plugins.json must be a JSON array');
              }
              existingList = parsed;
            }
          } catch (err) {
            if (!err || err.code !== 'ENOENT') {
              throw err;
            }
          }
          enabledList = existingList.includes(pluginId)
            ? existingList
            : [...existingList, pluginId];
        }

        const meetingsRelFolder = toPosixRelPath(paths.obsidianRootAbs, paths.meetingsDirAbs);
        const artifactsRelFolder = toPosixRelPath(paths.obsidianRootAbs, paths.artifactsDirAbs);
        const baseFilePath = path.join(paths.meetingsDirAbs, 'Meetings.base');
        const baseFileContent = renderMeetingsBaseYaml({
          meetingsRelFolder,
          artifactsRelFolder,
        });

        let baseFileStatus = 'unchanged';
        if (dryRun) {
          baseFileStatus = fs.existsSync(baseFilePath) ? 'already_exists' : 'would_create';
        } else {
          await fsp.mkdir(targetPluginDir, { recursive: true });
          for (const filename of filesToCopy) {
            const content = await fsp.readFile(path.join(pluginDirAbs, filename));
            await writeFileAtomic(path.join(targetPluginDir, filename), content);
          }

          if (enablePlugin && enabledList) {
            await writeFileAtomic(
              communityPluginsPath,
              `${JSON.stringify(enabledList, null, 2)}\n`,
            );
          }

          await fsp.mkdir(paths.meetingsDirAbs, { recursive: true });
          try {
            await fsp.writeFile(baseFilePath, baseFileContent, {
              flag: 'wx',
              encoding: 'utf8',
            });
            baseFileStatus = 'created';
          } catch (err) {
            if (err && err.code === 'EEXIST') {
              baseFileStatus = 'already_exists';
            } else {
              throw err;
            }
          }
        }

        const payload = {
          ok: true,
          dryRun,
          pluginId,
          pluginDir: pluginDirAbs,
          targetDir: targetPluginDir,
          targetDirDisplay: contractHomePath(targetPluginDir, homeDir),
          copiedFiles: filesToCopy,
          enabled: enablePlugin,
          communityPluginsPath: enablePlugin ? communityPluginsPath : null,
          baseFilePath,
          baseFilePathDisplay: contractHomePath(baseFilePath, homeDir),
          baseFileStatus,
          meetingsRelFolder,
        };

        if (flags.json) {
          writeOut(JSON.stringify(payload, null, 2));
        } else {
          writeOut(
            `${dryRun ? '[dry-run] Would install' : 'Installed'} plugin "${pluginId}" to ${payload.targetDirDisplay} (${filesToCopy.join(', ')})`,
          );
          if (enablePlugin) {
            writeOut(
              `${dryRun ? '[dry-run] Would enable' : 'Enabled'} "${pluginId}" in ${contractHomePath(communityPluginsPath, homeDir)}`,
            );
          }
          writeOut(
            `Meetings.base (${payload.baseFilePathDisplay}): ${baseFileStatus}`,
          );
        }
        return 0;
      }

      writeErr(`Unknown plugin subcommand "${sub}".\nRun "meet-sink plugin --help" for usage.`);
      return 1;
    }

    writeErr(`Unknown command "${command}".\nRun "meet-sink --help" for available commands.`);
    return 1;
  } catch (err) {
    if (err instanceof SinkNotFoundError || err instanceof SinkValidationError) {
      writeErr(`Error: ${err.message}`);
      return 1;
    }
    writeErr(`Error: ${err?.message || err}`);
    return 1;
  }
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const exitCode = await runCli(process.argv.slice(2));
  process.exitCode = exitCode;
}
