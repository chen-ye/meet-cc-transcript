#!/usr/bin/env node

import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';

import { expandHomePath } from '../sink/config.mjs';
import { SinkEngine } from '../sink/core.mjs';
import { createSinkServer } from '../sink/server.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const USERSCRIPT_PATH = path.join(REPO_ROOT, 'meet-transcript.user.js');
const DEFAULT_SCRIPT_NAME = 'Google Meet Auto-Captions & Transcript Recorder';

function printHelp() {
  console.log(`Usage:
  node scripts/verify-live-meet.mjs [options]

End-to-end verification against a real https://meet.google.com session using Chrome CDP,
synthetic WebAudio/canvas media (never turns on physical camera/mic), and an ephemeral meet-sink server.

Options:
  --port <n>                  Ephemeral meet-sink HTTP port (default: 27182)
  --context-id <id>           Chrome CDP browserContextId (auto-discovered by default)
  --devtools-port-file <path> Path to Chrome DevToolsActivePort file
  --wav <path>                Pre-recorded 16kHz WAV speech file (default: generated via macOS say)
  --inject                    Inject local meet-transcript.user.js via CDP (skip ScriptCat check)
  --skip-sctl-check           Do not verify ScriptCat source parity via sctl before running
  --keep-screenshots <dir>    Save live waiting/in-call/post-call screenshots to <dir>
  -h, --help                  Show this help text

Examples:
  npm run test:live
  node scripts/verify-live-meet.mjs --keep-screenshots ./tmp-shots
  node scripts/verify-live-meet.mjs --skip-sctl-check --inject --port 27182
`);
}

function parseArgs(argv) {
  const opts = {
    port: 27182,
    contextId: '',
    devtoolsPortFile: '',
    wavPath: '',
    inject: false,
    skipSctlCheck: false,
    keepScreenshotsDir: '',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--port') {
      const val = Number(argv[++i]);
      if (!Number.isInteger(val) || val < 1 || val > 65535) {
        throw new Error(`Invalid --port value: ${argv[i]}`);
      }
      opts.port = val;
    } else if (arg === '--context-id') {
      opts.contextId = argv[++i] || '';
    } else if (arg === '--devtools-port-file') {
      opts.devtoolsPortFile = argv[++i] || '';
    } else if (arg === '--wav') {
      opts.wavPath = argv[++i] || '';
    } else if (arg === '--inject') {
      opts.inject = true;
    } else if (arg === '--skip-sctl-check') {
      opts.skipSctlCheck = true;
    } else if (arg === '--keep-screenshots') {
      opts.keepScreenshotsDir = argv[++i] || '';
    } else {
      throw new Error(`Unknown option: ${arg}. Run with --help for usage.`);
    }
  }

  return opts;
}

function resolveDefaultDevToolsPortFile() {
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome', 'DevToolsActivePort');
  }
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(localAppData, 'Google', 'Chrome', 'User Data', 'DevToolsActivePort');
  }
  const chromeLinux = path.join(os.homedir(), '.config', 'google-chrome', 'DevToolsActivePort');
  if (fs.existsSync(chromeLinux)) return chromeLinux;
  return path.join(os.homedir(), '.config', 'chromium', 'DevToolsActivePort');
}

async function isPortFree(port) {
  return await new Promise((resolve) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => {
      srv.close(() => resolve(true));
    });
  });
}

async function generateSpeechWav(workDir) {
  const aiffPath = path.join(workDir, 'speech.aiff');
  const wavPath = path.join(workDir, 'speech.wav');
  const phrase = 'Hello everyone, let us review the deployment checklist for Friday morning.';
  try {
    await execFileAsync('say', ['-o', aiffPath, phrase]);
    await execFileAsync('afconvert', ['-f', 'WAVE', '-d', 'LEI16@16000', aiffPath, wavPath]);
    return wavPath;
  } catch (err) {
    throw new Error(
      `Could not synthesize test speech WAV via macOS say/afconvert (${err.message}). Pass --wav <path-to-16khz-wav>.`,
      { cause: err },
    );
  }
}

function checkScriptCatParity() {
  let listJson;
  try {
    listJson = execFileSync('sctl', ['get', '-o', 'json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch {
    return { checked: false, reason: 'sctl not available or not connected' };
  }

  let parsed;
  try {
    parsed = JSON.parse(listJson);
  } catch {
    return { checked: false, reason: 'unexpected sctl get -o json output' };
  }

  const scripts = Array.isArray(parsed)
    ? parsed
    : (Array.isArray(parsed?.scripts) ? parsed.scripts : []);
  const entry = scripts.find((s) => s.name === DEFAULT_SCRIPT_NAME) || null;
  if (!entry || !entry.uuid) {
    throw new Error(`Script "${DEFAULT_SCRIPT_NAME}" is not installed in ScriptCat.`);
  }
  if (!entry.enabled) {
    throw new Error(`ScriptCat script "${DEFAULT_SCRIPT_NAME}" (${entry.uuid}) is disabled.`);
  }

  const deployedSource = execFileSync('sctl', ['get', entry.uuid, '-o', 'source'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const localSource = fs.readFileSync(USERSCRIPT_PATH, 'utf8');
  if (deployedSource !== localSource) {
    throw new Error(
      `ScriptCat script (${entry.uuid}) differs from local meet-transcript.user.js (deployed ${deployedSource.length} bytes vs local ${localSource.length} bytes). Update ScriptCat via sctl edit or pass --inject.`,
    );
  }

  return { checked: true, uuid: entry.uuid, version: entry.version };
}

async function connectCDP(portFilePath) {
  if (!fs.existsSync(portFilePath)) {
    throw new Error(
      `Chrome DevToolsActivePort not found at ${portFilePath}. Enable remote debugging in Chrome (chrome://inspect) or launch Chrome with --remote-debugging-port=9222.`,
    );
  }

  const lines = fs.readFileSync(portFilePath, 'utf8').trim().split('\n');
  if (lines.length < 2) {
    throw new Error(`Malformed DevToolsActivePort file at ${portFilePath}`);
  }
  const wsUrl = `ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`;

  let ws;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    ws = new WebSocket(wsUrl);
    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try {
            ws.close();
          } catch {}
          reject(new Error(`CDP WebSocket handshake timeout (attempt ${attempt}/3)`));
        }, 8000);
        ws.onopen = () => {
          clearTimeout(timer);
          resolve();
        };
        ws.onerror = (err) => {
          clearTimeout(timer);
          reject(new Error(err?.error?.message || err?.message || 'CDP WebSocket error'));
        };
      });
      break;
    } catch (err) {
      if (attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  let nextId = 1;
  const pending = new Map();
  ws.onmessage = (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`${msg.error.message} (${msg.error.code})`));
      else resolve(msg.result);
    }
  };

  function send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP command timeout: ${method}`));
      }, 20000);
      pending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      const msg = { id, method, params };
      if (sessionId) msg.sessionId = sessionId;
      ws.send(JSON.stringify(msg));
    });
  }

  return { ws, send };
}

async function waitFor(fn, { timeoutMs = 20000, intervalMs = 250, label = 'condition' } = {}) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? `: ${lastErr.message}` : ''}`);
}

function buildMediaMockScript(wavBase64) {
  return `(() => {
    if (window.__realMeetMediaShimInstalled) return;
    window.__realMeetMediaShimInstalled = true;

    const wavB64 = ${JSON.stringify(wavBase64)};
    let audioCtx = null;
    let audioDest = null;
    let decodedBuf = null;

    function base64ToArrayBuffer(b64) {
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
      return bytes.buffer;
    }

    async function ensureAudioGraph() {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        audioCtx = new AC();
        audioDest = audioCtx.createMediaStreamDestination();
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        gain.gain.value = 0.0001;
        osc.connect(gain);
        gain.connect(audioDest);
        osc.start();
      }
      if (audioCtx.state === 'suspended') {
        try { await audioCtx.resume(); } catch {}
      }
      if (!decodedBuf) {
        try {
          decodedBuf = await audioCtx.decodeAudioData(base64ToArrayBuffer(wavB64));
        } catch {}
      }
      return { audioCtx, audioDest, decodedBuf };
    }

    window.__playTestSpeech = async function() {
      const { audioCtx: ctx, audioDest: dest, decodedBuf: buf } = await ensureAudioGraph();
      if (!buf) return { played: false, reason: 'decode-failed' };
      const src = ctx.createBufferSource();
      src.buffer = buf;
      src.connect(dest);
      src.start();
      return { played: true, duration: buf.duration, state: ctx.state };
    };

    function createSyntheticVideoTrack() {
      const canvas = document.createElement('canvas');
      canvas.width = 320;
      canvas.height = 240;
      const ctx = canvas.getContext('2d');
      let tick = 0;
      const draw = () => {
        if (!ctx) return;
        ctx.fillStyle = '#181a1f';
        ctx.fillRect(0, 0, 320, 240);
        ctx.fillStyle = '#8ab4f8';
        ctx.font = '16px sans-serif';
        ctx.fillText('Live Meet E2E #' + (tick++), 40, 120);
      };
      draw();
      const iv = setInterval(draw, 1000);
      const stream = canvas.captureStream(5);
      const track = stream.getVideoTracks()[0];
      const origStop = track.stop.bind(track);
      track.stop = () => { clearInterval(iv); origStop(); };
      return track;
    }

    if (navigator.mediaDevices) {
      navigator.mediaDevices.getUserMedia = async (constraints = {}) => {
        const tracks = [];
        if (constraints.audio) {
          const { audioDest: dest } = await ensureAudioGraph();
          tracks.push(dest.stream.getAudioTracks()[0].clone());
        }
        if (constraints.video) {
          tracks.push(createSyntheticVideoTrack());
        }
        return new MediaStream(tracks);
      };
    }
  })();`;
}

async function evalJS(send, sessionId, expression) {
  const res = await send(
    'Runtime.evaluate',
    {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    },
    sessionId,
  );
  if (res.exceptionDetails) {
    const desc = res.exceptionDetails.exception?.description || res.exceptionDetails.text || JSON.stringify(res.exceptionDetails);
    throw new Error(`Page eval error: ${desc}`);
  }
  return res.result?.value;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printHelp();
    return;
  }

  if (!(await isPortFree(opts.port))) {
    throw new Error(
      `Port 127.0.0.1:${opts.port} is already in use (stop an active meet-sink daemon or pass --port <n>).`,
    );
  }

  if (!opts.inject && !opts.skipSctlCheck) {
    const parity = checkScriptCatParity();
    if (parity.checked) {
      console.log(`[live-verify] ScriptCat parity OK (${parity.uuid} v${parity.version})`);
    } else {
      console.log(`[live-verify] Skipping ScriptCat parity (${parity.reason})`);
    }
  }

  const workDir = fs.realpathSync(await fsp.mkdtemp(path.join(os.tmpdir(), 'meet-live-verify-')));
  const vaultDir = path.join(workDir, 'Vault');
  await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });

  const wavPath = opts.wavPath ? expandHomePath(opts.wavPath) : await generateSpeechWav(workDir);
  if (!fs.existsSync(wavPath)) {
    throw new Error(`Speech WAV file not found: ${wavPath}`);
  }
  const wavB64 = fs.readFileSync(wavPath).toString('base64');
  const mediaShim = buildMediaMockScript(wavB64);

  const stage3Script = path.join(workDir, 'stage3.mjs');
  await fsp.writeFile(
    stage3Script,
    [
      "import fs from 'node:fs';",
      'const note = fs.readFileSync(process.env.MEET_NOTE_PATH, "utf8");',
      'const transcript = JSON.parse(fs.readFileSync(process.env.MEET_TRANSCRIPT_JSON_PATH, "utf8"));',
      'fs.writeFileSync(process.env.MEET_SUMMARY_PATH, `Stage3: ${transcript.utterances.length} utterances; noteIntact=${note.includes("Live Meet verification note")}\\n`, "utf8");',
    ].join('\n'),
    'utf8',
  );

  const openedUris = [];
  const engine = new SinkEngine({
    config: {
      vaultDir,
      meetingsSubdir: 'Meetings',
      artifactsSubdir: 'Meetings/_artifacts',
      graceSeconds: 3,
      heartbeatTimeoutSeconds: 60,
      onSessionEndCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(stage3Script)}`,
      runHookOnBackfill: false,
    },
    homeDir: workDir,
    openExternal: async (uri) => {
      openedUris.push(uri);
    },
  });

  const sinkServer = createSinkServer({ engine, port: opts.port, tickIntervalMs: 500 });
  await sinkServer.start();

  const portFile = opts.devtoolsPortFile ? expandHomePath(opts.devtoolsPortFile) : resolveDefaultDevToolsPortFile();
  const { ws, send } = await connectCDP(portFile);

  const createdTargets = [];
  let mainSessionId = null;
  let savedLocalStorage = null;

  const shotDir = opts.keepScreenshotsDir ? expandHomePath(opts.keepScreenshotsDir) : workDir;
  if (opts.keepScreenshotsDir) {
    await fsp.mkdir(shotDir, { recursive: true });
  }

  async function saveShot(sessionId, filename) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' }, sessionId);
    const out = path.join(shotDir, filename);
    await fsp.writeFile(out, Buffer.from(data, 'base64'));
    return out;
  }

  try {
    const { targetInfos } = await send('Target.getTargets');
    let contextId = opts.contextId;
    if (!contextId) {
      const meetTarget = targetInfos.find((t) => t.type === 'page' && t.url.includes('meet.google.com') && t.browserContextId);
      const anyPage = targetInfos.find((t) => t.type === 'page' && !t.url.startsWith('chrome-extension://') && t.browserContextId);
      contextId = (meetTarget || anyPage)?.browserContextId || '';
    }
    const createArgs = contextId ? { url: 'about:blank', browserContextId: contextId } : { url: 'about:blank' };

    // 1. Mint a real Google Meet room URL via /new, then close the mint tab
    const tNew = await send('Target.createTarget', createArgs);
    createdTargets.push(tNew.targetId);
    const { sessionId: sNew } = await send('Target.attachToTarget', { targetId: tNew.targetId, flatten: true });
    await send('Page.enable', {}, sNew);
    await send('Runtime.enable', {}, sNew);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: mediaShim }, sNew);
    await send('Page.navigate', { url: 'https://meet.google.com/new' }, sNew);

    const mintedCode = await waitFor(
      async () => {
        const href = await evalJS(send, sNew, 'location.href');
        if (typeof href === 'string' && (href.includes('accounts.google.com') || href.includes('workspace.google.com'))) {
          throw new Error(`Google Meet is not signed in inside target Chrome context (${href}).`);
        }
        const m = typeof href === 'string' && href.match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i);
        return m ? m[1].toLowerCase() : null;
      },
      { timeoutMs: 25000, label: 'real Meet /new room redirect' },
    );

    await send('Target.closeTarget', { targetId: tNew.targetId });
    createdTargets.pop();
    console.log(`[live-verify] Created real Meet room: ${mintedCode}`);

    // 2. Open the minted room cleanly to test real Waiting Room -> In-Call -> Post-Call
    const tRoom = await send('Target.createTarget', createArgs);
    createdTargets.push(tRoom.targetId);
    const { sessionId } = await send('Target.attachToTarget', { targetId: tRoom.targetId, flatten: true });
    mainSessionId = sessionId;
    await send('Page.enable', {}, sessionId);
    await send('Runtime.enable', {}, sessionId);
    await send('Page.addScriptToEvaluateOnNewDocument', { source: mediaShim }, sessionId);
    await send('Page.navigate', { url: `https://meet.google.com/${mintedCode}` }, sessionId);

    await waitFor(
      async () => (await evalJS(send, sessionId, 'location.hostname === "meet.google.com" && document.readyState === "complete"')) || null,
      { timeoutMs: 25000, label: 'real Meet room page load' },
    );

    if (opts.inject) {
      const localUserscript = fs.readFileSync(USERSCRIPT_PATH, 'utf8');
      await evalJS(send, sessionId, localUserscript);
    }

    // Wait for userscript HUD mount (and any IndexedDB migration of localStorage unload snapshots) before touching localStorage
    await waitFor(
      async () => (await evalJS(send, sessionId, 'Boolean(document.querySelector("meet-transcript-panel-v5")?.shadowRoot)')) || null,
      { timeoutMs: 20000, label: 'userscript HUD mount' },
    );

    savedLocalStorage = JSON.parse(
      await evalJS(
        send,
        sessionId,
        `JSON.stringify({
          sink: localStorage.getItem('meet_sink_config_v1'),
          fmt: localStorage.getItem('meet_self_format'),
          custom: localStorage.getItem('meet_custom_self_name'),
          hudPos: localStorage.getItem('meet_hud_position_v1')
        })`,
      ),
    );

    await evalJS(
      send,
      sessionId,
      `localStorage.setItem('meet_sink_config_v1', JSON.stringify({ enabled: true, url: 'http://127.0.0.1:${opts.port}', authToken: '' }));
       localStorage.removeItem('meet_self_format');
       localStorage.removeItem('meet_custom_self_name');
       localStorage.removeItem('meet_hud_position_v1');
       document.querySelector('meet-transcript-panel-v5')?.resetHudPosition?.();`,
    );

    const waitingState = await waitFor(
      async () => {
        const raw = await evalJS(
          send,
          sessionId,
          `JSON.stringify((() => {
            const p = document.querySelector('meet-transcript-panel-v5');
            if (!p || !p.shadowRoot) return null;
            const joinBtn = Array.from(document.querySelectorAll('button, [role="button"]')).find(b =>
              /join now|ask to join|switch here/i.test(b.getAttribute('aria-label') || b.textContent || '')
            );
            return {
              version: p.shadowRoot.querySelector('.version-badge')?.textContent,
              countText: p.shadowRoot.getElementById('entry-count')?.textContent,
              dotClass: p.shadowRoot.getElementById('status-dot')?.className,
              selfBtn: p.shadowRoot.getElementById('btn-self-identity')?.textContent,
              hasJoinBtn: !!joinBtn,
              title: document.title,
            };
          })())`,
        );
        const info = raw ? JSON.parse(raw) : null;
        return info && info.hasJoinBtn && info.countText === 'Waiting room' ? info : null;
      },
      { timeoutMs: 25000, label: 'Waiting room HUD state' },
    );

    assert.match(waitingState.dotClass, /\bwaiting\b/);
    assert.ok(waitingState.selfBtn && waitingState.selfBtn !== 'You', 'expected resolved self-identity in waiting room');
    console.log(`[live-verify] Waiting room verified (${waitingState.version}, speaking as "${waitingState.selfBtn}")`);

    // Test 📝 Note on pre-join waiting room
    await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-open-note').click()`);
    await waitFor(() => openedUris.length === 1, { timeoutMs: 10000, label: 'prejoin 📝 Note openExternal' });
    assert.match(openedUris[0], new RegExp(`${mintedCode}\\.md$`), 'prejoin note must use room code, not static lobby heading');

    const prejoinSessions = await engine.listSessions();
    const prejoinSession = prejoinSessions.find((s) => s.meetingCode === mintedCode);
    assert.ok(prejoinSession, `expected prejoin session for ${mintedCode}`);
    assert.equal(prejoinSession.status, 'prejoin');

    const noteAbsPath = path.join(vaultDir, prejoinSession.noteRelPath);
    const origNote = await fsp.readFile(noteAbsPath, 'utf8');
    const editedNote = origNote.replace('## Notes\n- ', '## Notes\n- Live Meet verification note\n');
    await fsp.writeFile(noteAbsPath, editedNote, 'utf8');

    const shots = [await saveShot(sessionId, 'real-1-waiting-room.png')];

    // 3. Join the real call
    await evalJS(
      send,
      sessionId,
      `(() => {
        const btns = Array.from(document.querySelectorAll('button, [role="button"]'));
        const join = btns.find(b => /^(join now|switch here)$/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()))
          || btns.find(b => /join now|switch here/i.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
        if (!join) throw new Error('Join button not found');
        join.click();
      })()`,
    );

    const inCallState = await waitFor(
      async () => {
        const raw = await evalJS(
          send,
          sessionId,
          `JSON.stringify((() => {
            const p = document.querySelector('meet-transcript-panel-v5');
            const leave = document.querySelector('[aria-label*="Leave call" i]');
            const ccBtns = Array.from(document.querySelectorAll('button, [role="button"]')).filter(b =>
              /caption/i.test(b.getAttribute('aria-label') || b.textContent || '')
            );
            const cc = ccBtns.find(b => b.getAttribute('aria-pressed') !== null)
              || ccBtns.find(b => /turn (on|off) (live )?captions/i.test(b.getAttribute('aria-label') || ''));
            return {
              inCallUI: !!leave,
              countText: p?.shadowRoot?.getElementById('entry-count')?.textContent,
              dotClass: p?.shadowRoot?.getElementById('status-dot')?.className,
              captionsActive: p?._captionsActive,
              ccAria: cc?.getAttribute('aria-label') || '',
              ccPressed: cc?.getAttribute('aria-pressed') || '',
              sinkText: p?.shadowRoot?.getElementById('sink-status-text')?.textContent,
              selfBtn: p?.shadowRoot?.getElementById('btn-self-identity')?.textContent,
            };
          })())`,
        );
        const info = raw ? JSON.parse(raw) : null;
        const ccIsOn = info && (info.ccPressed === 'true' || /turn off/i.test(info.ccAria || ''));
        return info && info.inCallUI && info.captionsActive && ccIsOn ? info : null;
      },
      { timeoutMs: 25000, label: 'in_meeting + auto-enabled captions' },
    );

    assert.match(inCallState.countText, /^\d+ lines?$/);
    await waitFor(
      async () => {
        const list = await engine.listSessions();
        const cur = list.find((s) => s.meetingCode === mintedCode);
        return cur?.status === 'live' ? cur : null;
      },
      { timeoutMs: 10000, label: 'meet-sink live status' },
    );

    // Feed synthetic speech and verify real Meet ASR capture
    const playRes = await evalJS(send, sessionId, 'window.__playTestSpeech()');
    assert.equal(playRes?.played, true, 'synthetic speech audio must play');

    const capRes = await waitFor(
      async () => {
        const raw = await evalJS(
          send,
          sessionId,
          `JSON.stringify(document.querySelector('meet-transcript-panel-v5')?._transcript || [])`,
        );
        const entries = raw ? JSON.parse(raw) : [];
        return entries.length > 0 ? entries : null;
      },
      { timeoutMs: 18000, label: 'real Google Meet ASR caption capture' },
    );
    assert.notEqual(capRes[0].speaker, 'You', 'captured speaker must not remain literal "You"');
    console.log(`[live-verify] Real Meet ASR captured (${capRes.length} entry, speaker: "${capRes[0].speaker}")`);

    // Open drawer and verify responsive toolbar layout, self toggle, and WebVTT format
    await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-toggle-drawer').click()`);
    await new Promise((r) => setTimeout(r, 400));

    const layoutMetrics = JSON.parse(
      await evalJS(
        send,
        sessionId,
        `JSON.stringify((() => {
          const sr = document.querySelector('meet-transcript-panel-v5').shadowRoot;
          const selfRect = sr.getElementById('btn-self-identity').getBoundingClientRect();
          const tabRect = sr.getElementById('tab-live').getBoundingClientRect();
          const pillRect = sr.querySelector('.hud-pill').getBoundingClientRect();
          const drawer = sr.getElementById('drawer');
          const drawerRect = drawer.getBoundingClientRect();
          return {
            selfWidth: selfRect.width,
            tabHeight: tabRect.height,
            popoverOpen: drawer.matches(':popover-open'),
            defaultAbovePill: drawerRect.bottom <= pillRect.top + 1,
            defaultDrawerTop: Math.round(drawerRect.top),
            defaultPillTop: Math.round(pillRect.top),
          };
        })())`,
      ),
    );
    assert.ok(layoutMetrics.selfWidth > 40, `Speaking-as button squished: ${layoutMetrics.selfWidth}px`);
    assert.ok(layoutMetrics.tabHeight < 36, `Live tab wrapped across lines: ${layoutMetrics.tabHeight}px`);
    assert.equal(layoutMetrics.popoverOpen, true, 'drawer must open as native top-layer popover');
    assert.equal(layoutMetrics.defaultAbovePill, true, 'drawer must anchor above HUD pill by default');
    shots.push(await saveShot(sessionId, 'real-2-in-call-drawer.png'));

    // Drag gripper to top-right corner and verify native CSS Anchor Positioning flips drawer below & left
    const anchorFlip = JSON.parse(
      await evalJS(
        send,
        sessionId,
        `JSON.stringify((() => {
          const p = document.querySelector('meet-transcript-panel-v5');
          const sr = p.shadowRoot;
          const gripper = sr.getElementById('hud-gripper');
          const pill = sr.querySelector('.hud-pill');
          const drawer = sr.getElementById('drawer');
          const startRect = gripper.getBoundingClientRect();
          const targetX = window.innerWidth - 40;
          const targetY = 28;
          gripper.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 7, pointerType: 'mouse', button: 0, clientX: startRect.left + 4, clientY: startRect.top + 4 }));
          gripper.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 7, pointerType: 'mouse', clientX: targetX, clientY: targetY }));
          gripper.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 7, pointerType: 'mouse', clientX: targetX, clientY: targetY }));
          const pillAfter = pill.getBoundingClientRect();
          const drawerAfter = drawer.getBoundingClientRect();
          return {
            pillLeft: Math.round(pillAfter.left),
            pillTop: Math.round(pillAfter.top),
            pillRight: Math.round(pillAfter.right),
            drawerLeft: Math.round(drawerAfter.left),
            drawerTop: Math.round(drawerAfter.top),
            drawerRight: Math.round(drawerAfter.right),
            drawerBottom: Math.round(drawerAfter.bottom),
            viewportW: window.innerWidth,
            viewportH: window.innerHeight,
            movedRight: pillAfter.left > window.innerWidth * 0.4,
            flippedBelow: drawerAfter.top >= pillAfter.bottom - 1,
            insideViewport: drawerAfter.left >= 0 && drawerAfter.right <= window.innerWidth + 1 && drawerAfter.bottom <= window.innerHeight + 1,
          };
        })())`,
      ),
    );
    assert.equal(anchorFlip.movedRight, true, `expected pill to move horizontally toward right edge: ${JSON.stringify(anchorFlip)}`);
    assert.equal(anchorFlip.flippedBelow, true, `expected drawer to flip below pill near top edge: ${JSON.stringify(anchorFlip)}`);
    assert.equal(anchorFlip.insideViewport, true, `expected flipped drawer inside viewport: ${JSON.stringify(anchorFlip)}`);
    shots.push(await saveShot(sessionId, 'real-2b-anchor-top-right.png'));

    // Double-click gripper to reset position back to bottom-left
    await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('hud-gripper').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))`);
    await new Promise((r) => setTimeout(r, 150));

    const beforeSelf = await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-self-identity').textContent`);
    await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-self-identity').click()`);
    const afterSelf = await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-self-identity').textContent`);
    assert.notEqual(afterSelf, beforeSelf, 'self-identity toggle must switch name <-> email');
    await evalJS(send, sessionId, `document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-self-identity').click()`);

    await evalJS(
      send,
      sessionId,
      `window.__realVttCopied = '';
       navigator.clipboard.writeText = (t) => { window.__realVttCopied = t; return Promise.resolve(); };
       document.querySelector('meet-transcript-panel-v5').shadowRoot.getElementById('btn-live-copy-vtt').click();`,
    );
    await new Promise((r) => setTimeout(r, 100));
    const vttOut = await evalJS(send, sessionId, `window.__realVttCopied`);
    assert.match(vttOut, /^WEBVTT\n\n00:00:\d\d\.\d{3} --> 00:00:\d\d\.\d{3}\n<v [^>]+>/);
    assert.doesNotMatch(vttOut, new RegExp(`\\n${beforeSelf.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}\\n00:00:`));

    await new Promise((r) => setTimeout(r, 2500));

    // 4. Leave call and verify post-call state + meet-sink Stage 3 hook
    await evalJS(
      send,
      sessionId,
      `(() => {
        const leave = document.querySelector('button[aria-label*="Leave call" i], [role="button"][aria-label*="Leave call" i]');
        if (!leave) throw new Error('Leave call button not found');
        leave.click();
      })()`,
    );

    const postCallState = await waitFor(
      async () => {
        const raw = await evalJS(
          send,
          sessionId,
          `JSON.stringify((() => {
            const p = document.querySelector('meet-transcript-panel-v5');
            return {
              countText: p?.shadowRoot?.getElementById('entry-count')?.textContent,
              dotClass: p?.shadowRoot?.getElementById('status-dot')?.className,
            };
          })())`,
        );
        const info = raw ? JSON.parse(raw) : null;
        return info && info.countText === 'Call ended' ? info : null;
      },
      { timeoutMs: 15000, label: 'post-call Call ended HUD state' },
    );
    assert.match(postCallState.dotClass, /\bended\b/);
    shots.push(await saveShot(sessionId, 'real-3-post-call.png'));

    const finalSession = await waitFor(
      async () => {
        const list = await engine.listSessions();
        const cur = list.find((s) => s.meetingCode === mintedCode);
        return cur?.status === 'ended' ? cur : null;
      },
      { timeoutMs: 12000, label: 'meet-sink ended status' },
    );
    await engine.waitForHooks();

    const transcriptMd = await fsp.readFile(path.join(vaultDir, finalSession.transcriptRelPath), 'utf8');
    const summaryMd = await fsp.readFile(path.join(vaultDir, finalSession.summaryRelPath), 'utf8');
    const noteAfter = await fsp.readFile(noteAbsPath, 'utf8');
    assert.equal(noteAfter, editedNote, 'human note must remain untouched');
    assert.match(transcriptMd, new RegExp(`title: "${mintedCode}"`), 'title must stay clean room code when untitled');
    assert.match(summaryMd, /noteIntact=true/);

    console.log(
      JSON.stringify(
        {
          ok: true,
          roomCode: mintedCode,
          waitingState,
          inCallState,
          postCallState,
          layoutMetrics,
          anchorFlip,
          capturedCount: capRes.length,
          screenshots: opts.keepScreenshotsDir ? shots : [],
        },
        null,
        2,
      ),
    );
  } finally {
    if (mainSessionId && savedLocalStorage) {
      try {
        await evalJS(
          send,
          mainSessionId,
          `if (${JSON.stringify(savedLocalStorage.sink)} !== null) localStorage.setItem('meet_sink_config_v1', ${JSON.stringify(savedLocalStorage.sink)});
           else localStorage.removeItem('meet_sink_config_v1');
           if (${JSON.stringify(savedLocalStorage.fmt)} !== null) localStorage.setItem('meet_self_format', ${JSON.stringify(savedLocalStorage.fmt)});
           else localStorage.removeItem('meet_self_format');
           if (${JSON.stringify(savedLocalStorage.custom)} !== null) localStorage.setItem('meet_custom_self_name', ${JSON.stringify(savedLocalStorage.custom)});
           else localStorage.removeItem('meet_custom_self_name');
           if (${JSON.stringify(savedLocalStorage.hudPos)} !== null) localStorage.setItem('meet_hud_position_v1', ${JSON.stringify(savedLocalStorage.hudPos)});
           else localStorage.removeItem('meet_hud_position_v1');`,
        );
      } catch {}
    }
    for (const tid of createdTargets) {
      await send('Target.closeTarget', { targetId: tid }).catch(() => {});
    }
    ws.close();
    await engine.waitForHooks();
    await sinkServer.close();
    await fsp.rm(workDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(`[live-verify] FAILED: ${err?.message || err}`);
  process.exit(1);
});
