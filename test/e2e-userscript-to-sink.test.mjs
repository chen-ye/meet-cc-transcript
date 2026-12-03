import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

import { SinkEngine } from '../sink/core.mjs';
import { createSinkServer } from '../sink/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const userscriptPath = path.resolve(__dirname, '..', 'meet-transcript.user.js');

function createDomElement(tagName, { textContent = '', attrs = {}, children = [] } = {}) {
  const attrMap = new Map(Object.entries(attrs));
  const listeners = new Map();
  const shadowById = new Map();
  const childList = [...children];

  const node = {
    tagName: tagName.toUpperCase(),
    nodeType: 1,
    textContent,
    style: {},
    children: childList,
    classList: {
      _set: new Set(),
      toggle(cls, force) {
        if (force === undefined) {
          if (this._set.has(cls)) this._set.delete(cls);
          else this._set.add(cls);
        } else if (force) {
          this._set.add(cls);
        } else {
          this._set.delete(cls);
        }
      },
      add(cls) {
        this._set.add(cls);
      },
      remove(cls) {
        this._set.delete(cls);
      },
      contains(cls) {
        return this._set.has(cls);
      },
    },
    shadowRoot: null,
    _html: '',
    set innerHTML(val) {
      this._html = typeof val === 'string' ? val : String(val);
    },
    get innerHTML() {
      return this._html;
    },
    attachShadow() {
      const shadow = createDomElement('#shadow-root');
      shadow.getElementById = (id) => {
        if (!shadowById.has(id)) {
          shadowById.set(id, createDomElement('div'));
        }
        return shadowById.get(id);
      };
      node.shadowRoot = shadow;
      return shadow;
    },
    appendChild(child) {
      childList.push(child);
      return child;
    },
    replaceChildren(...next) {
      childList.length = 0;
      childList.push(...next);
    },
    remove() {},
    setAttribute(k, v) {
      attrMap.set(k, String(v));
    },
    getAttribute(k) {
      return attrMap.has(k) ? attrMap.get(k) : null;
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(evt) {
      for (const fn of listeners.get(evt.type) || []) {
        fn(evt);
      }
      return true;
    },
    querySelector(sel) {
      return node.querySelectorAll(sel)[0] || null;
    },
    querySelectorAll(sel) {
      const out = [];
      for (const c of childList) {
        if (c._matches && c._matches.has(sel)) out.push(c);
        if (typeof c.querySelectorAll === 'function') {
          out.push(...c.querySelectorAll(sel));
        }
      }
      return out;
    },
    cloneNode() {
      return createDomElement(tagName, { textContent: node.textContent });
    },
    _matches: new Set(),
  };
  return node;
}

function FakeCustomEvent(type, init = {}) {
  this.type = type;
  this.detail = init.detail;
}

test('E2E pipeline: userscript -> real meet-sink HTTP server -> Obsidian 3-file view + Stage 3 hook', async (t) => {
  const tmpBase = await fsp.mkdtemp(path.join(os.tmpdir(), 'meet-sink-e2e-'));
  t.after(async () => {
    await fsp.rm(tmpBase, { recursive: true, force: true });
  });

  const vaultDir = path.join(tmpBase, 'ObsidianVault');
  await fsp.mkdir(path.join(vaultDir, '.obsidian'), { recursive: true });

  // Write a real Stage 3 enhancer script that correlates human notes + raw transcript JSON into summary
  const stage3Script = path.join(tmpBase, 'stage3-enhance.mjs');
  await fsp.writeFile(
    stage3Script,
    [
      "import fs from 'node:fs';",
      'const note = fs.readFileSync(process.env.MEET_NOTE_PATH, "utf8");',
      'const transcript = JSON.parse(fs.readFileSync(process.env.MEET_TRANSCRIPT_JSON_PATH, "utf8"));',
      'const hasTailnetBullet = note.includes("Check Tailnet latency");',
      'const summary = [',
      '  "### Executive Summary",',
      '  `Synthesized ${transcript.utterances.length} utterances for **${process.env.MEET_TITLE}**.`,',
      '  `Correlated human note present: ${hasTailnetBullet}`,',
      '  "",',
      '  "### Action Items",',
      '  "- [ ] Benchmark Tailnet latency across regions"',
      '].join("\\n") + "\\n";',
      'fs.writeFileSync(process.env.MEET_SUMMARY_PATH, summary, "utf8");',
    ].join('\n'),
    'utf8',
  );

  const openedUris = [];
  let fakeNow = Date.parse('2026-11-12T22:00:00.000Z');

  const engine = new SinkEngine({
    config: {
      vaultDir,
      meetingsSubdir: 'Meetings',
      artifactsSubdir: 'Meetings/_artifacts',
      graceSeconds: 10,
      heartbeatTimeoutSeconds: 180,
      onSessionEndCommand: `${JSON.stringify(process.execPath)} ${JSON.stringify(stage3Script)}`,
      runHookOnBackfill: false,
    },
    homeDir: tmpBase,
    now: () => fakeNow,
    openExternal: async (uri) => {
      openedUris.push(uri);
    },
  });

  const sinkServer = createSinkServer({
    engine,
    port: 0,
    tickIntervalMs: 0,
  });
  const serverInfo = await sinkServer.start();

  // Boot the real userscript in a VM connected to our live HTTP server via GM_xmlhttpRequest
  const source = readFileSync(userscriptPath, 'utf8');
  const activeTimers = new Set();
  const intervals = [];
  const bySelector = new Map();
  const appended = [];
  const localMap = new Map([
    [
      'meet_sink_config_v1',
      JSON.stringify({ enabled: true, url: serverInfo.url, authToken: '' }),
    ],
  ]);
  const sessionMap = new Map();
  const inFlightGmRequests = new Set();

  const mockDocument = {
    readyState: 'complete',
    title: 'Meet - abc-defg-hij',
    body: {
      appendChild(el) {
        appended.push(el);
        return el;
      },
    },
    createElement(tag) {
      return createDomElement(tag);
    },
    querySelector(sel) {
      if (sel === 'meet-transcript-panel-v5') {
        return appended.find((e) => e.tagName === 'MEET-TRANSCRIPT-PANEL-V5') || null;
      }
      const list = mockDocument.querySelectorAll(sel);
      return list[0] || null;
    },
    querySelectorAll(sel) {
      if (bySelector.has(sel)) return bySelector.get(sel);
      const out = [];
      for (const part of sel.split(',').map((s) => s.trim())) {
        if (bySelector.has(part)) out.push(...bySelector.get(part));
      }
      return out;
    },
    addEventListener() {},
  };

  let captionMutationCb = null;
  class FakeMutationObserver {
    constructor(cb) {
      this._cb = cb;
    }
    observe(target) {
      if (target && target._isCaptionRegion) {
        captionMutationCb = this._cb;
      }
    }
    disconnect() {}
  }

  const sandbox = {
    Node: { ELEMENT_NODE: 1 },
    MutationObserver: FakeMutationObserver,
    CustomEvent: FakeCustomEvent,
    window: {
      location: { pathname: '/abc-defg-hij' },
      customElements: null,
      trustedTypes: null,
      MutationObserver: FakeMutationObserver,
      addEventListener() {},
    },
    unsafeWindow: {},
    document: mockDocument,
    customElements: null,
    GM_xmlhttpRequest(opts) {
      const p = (async () => {
        try {
          const fetchOpts = {
            method: opts.method,
            headers: opts.headers,
          };
          if (opts.data !== undefined && opts.method !== 'GET' && opts.method !== 'HEAD') {
            fetchOpts.body = opts.data;
          }
          const res = await fetch(opts.url, fetchOpts);
          const responseText = await res.text();
          opts.onload?.({ status: res.status, responseText });
        } catch (err) {
          opts.onerror?.(err);
        }
      })();
      inFlightGmRequests.add(p);
      p.finally(() => inFlightGmRequests.delete(p));
    },
    localStorage: {
      getItem: (k) => (localMap.has(k) ? localMap.get(k) : null),
      setItem: (k, v) => localMap.set(k, String(v)),
      removeItem: (k) => localMap.delete(k),
      get length() {
        return localMap.size;
      },
      key: (i) => Array.from(localMap.keys())[i] || null,
    },
    sessionStorage: {
      getItem: (k) => (sessionMap.has(k) ? sessionMap.get(k) : null),
      setItem: (k, v) => sessionMap.set(k, String(v)),
      removeItem: (k) => sessionMap.delete(k),
      get length() {
        return sessionMap.size;
      },
      key: (i) => Array.from(sessionMap.keys())[i] || null,
    },
    setTimeout(fn, ms, ...args) {
      const id = setTimeout(() => {
        activeTimers.delete(id);
        fn(...args);
      }, ms);
      activeTimers.add(id);
      return id;
    },
    clearTimeout(id) {
      activeTimers.delete(id);
      clearTimeout(id);
    },
    setInterval(fn) {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval() {},
    console: { log() {}, warn() {}, error() {} },
  };
  sandbox.globalThis = sandbox;

  async function flushNetwork() {
    await new Promise((r) => setTimeout(r, 15));
    while (inFlightGmRequests.size > 0) {
      await Promise.all(inFlightGmRequests);
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  t.after(async () => {
    for (const id of activeTimers) clearTimeout(id);
    activeTimers.clear();
    await Promise.allSettled(inFlightGmRequests);
    await engine.waitForHooks();
    await sinkServer.close();
  });

  // 1. User opens Meet greenroom and sits for >15 seconds with static "Ready to join?" heading
  bySelector.set('h1', [createDomElement('h1', { textContent: 'Ready to join?' })]);
  vm.runInNewContext(source, sandbox);
  await new Promise((r) => setTimeout(r, 30));

  for (let i = 0; i < 6; i += 1) {
    fakeNow += 3000;
    for (const fn of intervals) fn();
  }
  await flushNetwork();

  // No vault stub created while idle in lobby
  assert.equal((await engine.listSessions()).length, 0);

  // 2. User clicks Join Call -> Leave button mounts, title is still generic at t=0
  const leaveBtn = createDomElement('button', { attrs: { 'aria-label': 'Leave call' } });
  bySelector.set('[aria-label*="Leave call" i]', [leaveBtn]);
  const captionRegion = createDomElement('div', { attrs: { role: 'region', 'aria-label': 'Captions' } });
  captionRegion._isCaptionRegion = true;
  bySelector.set('[role="region"][aria-label*="caption" i]', [captionRegion]);

  fakeNow += 3000;
  for (const fn of intervals) fn();
  await flushNetwork();

  let sessions = await engine.listSessions();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].status, 'live');
  const initialNoteRelPath = sessions[0].noteRelPath;
  assert.match(initialNoteRelPath, /abc-defg-hij\.md$/);

  // 3. 3 seconds later, Meet's in-call [data-meeting-title] hydrates to "Weekly Architecture Sync"
  bySelector.set('[data-meeting-title]', [
    createDomElement('div', { attrs: { 'data-meeting-title': 'Weekly Architecture Sync' } }),
  ]);
  fakeNow += 3000;
  for (const fn of intervals) fn();
  await flushNetwork();

  sessions = await engine.listSessions();
  const hydratedNoteRelPath = sessions[0].noteRelPath;
  assert.match(hydratedNoteRelPath, /Weekly Architecture Sync\.md$/);
  assert.notEqual(hydratedNoteRelPath, initialNoteRelPath);

  // 4. User clicks 📝 Note in HUD -> opens note in Obsidian and locks filename
  const hud = appended.find((e) => e.tagName === 'MEET-TRANSCRIPT-PANEL-V5');
  assert.ok(hud, 'expected HUD element');
  hud.dispatchEvent(new FakeCustomEvent('sink-open-note'));
  await flushNetwork();

  assert.equal(openedUris.length, 1);
  assert.match(openedUris[0], /^obsidian:\/\/open\?path=/);

  // User jots rough notes into the Obsidian stub note during the live call
  const noteAbsPath = path.join(vaultDir, hydratedNoteRelPath);
  const originalNote = await fsp.readFile(noteAbsPath, 'utf8');
  assert.match(originalNote, /!\[\[Meetings\/_artifacts\/.+-summary\]\]/);
  assert.match(originalNote, /!\[\[Meetings\/_artifacts\/.+-transcript\]\]/);
  const editedNote = originalNote.replace('## Notes\n- ', '## Notes\n- Check Tailnet latency\n');
  await fsp.writeFile(noteAbsPath, editedNote, 'utf8');

  // 5. Captions stream in during the call
  const speakerEl = createDomElement('span', { textContent: 'Alice Smith' });
  speakerEl._matches.add('.KcIKyf, .jxFHg, span.NWpY1d, [data-sender-name]');
  const textEl = createDomElement('div', {
    textContent: 'We should benchmark Tailnet latency across regions before Q4.',
  });
  textEl._matches.add('.ygicle, .VbkSUe, [jsname="YSxPC"]');
  const blockEl = createDomElement('div', { children: [speakerEl, textEl] });
  captionRegion.appendChild(blockEl);
  assert.ok(captionMutationCb, 'expected caption observer');
  captionMutationCb();

  // Wait for the 2s live sink debounce to flush
  await new Promise((r) => setTimeout(r, 2200));
  await flushNetwork();

  const transcriptAbsPath = path.join(vaultDir, sessions[0].transcriptRelPath);
  const transcriptMd = await fsp.readFile(transcriptAbsPath, 'utf8');
  assert.match(transcriptMd, /Alice Smith/);
  assert.match(transcriptMd, /benchmark Tailnet latency/);

  // 6. User hangs up -> post-call screen "You left the meeting"
  bySelector.delete('[aria-label*="Leave call" i]');
  bySelector.set('h1', [createDomElement('h1', { textContent: 'You left the meeting' })]);
  fakeNow += 3000;
  for (const fn of intervals) fn();
  await flushNetwork();

  sessions = await engine.listSessions();
  assert.equal(sessions[0].status, 'grace');

  // Advance past 10s grace window -> transitions to ended and runs Stage 3 hook
  fakeNow += 15000;
  await engine.tick();
  await engine.waitForHooks();

  // Verify Stage 3 wrote summary correlating human note + transcript, and human note was NEVER clobbered!
  const summaryAbsPath = path.join(vaultDir, sessions[0].summaryRelPath);
  const summaryMd = await fsp.readFile(summaryAbsPath, 'utf8');
  assert.match(summaryMd, /Synthesized 1 utterances for \*\*Weekly Architecture Sync\*\*/);
  assert.match(summaryMd, /Correlated human note present: true/);
  assert.match(summaryMd, /- \[ \] Benchmark Tailnet latency across regions/);

  const finalHumanNote = await fsp.readFile(noteAbsPath, 'utf8');
  assert.equal(finalHumanNote, editedNote);
});
