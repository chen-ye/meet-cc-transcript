import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const userscriptPath = path.resolve(__dirname, '..', 'meet-transcript.user.js');

globalThis.__MEET_TRANSCRIPT_TEST_HOOK__ = true;
const require = createRequire(import.meta.url);
require(userscriptPath);

const exportsObj = globalThis.__MEET_TRANSCRIPT_EXPORTS__;

function makeElement({ tagName = 'DIV', textContent = '', attributes = {} } = {}) {
  return {
    tagName,
    textContent,
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
    }
  };
}

function makeCaptionBlock(speakerText, bodyText) {
  return {
    tagName: 'DIV',
    nodeType: 1,
    classList: { contains: () => false },
    querySelector(sel) {
      if (sel.includes('.KcIKyf')) {
        return { textContent: speakerText };
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('.ygicle')) {
        return [{ textContent: bodyText }];
      }
      return [];
    },
    cloneNode() {
      return { textContent: bodyText, querySelectorAll: () => [] };
    }
  };
}

function makeMockDoc({ title = '', bySelector = {} } = {}) {
  return {
    title,
    querySelectorAll(selector) {
      return bySelector[selector] || [];
    },
    querySelector(selector) {
      if (bySelector[selector] && bySelector[selector].length > 0) {
        return bySelector[selector][0];
      }
      for (const part of selector.split(',').map((s) => s.trim())) {
        if (bySelector[part] && bySelector[part].length > 0) {
          return bySelector[part][0];
        }
      }
      return null;
    }
  };
}

function FakeHTMLElement() {}

function FakeCustomEvent(type, init = {}) {
  this.type = type;
  this.detail = init.detail;
}

function createMockDomNode(tagName) {
  const listeners = new Map();
  const children = [];
  const shadowById = new Map();
  const node = {
    tagName: tagName.toUpperCase(),
    nodeType: 1,
    style: {},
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
      add(cls) { this._set.add(cls); },
      remove(cls) { this._set.delete(cls); },
      contains(cls) { return this._set.has(cls); }
    },
    shadowRoot: null,
    _html: '',
    set innerHTML(val) {
      this._html = typeof val === 'string' ? val : val?.__trusted || String(val);
    },
    get innerHTML() {
      return this._html;
    },
    attachShadow() {
      const shadow = createMockDomNode('#shadow-root');
      shadow.getElementById = (id) => {
        if (!shadowById.has(id)) {
          shadowById.set(id, createMockDomNode('div'));
        }
        return shadowById.get(id);
      };
      node.shadowRoot = shadow;
      return shadow;
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    remove() {},
    replaceChildren(...nodes) {
      children.length = 0;
      children.push(...nodes);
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
    setAttribute() {},
    getAttribute() { return null; },
    querySelector() { return null; }
  };
  return node;
}

function makeIdbReq(executor) {
  const req = { result: undefined, error: null, onsuccess: null, onerror: null, onupgradeneeded: null, onblocked: null };
  queueMicrotask(() => {
    try {
      executor(req);
    } catch (err) {
      req.error = err;
      req.onerror?.({ target: req });
    }
  });
  return req;
}

function createMockIndexedDB(seedSessions = []) {
  const idbSessions = new Map();
  for (const s of seedSessions) {
    if (s && s.id) idbSessions.set(s.id, structuredClone(s));
  }

  const db = {
    objectStoreNames: {
      contains: () => true
    },
    createObjectStore() {
      return { createIndex() {} };
    },
    transaction(_storeName, _mode) {
      const tx = { oncomplete: null, onerror: null, onabort: null, error: null };
      let pendingOps = 0;
      const scheduleComplete = () => {
        pendingOps += 1;
        queueMicrotask(() => {
          pendingOps -= 1;
          if (pendingOps === 0) tx.oncomplete?.({ target: tx });
        });
      };

      const store = {
        put(val) {
          scheduleComplete();
          return makeIdbReq((req) => {
            if (val && val.id) idbSessions.set(val.id, structuredClone(val));
            req.result = val?.id;
            req.onsuccess?.({ target: req });
          });
        },
        get(id) {
          scheduleComplete();
          return makeIdbReq((req) => {
            const found = idbSessions.get(id);
            req.result = found ? structuredClone(found) : undefined;
            req.onsuccess?.({ target: req });
          });
        },
        getAll() {
          scheduleComplete();
          return makeIdbReq((req) => {
            req.result = Array.from(idbSessions.values()).map((s) => structuredClone(s));
            req.onsuccess?.({ target: req });
          });
        },
        delete(id) {
          scheduleComplete();
          return makeIdbReq((req) => {
            idbSessions.delete(id);
            req.onsuccess?.({ target: req });
          });
        },
        index(indexName) {
          return {
            getAll(key) {
              scheduleComplete();
              return makeIdbReq((req) => {
                req.result = Array.from(idbSessions.values())
                  .filter((s) => s[indexName] === key)
                  .map((s) => structuredClone(s));
                req.onsuccess?.({ target: req });
              });
            }
          };
        }
      };

      return Object.assign(tx, {
        objectStore: () => store
      });
    }
  };

  return {
    idbSessions,
    indexedDB: {
      open() {
        return makeIdbReq((req) => {
          req.result = db;
          req.onsuccess?.({ target: req });
        });
      }
    }
  };
}

function createSandboxHarness({ pathname = '/landing', title = 'Google Meet', customElements = null, requests = [], localStorageSeed = {}, indexedDBSeed = [] } = {}) {
  const source = readFileSync(userscriptPath, 'utf8');
  const appendedToBody = [];
  const createdPolicies = [];
  const intervals = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const bySelector = new Map();

  const localMap = new Map(Object.entries(localStorageSeed));
  const sessionMap = new Map();
  const activeTimers = new Set();
  const { indexedDB: mockIndexedDB, idbSessions } = createMockIndexedDB(indexedDBSeed);

  function trackedSetTimeout(fn, delay, ...args) {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      fn(...args);
    }, delay);
    activeTimers.add(id);
    return id;
  }

  function trackedClearTimeout(id) {
    activeTimers.delete(id);
    clearTimeout(id);
  }

  const mockDocument = {
    readyState: 'complete',
    title,
    body: {
      appendChild(el) {
        appendedToBody.push(el);
        return el;
      }
    },
    createElement(tag) {
      return createMockDomNode(tag);
    },
    querySelector(sel) {
      if (sel === 'meet-transcript-panel-v5') {
        return appendedToBody.find((el) => el.tagName === 'MEET-TRANSCRIPT-PANEL-V5') || null;
      }
      if (bySelector.has(sel)) {
        const list = bySelector.get(sel);
        return list.length ? list[0] : null;
      }
      for (const part of sel.split(',').map((s) => s.trim())) {
        if (bySelector.has(part) && bySelector.get(part).length > 0) {
          return bySelector.get(part)[0];
        }
      }
      return null;
    },
    querySelectorAll(sel) {
      if (bySelector.has(sel)) return bySelector.get(sel);
      for (const part of sel.split(',').map((s) => s.trim())) {
        if (bySelector.has(part)) return bySelector.get(part);
      }
      return [];
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    }
  };

  const mockWindow = {
    location: { pathname },
    customElements,
    trustedTypes: null,
    indexedDB: mockIndexedDB,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    }
  };

  const mockUnsafeWindow = {
    trustedTypes: {
      createPolicy(name, rules) {
        createdPolicies.push(name);
        return {
          createHTML(s) {
            return { __trusted: rules.createHTML(s) };
          }
        };
      }
    }
  };

  const sandbox = {
    window: mockWindow,
    unsafeWindow: mockUnsafeWindow,
    document: mockDocument,
    customElements,
    HTMLElement: FakeHTMLElement,
    CustomEvent: FakeCustomEvent,
    GM_xmlhttpRequest(opts) {
      const parsedBody = opts.data ? JSON.parse(opts.data) : null;
      requests.push({
        method: opts.method,
        url: opts.url,
        headers: opts.headers,
        body: parsedBody
      });
      if (typeof opts.onload === 'function') {
        opts.onload({
          status: 200,
          responseText: JSON.stringify({
            ok: true,
            session: {
              noteRelPath: 'Meetings/2026-11-12 Test.md'
            }
          })
        });
      }
    },
    localStorage: {
      getItem(k) { return localMap.has(k) ? localMap.get(k) : null; },
      setItem(k, v) { localMap.set(k, String(v)); },
      removeItem(k) { localMap.delete(k); },
      get length() { return localMap.size; },
      key(i) { return Array.from(localMap.keys())[i] || null; }
    },
    indexedDB: mockIndexedDB,
    sessionStorage: {
      getItem(k) { return sessionMap.has(k) ? sessionMap.get(k) : null; },
      setItem(k, v) { sessionMap.set(k, String(v)); },
      removeItem(k) { sessionMap.delete(k); },
      get length() { return sessionMap.size; },
      key(i) { return Array.from(sessionMap.keys())[i] || null; }
    },
    setTimeout: trackedSetTimeout,
    clearTimeout: trackedClearTimeout,
    setInterval: (fn) => {
      intervals.push(fn);
      return intervals.length;
    },
    clearInterval: () => {},
    console: { log() {}, warn() {}, error() {} }
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(source, sandbox);

  return {
    sandbox,
    mockWindow,
    mockDocument,
    createdPolicies,
    intervals,
    bySelector,
    localMap,
    idbSessions,
    cleanup() {
      for (const id of activeTimers) {
        clearTimeout(id);
      }
      activeTimers.clear();
    },
    async tickInterval() {
      for (const fn of intervals) {
        await fn();
      }
      await new Promise((r) => setTimeout(r, 15));
    },
    triggerWindowEvent(type) {
      for (const fn of winListeners.get(type) || []) {
        fn({ type });
      }
    }
  };
}

test('loads userscript safely in Node without browser globals and exposes helpers', () => {
  assert.ok(exportsObj, 'expected __MEET_TRANSCRIPT_EXPORTS__ to be populated');
  for (const name of [
    'cleanMeetingTitle',
    'isValidMeetingCode',
    'isStaticMeetUiTitle',
    'resolveMeetingTitle',
    'stripBoundaryOverlap',
    'formatSessionWebVTT',
    'formatSessionMarkdown',
    'getExportFilename'
  ]) {
    assert.equal(typeof exportsObj[name], 'function', `expected helper ${name}`);
  }
});

test('isValidMeetingCode accepts Meet codes and room slugs and rejects landing/paths', () => {
  const { isValidMeetingCode } = exportsObj;
  assert.equal(isValidMeetingCode('abc-defg-hij'), true);
  assert.equal(isValidMeetingCode('xyz-mnop-qrs'), true);
  assert.equal(isValidMeetingCode('design-sync'), true);
  assert.equal(isValidMeetingCode('team1'), true);
  assert.equal(isValidMeetingCode('qa'), true);

  assert.equal(isValidMeetingCode(''), false);
  assert.equal(isValidMeetingCode('   '), false);
  assert.equal(isValidMeetingCode(null), false);
  assert.equal(isValidMeetingCode(undefined), false);
  assert.equal(isValidMeetingCode('landing'), false);
  assert.equal(isValidMeetingCode('Landing'), false);
  assert.equal(isValidMeetingCode('new'), false);
  assert.equal(isValidMeetingCode('meet-call'), false);
  assert.equal(isValidMeetingCode('foo/bar'), false);
  assert.equal(isValidMeetingCode('/abc-defg-hij'), false);
  assert.equal(isValidMeetingCode('u/0/abc-defg-hij'), false);
  assert.equal(isValidMeetingCode('a'), false);
  assert.equal(isValidMeetingCode('-abc'), false);
  assert.equal(isValidMeetingCode('abc-'), false);
});

test('isStaticMeetUiTitle rejects static Google Meet phrases and keeps real titles', () => {
  const { isStaticMeetUiTitle } = exportsObj;
  const staticTitles = [
    'Ready to join?',
    'ready to join',
    'Asking to be let in',
    'Asking to be let in...',
    'Asking to be let in\u2026',
    'Asking to join...',
    "What's your name?",
    'Video calls and meetings for everyone',
    'Google Meet',
    'Meet',
    'You left the meeting',
    "You've left the call",
    'Return to home screen',
    'Camera is off',
    'Camera is starting',
    'No one else is here',
    'Waiting for host',
    'Ready to join?Ready to join?',
    'Ready to join? Ready to join?',
    'Meeting details'
  ];

  for (const phrase of staticTitles) {
    assert.equal(isStaticMeetUiTitle(phrase), true, `expected static UI title rejection for "${phrase}"`);
  }

  assert.equal(isStaticMeetUiTitle('Design Sync'), false);
  assert.equal(isStaticMeetUiTitle('Ready to Launch'), false);
  assert.equal(isStaticMeetUiTitle('Join Onboarding Call'), false);
  assert.equal(isStaticMeetUiTitle('Product Meeting'), false);
});

test('cleanMeetingTitle strips Meet prefixes/suffixes and rejects bare code or app name', () => {
  const { cleanMeetingTitle } = exportsObj;
  assert.equal(cleanMeetingTitle('Meet - Design Retrospective', 'abc-defg-hij'), 'Design Retrospective');
  assert.equal(cleanMeetingTitle('Google Meet - Design Retrospective', 'abc-defg-hij'), 'Design Retrospective');
  assert.equal(cleanMeetingTitle('Design Retrospective - Google Meet', 'abc-defg-hij'), 'Design Retrospective');
  assert.equal(cleanMeetingTitle('Design Retrospective - Meet', 'abc-defg-hij'), 'Design Retrospective');
  assert.equal(cleanMeetingTitle('Meet - abc-defg-hij', 'abc-defg-hij'), '');
  assert.equal(cleanMeetingTitle('abc-defg-hij', 'abc-defg-hij'), '');
  assert.equal(cleanMeetingTitle('abc-defg-hijabc-defg-hij', 'abc-defg-hij'), '');
  assert.equal(cleanMeetingTitle('abc-defg-hij abc-defg-hij', 'abc-defg-hij'), '');
  assert.equal(cleanMeetingTitle('Google Meet', 'abc-defg-hij'), '');
  assert.equal(cleanMeetingTitle('Meet', 'abc-defg-hij'), '');
});

test('resolveMeetingTitle rejects static greenroom headings and resolves real lobby/in-call titles', () => {
  const { resolveMeetingTitle } = exportsObj;

  // 1. Static greenroom heading with bare meeting code in document.title
  const staticGreenroomDoc = makeMockDoc({
    title: 'Meet - abc-defg-hij',
    bySelector: {
      '[jsname="r4nke"]': [makeElement({ textContent: 'Ready to join?' })],
      h1: [makeElement({ textContent: 'Asking to be let in...' })]
    }
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', staticGreenroomDoc), '');

  // 2. Real calendar heading on pre-join greenroom screen
  const calendarGreenroomDoc = makeMockDoc({
    title: 'Meet - abc-defg-hij',
    bySelector: {
      '[role="heading"][aria-level="1"]': [makeElement({ textContent: 'Weekly Architecture Sync' })],
      h1: [makeElement({ textContent: 'Ready to join?' })]
    }
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', calendarGreenroomDoc), 'Weekly Architecture Sync');

  // 3. [data-meeting-title] attribute priority over textContent, .u6vdEc, and document.title
  const dataAttrDoc = makeMockDoc({
    title: 'Meet - abc-defg-hij',
    bySelector: {
      '[data-meeting-title]': [
        makeElement({
          textContent: 'Meeting details',
          attributes: { 'data-meeting-title': 'Staff Engineering Sync' }
        })
      ],
      '.u6vdEc': [makeElement({ textContent: 'Fallback In-Call Title' })]
    }
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', dataAttrDoc), 'Staff Engineering Sync');

  // 4. [data-meeting-title] falls back to element textContent if attribute is empty
  const dataTextDoc = makeMockDoc({
    title: 'Meet - abc-defg-hij',
    bySelector: {
      '[data-meeting-title]': [
        makeElement({
          textContent: 'Product Roadmap Review',
          attributes: { 'data-meeting-title': '' }
        })
      ]
    }
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', dataTextDoc), 'Product Roadmap Review');

  // 5. .u6vdEc priority over "Meet - abc-defg-hij" after staying on join screen >10s then joining
  const joinedAfterWaitDoc = makeMockDoc({
    title: 'Meet - abc-defg-hij',
    bySelector: {
      '.u6vdEc': [makeElement({ textContent: 'Q4 Launch Readiness' })],
      h1: [makeElement({ textContent: 'Ready to join?' })]
    }
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', joinedAfterWaitDoc), 'Q4 Launch Readiness');

  // 6. [jsname="NeC6gb"] fallback when .u6vdEc absent
  const neC6gbDoc = makeMockDoc({
    title: 'Meet - abc-defg-hij',
    bySelector: {
      '[jsname="NeC6gb"]': [makeElement({ textContent: 'Design Critique' })]
    }
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', neC6gbDoc), 'Design Critique');

  // 7. document.title fallback when it contains a real title
  const docTitleDoc = makeMockDoc({
    title: 'Meet - Incident Postmortem'
  });
  assert.equal(resolveMeetingTitle('abc-defg-hij', docTitleDoc), 'Incident Postmortem');
});

test('isCurrentlyInCall and isPostCallScreen distinguish lobby, active call, and post-call', () => {
  const { isCurrentlyInCall, isPostCallScreen } = exportsObj;

  const lobbyDoc = makeMockDoc({
    bySelector: {
      h1: [makeElement({ textContent: 'Ready to join?' })],
      'button, [role="button"]': [makeElement({ textContent: 'Join now' })]
    }
  });
  assert.equal(isCurrentlyInCall(lobbyDoc), false);
  assert.equal(isPostCallScreen(lobbyDoc), false);

  const inCallDoc = makeMockDoc({
    bySelector: {
      '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]': [
        makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })
      ]
    }
  });
  assert.equal(isCurrentlyInCall(inCallDoc), true);
  assert.equal(isPostCallScreen(inCallDoc), false);

  const postCallDoc = makeMockDoc({
    bySelector: {
      'h1, [role="heading"]': [makeElement({ tagName: 'H1', textContent: 'You left the meeting' })],
      'button, [role="button"]': [makeElement({ tagName: 'BUTTON', textContent: 'Rejoin' })],
      '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]': [
        makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })
      ]
    }
  });
  assert.equal(isPostCallScreen(postCallDoc), true);
  assert.equal(isCurrentlyInCall(postCallDoc), false);
});

test('stripBoundaryOverlap removes repeated boundary words across ASR splits', () => {
  const { stripBoundaryOverlap } = exportsObj;
  assert.equal(
    stripBoundaryOverlap('We should ship this on Friday morning', 'friday morning before noon'),
    'before noon'
  );
  assert.equal(
    stripBoundaryOverlap('Let us check the pipeline.', 'the pipeline works fine'),
    'works fine'
  );
  assert.equal(
    stripBoundaryOverlap('Completely different sentence', 'Nothing overlaps here'),
    'Nothing overlaps here'
  );
  assert.equal(
    stripBoundaryOverlap('Same words repeated', 'same words repeated'),
    ''
  );
});

test('getExportFilename sanitizes meeting title and ignores static Meet UI fallback titles', () => {
  const { getExportFilename } = exportsObj;
  const startTime = Date.UTC(2026, 10, 12, 18, 0, 0);

  assert.equal(
    getExportFilename(
      {
        meetingCode: 'abc-defg-hij',
        title: 'Design: Review / Sync?',
        startTime
      },
      'vtt'
    ),
    'Design-Review-Sync_abc-defg-hij_2026-11-12.vtt'
  );

  assert.equal(
    getExportFilename(
      {
        meetingCode: 'abc-defg-hij',
        title: 'Meet - abc-defg-hij',
        startTime
      },
      'vtt'
    ),
    'abc-defg-hij_transcript_2026-11-12.vtt'
  );

  assert.equal(
    getExportFilename(
      {
        meetingCode: 'abc-defg-hij',
        title: 'Ready to join?',
        startTime
      },
      'md'
    ),
    'abc-defg-hij_transcript_2026-11-12.md'
  );
});

test('formatSessionWebVTT and formatSessionMarkdown produce valid speaker-attributed exports', () => {
  const { formatSessionWebVTT, formatSessionMarkdown } = exportsObj;
  const startTime = Date.UTC(2026, 10, 12, 18, 0, 0);
  const session = {
    id: 'abc-defg-hij_1794506400000',
    meetingCode: 'abc-defg-hij',
    title: 'Planning Sync',
    startTime,
    lastUpdated: startTime + 10000,
    utterances: [
      {
        speaker: 'Alex <Rivers>',
        timestamp: '18:00:01',
        startMs: startTime + 1000,
        endMs: startTime + 4500,
        text: "Let's review the quarterly roadmap."
      },
      {
        speaker: 'Morgan Chen',
        timestamp: '18:00:04',
        startMs: startTime + 4000,
        endMs: startTime + 7000,
        text: 'Sounds great.'
      }
    ]
  };

  const vtt = formatSessionWebVTT(session);
  assert.match(vtt, /^WEBVTT\n\n00:00:01\.000 --> 00:00:04\.500\n<v Alex Rivers>Let's review the quarterly roadmap\.<\/v>/);
  assert.doesNotMatch(vtt, /\nAlex Rivers\n00:00:01\.000/);
  // Overlapping cue starts at prevEndMs + 50 (00:00:04.550) while preserving its 3000ms duration (00:00:07.550)
  assert.match(vtt, /00:00:04\.550 --> 00:00:07\.550\n<v Morgan Chen>Sounds great\.<\/v>/);

  const md = formatSessionMarkdown(session);
  assert.match(md, /# Google Meet Transcript: Planning Sync \(abc-defg-hij\)/);
  assert.match(md, /\*\*Meeting Code:\*\* `abc-defg-hij`/);
  assert.match(md, /\*\*Recorded Utterances:\*\* 2/);
  assert.match(md, /### \[18:00:01\] Alex <Rivers>/);
});

test('fallback HUD mounting works when customElements is null and unsafeWindow.trustedTypes is active', async (t) => {
  const harness = createSandboxHarness({
    pathname: '/abc-defg-hij',
    title: 'Meet - abc-defg-hij',
    customElements: null
  });
  t.after(() => harness.cleanup());

  await new Promise((r) => setTimeout(r, 20));

  assert.equal(harness.createdPolicies.length, 1, 'expected TrustedTypes policy via unsafeWindow');
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  assert.ok(panel, 'expected <meet-transcript-panel-v5> to mount when customElements is null');
  assert.ok(panel.shadowRoot, 'expected shadowRoot on fallback panel');
  assert.equal(typeof panel.updateTranscript, 'function');
  assert.equal(typeof panel.setCaptionsActive, 'function');
  assert.equal(typeof panel.setSinkState, 'function');
  assert.equal(typeof panel.showToast, 'function');
  assert.equal(typeof panel.refreshHistory, 'function');
  assert.ok(Array.isArray(panel._transcript));
  assert.equal(typeof panel._captionsActive, 'boolean');
});

test('SPA route transition, call start at 0 utterances, late title hydration, Note open, hangup, and unload sync to meet-sink', async (t) => {
  const requests = [];
  const harness = createSandboxHarness({
    pathname: '/landing',
    title: 'Google Meet',
    requests,
    localStorageSeed: {
      meet_sink_config_v1: JSON.stringify({
        enabled: true,
        url: 'http://127.0.0.1:27182',
        authToken: 'secret-tok'
      })
    }
  });
  t.after(() => harness.cleanup());

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(requests.length, 0, 'landing page must not sync a fake session to meet-sink');

  // SPA navigation from /landing -> /abc-defg-hij in greenroom with static heading
  harness.mockWindow.location.pathname = '/abc-defg-hij';
  harness.mockDocument.title = 'Meet - abc-defg-hij';
  harness.bySelector.set('h1', [makeElement({ textContent: 'Ready to join?' })]);
  await harness.tickInterval();
  assert.equal(requests.length, 0, 'greenroom alone does not auto-create live stub until call starts');

  // Click 📝 Note in greenroom -> sends POST .../open with lifecycle 'prejoin'
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  panel.shadowRoot.getElementById('btn-open-note').dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].url, /^http:\/\/127\.0\.0\.1:27182\/v1\/sessions\/abc-defg-hij_\d+\/open$/);
  assert.equal(requests[0].headers['X-Meet-Sink'], '1');
  assert.equal(requests[0].headers.Authorization, 'Bearer secret-tok');
  assert.equal(requests[0].body.lifecycle, 'prejoin');
  assert.equal(requests[0].body.title, 'abc-defg-hij');

  // Join call with 0 utterances -> immediate PUT .../sessions/:id with lifecycle 'live'
  harness.bySelector.set(
    '[aria-label*="Leave call" i]',
    [makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })]
  );
  harness.bySelector.set(
    '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]',
    [makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })]
  );
  await harness.tickInterval();

  assert.equal(requests.length, 2);
  assert.equal(requests[1].method, 'PUT');
  assert.equal(requests[1].body.lifecycle, 'live');
  assert.deepEqual(requests[1].body.utterances, []);

  // Late title hydration after lingering >10s -> .u6vdEc appears and triggers sink rename sync
  harness.bySelector.set('.u6vdEc', [makeElement({ textContent: 'Architecture Review' })]);
  await harness.tickInterval();

  assert.equal(requests.length, 3);
  assert.equal(requests[2].method, 'PUT');
  assert.equal(requests[2].body.lifecycle, 'live');
  assert.equal(requests[2].body.title, 'Architecture Review');

  // Hang up call -> immediate left_call
  harness.bySelector.delete('[aria-label*="Leave call" i]');
  harness.bySelector.delete(
    '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]'
  );
  await harness.tickInterval();

  assert.equal(requests.length, 4);
  assert.equal(requests[3].method, 'PUT');
  assert.equal(requests[3].body.lifecycle, 'left_call');
  assert.equal(requests[3].body.title, 'Architecture Review');

  // Page unload -> page_unload
  harness.triggerWindowEvent('pagehide');
  await new Promise((r) => setTimeout(r, 15));

  assert.equal(requests.length, 5);
  assert.equal(requests[4].method, 'PUT');
  assert.equal(requests[4].body.lifecycle, 'page_unload');
});

test('MeetDB history backfill syncs unsynced sessions and advances syncedUpdatedAt cursor', async (t) => {
  const requests = [];
  const oldSessionId = 'xyz-mnop-qrs_1794500000000';
  const harness = createSandboxHarness({
    pathname: '/landing',
    title: 'Google Meet',
    requests,
    indexedDBSeed: [
      {
        id: oldSessionId,
        meetingCode: 'xyz-mnop-qrs',
        title: 'Offline Retrospective',
        startTime: 1794500000000,
        lastUpdated: 1794500600000,
        syncedUpdatedAt: 0,
        utteranceCount: 1,
        utterances: [
          {
            speaker: 'Sam',
            timestamp: '10:00:00',
            startMs: 1794500001000,
            endMs: 1794500003000,
            text: 'Offline session line.'
          }
        ]
      }
    ]
  });
  t.after(() => harness.cleanup());

  // Trigger manual sync or wait for 2s init backfill — let's trigger via Sync History button for deterministic speed
  await new Promise((r) => setTimeout(r, 20));
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  panel.shadowRoot.getElementById('btn-sink-sync-history').dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 30));

  const putRequests = requests.filter((r) => r.method === 'PUT');
  assert.equal(putRequests.length, 1);
  assert.equal(putRequests[0].url, `http://127.0.0.1:27182/v1/sessions/${oldSessionId}`);
  assert.equal(putRequests[0].body.lifecycle, 'backfill');
  assert.equal(putRequests[0].body.title, 'Offline Retrospective');
  assert.equal(putRequests[0].body.utterances.length, 1);
  assert.equal(requests.some((r) => r.method === 'GET' && r.url === 'http://127.0.0.1:27182/v1/sessions'), true);

  const updatedStored = harness.idbSessions.get(oldSessionId);
  assert.equal(updatedStored.syncedUpdatedAt, 1794500600000);
  assert.equal(updatedStored.noteRelPath, 'Meetings/2026-11-12 Test.md');
});

test('Sync History forces upload of previously marked sessions and pulls backfilled titles from meet-sink', async (t) => {
  const requests = [];
  const untitledId = 'abc-defg-hij_1794500000000';
  const titledId = 'klm-nopq-rst_1794500100000';
  const harness = createSandboxHarness({
    pathname: '/landing',
    title: 'Google Meet',
    requests,
    indexedDBSeed: [
      {
        id: untitledId,
        meetingCode: 'abc-defg-hij',
        title: 'abc-defg-hij',
        startTime: 1794500000000,
        lastUpdated: 1794500600000,
        syncedUpdatedAt: 1794500600000,
        utteranceCount: 1,
        utterances: [{ speaker: 'Alex', timestamp: '10:00:00', text: 'Line 1.' }]
      },
      {
        id: titledId,
        meetingCode: 'klm-nopq-rst',
        title: 'Local Real Title',
        startTime: 1794500100000,
        lastUpdated: 1794500700000,
        syncedUpdatedAt: 1794500700000,
        utteranceCount: 1,
        utterances: [{ speaker: 'Alex', timestamp: '10:05:00', text: 'Line 2.' }]
      }
    ]
  });
  t.after(() => harness.cleanup());

  // Override GM_xmlhttpRequest to return backfilled GCal title on GET /v1/sessions
  harness.sandbox.GM_xmlhttpRequest = (opts) => {
    const parsedBody = opts.data ? JSON.parse(opts.data) : null;
    requests.push({ method: opts.method, url: opts.url, body: parsedBody });
    if (opts.method === 'GET' && opts.url.endsWith('/v1/sessions')) {
      opts.onload?.({
        status: 200,
        responseText: JSON.stringify({
          ok: true,
          sessions: [
            { sessionId: untitledId, meetingCode: 'abc-defg-hij', title: 'GCal Backfilled Sync' },
            { sessionId: titledId, meetingCode: 'klm-nopq-rst', title: 'Should Not Overwrite Real Title' }
          ]
        })
      });
      return;
    }
    opts.onload?.({
      status: 200,
      responseText: JSON.stringify({
        ok: true,
        session: {
          noteRelPath: 'Meetings/Test.md',
          title: parsedBody?.title || 'Google Meet'
        }
      })
    });
  };

  await new Promise((r) => setTimeout(r, 20));
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  panel.shadowRoot.getElementById('btn-sink-sync-history').dispatchEvent({ type: 'click' });
  await new Promise((r) => setTimeout(r, 40));

  const putIds = requests.filter((r) => r.method === 'PUT').map((r) => r.body.sessionId);
  assert.deepEqual(putIds.toSorted(), [untitledId, titledId].toSorted(), 'Sync History must force-sync all sessions even when syncedUpdatedAt === lastUpdated');

  assert.equal(harness.idbSessions.get(untitledId).title, 'GCal Backfilled Sync');
  assert.equal(harness.idbSessions.get(titledId).title, 'Local Real Title');
});

test('MeetDB migrates legacy localStorage meet_session_* snapshots to IndexedDB and purges them from localStorage', async (t) => {
  const legacyId = 'abc-defg-hij_1794500000000';
  const harness = createSandboxHarness({
    pathname: '/landing',
    title: 'Google Meet',
    localStorageSeed: {
      meet_session_index: JSON.stringify([legacyId]),
      [`meet_session_${legacyId}`]: JSON.stringify({
        id: legacyId,
        meetingCode: 'abc-defg-hij',
        title: 'Legacy Call',
        startTime: 1794500000000,
        lastUpdated: 1794500600000,
        utteranceCount: 1,
        utterances: [{ speaker: 'Sam', timestamp: '10:00:00', text: 'Migrated line.' }]
      })
    }
  });
  t.after(() => harness.cleanup());

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(harness.localMap.has('meet_session_index'), false);
  assert.equal(harness.localMap.has(`meet_session_${legacyId}`), false);
  const migrated = harness.idbSessions.get(legacyId);
  assert.ok(migrated, 'expected legacy session migrated to IndexedDB');
  assert.equal(migrated.utterances[0].text, 'Migrated line.');
});

test('getMeetingCode and getPageMeetingState resolve route variants and 4-state lifecycle', () => {
  const { getMeetingCode, getPageMeetingState } = exportsObj;
  assert.equal(getMeetingCode('/u/0/abc-defg-hij'), 'abc-defg-hij');
  assert.equal(getMeetingCode('/lookup/design-sync'), 'design-sync');
  assert.equal(getMeetingCode('/landing'), 'landing');

  const homeDoc = makeMockDoc();
  assert.equal(getPageMeetingState(homeDoc, 'landing'), 'home');

  const waitingDoc = makeMockDoc({
    bySelector: {
      h1: [makeElement({ textContent: 'Ready to join?' })],
      'button, [role="button"]': [makeElement({ textContent: 'Join now' })]
    }
  });
  assert.equal(getPageMeetingState(waitingDoc, 'abc-defg-hij'), 'waiting_room');

  const inCallDoc = makeMockDoc({
    bySelector: {
      '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]': [
        makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })
      ]
    }
  });
  assert.equal(getPageMeetingState(inCallDoc, 'abc-defg-hij'), 'in_meeting');

  const postCallDoc = makeMockDoc({
    bySelector: {
      'h1, [role="heading"]': [makeElement({ textContent: 'You left the meeting' })],
      'button, [role="button"]': [makeElement({ textContent: 'Rejoin' })]
    }
  });
  assert.equal(getPageMeetingState(postCallDoc, 'abc-defg-hij'), 'left_meeting');
});

test('HUD status labels, self-identity detection, and toggle-self-format work across lifecycle transitions', async (t) => {
  const requests = [];
  const harness = createSandboxHarness({
    pathname: '/landing',
    title: 'Google Meet',
    requests,
    localStorageSeed: {
      meet_sink_config_v1: JSON.stringify({
        enabled: true,
        url: 'http://127.0.0.1:27182',
        authToken: ''
      })
    }
  });
  t.after(() => harness.cleanup());

  await new Promise((r) => setTimeout(r, 20));
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  const countEl = panel.shadowRoot.getElementById('entry-count');
  const selfBtn = panel.shadowRoot.getElementById('btn-self-identity');

  assert.equal(countEl.textContent, 'Idle (no call)');
  assert.equal(selfBtn.textContent, 'You');

  // Move to waiting room with Google Account badge present
  harness.mockWindow.location.pathname = '/abc-defg-hij';
  harness.mockDocument.title = 'Meet - abc-defg-hij';
  harness.bySelector.set('[aria-label*="Google Account" i]', [
    makeElement({
      tagName: 'BUTTON',
      attributes: { 'aria-label': 'Google Account: Alex Rivera (alex@example.com)' }
    })
  ]);
  await harness.tickInterval();

  assert.equal(countEl.textContent, 'Waiting room');
  assert.equal(selfBtn.textContent, 'Alex Rivera');

  // Toggle name <-> email
  selfBtn.dispatchEvent({ type: 'click' });
  assert.equal(selfBtn.textContent, 'alex@example.com');
  assert.equal(harness.localMap.get('meet_self_format'), 'email');

  selfBtn.dispatchEvent({ type: 'click' });
  assert.equal(selfBtn.textContent, 'Alex Rivera');
  assert.equal(harness.localMap.get('meet_self_format'), 'name');

  // Join call -> status switches to line count
  harness.bySelector.set(
    '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]',
    [makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })]
  );
  await harness.tickInterval();
  assert.equal(countEl.textContent, '0 lines');

  // Leave call to post-call screen -> status switches to Call ended
  harness.bySelector.delete(
    '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]'
  );
  harness.bySelector.set('h1, [role="heading"]', [makeElement({ textContent: 'You left the meeting' })]);
  await harness.tickInterval();
  assert.equal(countEl.textContent, 'Call ended');
});

test('self-identity attribution normalizes "You" in live captions, VTT exports, and meet-sink payloads', async (t) => {
  const requests = [];
  const captionBlocks = [];
  let observerCb = null;

  const captionRegion = {
    tagName: 'DIV',
    nodeType: 1,
    children: captionBlocks
  };

  const harness = createSandboxHarness({
    pathname: '/abc-defg-hij',
    title: 'Meet - abc-defg-hij',
    requests,
    localStorageSeed: {
      meet_sink_config_v1: JSON.stringify({
        enabled: true,
        url: 'http://127.0.0.1:27182',
        authToken: ''
      })
    }
  });
  t.after(() => harness.cleanup());

  // Provide Node and MutationObserver on sandbox before triggering call entry
  harness.sandbox.Node = { ELEMENT_NODE: 1 };
  harness.sandbox.MutationObserver = class {
    constructor(cb) { this._cb = cb; }
    observe(target) {
      if (target === captionRegion) observerCb = this._cb;
    }
    disconnect() {}
  };

  harness.bySelector.set('[aria-label*="Google Account" i]', [
    makeElement({
      tagName: 'BUTTON',
      attributes: { 'aria-label': 'Google Account: Alex Rivera (alex@example.com)' }
    })
  ]);
  harness.bySelector.set(
    '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]',
    [makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })]
  );
  harness.bySelector.set('[role="region"][aria-label*="caption" i]', [captionRegion]);

  await harness.tickInterval();
  assert.ok(observerCb, 'expected caption MutationObserver to attach');

  // Simulate speaking as "You"
  captionBlocks.push(makeCaptionBlock('You', 'Testing self speaker attribution in Meet.'));
  observerCb();

  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  assert.equal(panel._transcript.length, 1);
  assert.equal(panel._transcript[0].speaker, 'Alex Rivera');

  // Toggle to email -> retroactively updates existing transcript line
  panel.shadowRoot.getElementById('btn-self-identity').dispatchEvent({ type: 'click' });
  assert.equal(panel._transcript[0].speaker, 'alex@example.com');

  // Flush sink debounce (2s) -> verify meet-sink receives normalized speaker
  await new Promise((r) => setTimeout(r, 2200));
  const lastPut = requests.filter((r) => r.method === 'PUT').pop();
  assert.ok(lastPut, 'expected PUT to meet-sink');
  assert.equal(lastPut.body.utterances[0].speaker, 'alex@example.com');
});

test('email-only Google Account aria-label keeps name empty until (You) badge hydrates display name', async (t) => {
  const harness = createSandboxHarness({
    pathname: '/abc-defg-hij',
    title: 'Meet - abc-defg-hij'
  });
  t.after(() => harness.cleanup());

  harness.bySelector.set('[aria-label*="Google Account" i]', [
    makeElement({
      tagName: 'BUTTON',
      attributes: { 'aria-label': 'Google Account: alex@example.com' }
    })
  ]);

  await harness.tickInterval();
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  const selfBtn = panel.shadowRoot.getElementById('btn-self-identity');
  assert.equal(selfBtn.textContent, 'alex@example.com');

  // Once in-call video tile with (You) appears, detectSelfIdentity upgrades display name
  harness.bySelector.set('[aria-label*="(You)" i], [aria-label*=" (You)"]', [
    makeElement({
      tagName: 'DIV',
      attributes: { 'aria-label': 'Alex Rivera (You)' }
    })
  ]);
  await harness.tickInterval();
  assert.equal(selfBtn.textContent, 'Alex Rivera');
});

test('HUD gripper drags, clamps to viewport, persists position, resets on dblclick, and renders anchor-positioned popover markup', async (t) => {
  const harness = createSandboxHarness({
    pathname: '/abc-defg-hij',
    title: 'Meet - abc-defg-hij'
  });
  t.after(() => harness.cleanup());

  await new Promise((r) => setTimeout(r, 20));
  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  assert.ok(panel, 'expected panel');

  // Verify modern web markup & CSS primitives in rendered Shadow DOM
  const shadowHtml = panel.shadowRoot.innerHTML;
  assert.match(shadowHtml, /id="hud-gripper"/);
  assert.match(shadowHtml, /anchor-name:\s*--meet-hud-pill/);
  assert.match(shadowHtml, /@supports\s*\(position-area:\s*block-start\)/);
  assert.match(shadowHtml, /position-anchor:\s*--meet-hud-pill/);
  assert.match(shadowHtml, /position-try-fallbacks:\s*flip-block,\s*flip-inline,\s*flip-block flip-inline/);
  assert.match(shadowHtml, /id="drawer"[^>]*popover="manual"/);
  assert.match(shadowHtml, /id="btn-toggle-drawer"[^>]*commandfor="drawer"[^>]*command="toggle-popover"/);
  assert.match(shadowHtml, /transition-behavior:\s*allow-discrete/);
  assert.match(shadowHtml, /@starting-style/);

  // Pointer drag on gripper updates clamped HUD position and persists to localStorage
  const gripper = panel.shadowRoot.getElementById('hud-gripper');
  gripper.dispatchEvent({ type: 'pointerdown', pointerId: 1, pointerType: 'mouse', button: 0, clientX: 50, clientY: 100 });
  gripper.dispatchEvent({ type: 'pointermove', pointerId: 1, clientX: 250, clientY: 220 });
  gripper.dispatchEvent({ type: 'pointerup', pointerId: 1 });

  const saved = JSON.parse(harness.localMap.get('meet_hud_position_v1'));
  assert.deepEqual(saved, { x: 220, y: 200 });
  assert.equal(panel._hudPosition.x, 220);
  assert.equal(panel._hudPosition.y, 200);

  // Extreme coordinates clamp inside viewport bounds
  const clamped = panel.setHudPosition(99999, -500);
  assert.equal(clamped.y, 8);
  assert.ok(clamped.x <= 1440 - 8);

  // Keyboard arrow nudge moves position
  gripper.dispatchEvent({ type: 'keydown', key: 'ArrowDown', shiftKey: false, preventDefault() {} });
  assert.equal(panel._hudPosition.y, 32);

  // Double-click resets position and removes storage key
  gripper.dispatchEvent({ type: 'dblclick' });
  assert.equal(panel._hudPosition, null);
  assert.equal(harness.localMap.has('meet_hud_position_v1'), false);

  // Fallback drawer toggle works in non-popover environments
  panel.shadowRoot.getElementById('btn-toggle-drawer').dispatchEvent({ type: 'click' });
  assert.equal(panel._isDrawerOpen, true);
  assert.equal(panel.shadowRoot.getElementById('drawer').classList.contains('is-open'), true);
});

test('reconcileEntry keeps entry.timestamp anchored to startMs when late DOM updates advance endMs', async (t) => {
  const requests = [];
  const captionBlocks = [];
  let observerCb = null;

  const captionRegion = {
    tagName: 'DIV',
    nodeType: 1,
    children: captionBlocks
  };

  const harness = createSandboxHarness({
    pathname: '/abc-defg-hij',
    title: 'Meet - abc-defg-hij',
    requests
  });
  t.after(() => harness.cleanup());

  let fakeWallClock = new Date(2026, 10, 12, 10, 0, 5).getTime();
  harness.sandbox.Date = class extends Date {
    constructor(...args) {
      if (args.length === 0) super(fakeWallClock);
      else super(...args);
    }
    static now() {
      return fakeWallClock;
    }
  };
  harness.sandbox.Node = { ELEMENT_NODE: 1 };
  harness.sandbox.MutationObserver = class {
    constructor(cb) { this._cb = cb; }
    observe(target) {
      if (target === captionRegion) observerCb = this._cb;
    }
    disconnect() {}
  };

  harness.bySelector.set(
    '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]',
    [makeElement({ tagName: 'BUTTON', attributes: { 'aria-label': 'Leave call' } })]
  );
  harness.bySelector.set('[role="region"][aria-label*="caption" i]', [captionRegion]);

  await harness.tickInterval();
  assert.ok(observerCb, 'expected caption MutationObserver to attach');

  const liveTextNode = { textContent: 'Starting a long utterance.' };
  const liveBlock = {
    tagName: 'DIV',
    nodeType: 1,
    classList: { contains: () => false },
    querySelector(sel) {
      if (sel.includes('.KcIKyf')) return { textContent: 'Alex Rivera' };
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('.ygicle')) return [liveTextNode];
      return [];
    },
    cloneNode() {
      return { textContent: liveTextNode.textContent, querySelectorAll: () => [] };
    }
  };
  captionBlocks.push(liveBlock);
  observerCb();

  const panel = harness.mockDocument.querySelector('meet-transcript-panel-v5');
  assert.equal(panel._transcript.length, 1);
  const initialTimestamp = panel._transcript[0].timestamp;
  const initialStartMs = panel._transcript[0].startMs;
  assert.equal(initialStartMs, fakeWallClock);

  // Advance wall clock by 25 seconds and mutate the same caption block + append same-speaker extension
  fakeWallClock += 25_000;
  liveTextNode.textContent = 'Starting a long utterance that continues for twenty-five seconds.';
  observerCb();

  assert.equal(panel._transcript.length, 1);
  assert.equal(panel._transcript[0].startMs, initialStartMs);
  assert.equal(panel._transcript[0].endMs, initialStartMs + 25_000);
  assert.equal(panel._transcript[0].timestamp, initialTimestamp);

  fakeWallClock += 10_000;
  captionBlocks.push(
    makeCaptionBlock(
      'Alex Rivera',
      'Starting a long utterance that continues for twenty-five seconds. Plus one more clause.'
    )
  );
  observerCb();

  assert.equal(panel._transcript.length, 1);
  assert.equal(panel._transcript[0].startMs, initialStartMs);
  assert.equal(panel._transcript[0].endMs, initialStartMs + 35_000);
  assert.equal(panel._transcript[0].timestamp, initialTimestamp);
});
