// ==UserScript==
// @name         Google Meet Auto-Captions & Transcript Recorder
// @namespace    https://github.com/cye/meet-transcript
// @version      1.7.0
// @description  Encapsulated Web Component with IndexedDB session persistence, history browser, batch pruning, split-resilient caption streaming, and local Obsidian meet-sink sync.
// @author       cye
// @match        https://meet.google.com/*
// @grant        GM_xmlhttpRequest
// @grant        unsafeWindow
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// ==/UserScript==

/* global GM_xmlhttpRequest, unsafeWindow, GM */

(function () {
  'use strict';

  const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) ? GM_info.script.version : '1.7.0';
  const TAG_NAME = 'meet-transcript-panel-v5';
  const SESSION_INACTIVITY_LIMIT_MS = 30 * 60 * 1000; // 30 minutes of inactivity since last update
  const SINK_CONFIG_STORAGE_KEY = 'meet_sink_config_v1';
  const HUD_POS_STORAGE_KEY = 'meet_hud_position_v1';
  const HUD_EDGE_MARGIN = 8;
  const SINK_DEFAULT_URL = 'http://127.0.0.1:27182';
  const SINK_REQUEST_TIMEOUT_MS = 4000;
  const SINK_LIVE_DEBOUNCE_MS = 2000;
  const SINK_HEARTBEAT_INTERVAL_MS = 30000;

  // --- Trusted Types Helper (Google Meet CSP & Userscript Sandbox Compliance) ---
  const ttPolicy = (function () {
    const win = typeof window !== 'undefined' ? window : null;
    const pageWin = (typeof unsafeWindow !== 'undefined' && unsafeWindow) ? unsafeWindow : win;

    function createFromTT(tt, host) {
      if (!tt) return null;
      if (host && host.__meet_transcript_tt_policy) {
        return host.__meet_transcript_tt_policy;
      }
      try {
        const p = tt.createPolicy('meet-transcript-policy-v' + Math.random().toString(36).slice(2), {
          createHTML: (s) => s
        });
        if (host) {
          try { host.__meet_transcript_tt_policy = p; } catch {}
        }
        return p;
      } catch {
        try {
          if (tt.defaultPolicy) {
            return tt.defaultPolicy;
          }
          return tt.createPolicy('default', {
            createHTML: (s) => s
          });
        } catch {
          return null;
        }
      }
    }

    const pageTT = pageWin && pageWin.trustedTypes;
    const winTT = win && win.trustedTypes;
    return createFromTT(pageTT, pageWin) || (winTT && winTT !== pageTT ? createFromTT(winTT, win) : null);
  })();

  function safeSetHTML(element, htmlString) {
    if (ttPolicy) {
      try {
        element.innerHTML = ttPolicy.createHTML(htmlString);
        return;
      } catch (e) {
        console.warn('[MeetTranscript] ttPolicy.createHTML failed:', e);
      }
    }
    try {
      element.innerHTML = htmlString;
    } catch (e) {
      console.warn('[MeetTranscript] element.innerHTML assignment blocked by CSP:', e);
    }
  }

  // --- Normalization & Overlap Utilities ---
  function normalizeText(text) {
    if (!text) return '';
    return text.replace(/\s+/g, ' ').trim();
  }

  // Detects and strips boundary word stutter/overlaps across consecutive blocks
  function stripBoundaryOverlap(prevText, nextText) {
    if (!prevText || !nextText) return nextText;
    const prevWords = prevText.trim().split(/\s+/);
    const nextWords = nextText.trim().split(/\s+/);

    const maxOverlap = Math.min(prevWords.length, nextWords.length, 6);
    for (let len = maxOverlap; len >= 2; len--) {
      const prevSuffix = prevWords.slice(-len).map(w => w.toLowerCase().replace(/[^a-z0-9]/g, '')).join(' ');
      const nextPrefix = nextWords.slice(0, len).map(w => w.toLowerCase().replace(/[^a-z0-9]/g, '')).join(' ');
      if (prevSuffix && prevSuffix === nextPrefix) {
        const remaining = nextWords.slice(len).join(' ');
        return remaining || '';
      }
    }
    return nextText;
  }

  function getTimestampString(date = new Date()) {
    return date.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function getDateString(date = new Date()) {
    return date.toISOString().split('T')[0];
  }

  function formatDateTime(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    if (isNaN(d.getTime())) return '';
    try {
      return `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
    } catch {
      return '';
    }
  }

  // --- Title, Meeting Code & Call-State Utilities ---
  const STATIC_MEET_UI_TITLES = new Set([
    'ready to join?',
    'ready to join',
    'asking to be let in',
    'asking to be let in...',
    'asking to join',
    'asking to join...',
    "what's your name?",
    "what's your name",
    'video calls and meetings for everyone',
    'google meet',
    'meet',
    'you left the meeting',
    "you've left the call",
    'you have left the call',
    'return to home screen',
    'camera is off',
    'camera is starting',
    'no one else is here',
    'waiting for host',
    'waiting for the host',
    'meeting details'
  ]);

  const INVALID_MEETING_CODES = new Set([
    'landing',
    'new',
    'meet-call',
    'about',
    'calling',
    'call',
    'calls',
    'home',
    'index',
    'index.html',
    'error',
    'notfound',
    'lookup',
    'help',
    'support',
    'privacy',
    'terms',
    'settings',
    'get-app',
    '_meet',
    'u'
  ]);

  function isStaticMeetUiTitle(title) {
    if (!title) return false;
    const normalized = String(title)
      .replace(/\u2026/g, '...')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
    if (!normalized) return false;
    if (STATIC_MEET_UI_TITLES.has(normalized)) return true;
    const withoutEllipsis = normalized.replace(/\.{3,}$/, '').trim();
    if (STATIC_MEET_UI_TITLES.has(withoutEllipsis)) return true;
    // Handle Google Meet DOM wrappers that concatenate heading + hidden tooltip text (e.g. "Ready to join?Ready to join?")
    for (const phrase of STATIC_MEET_UI_TITLES) {
      if (normalized.startsWith(phrase) && normalized.split(phrase).join('').replace(/[.\s]+/g, '') === '') {
        return true;
      }
    }
    return false;
  }

  function cleanMeetingTitle(rawTitle, meetingCode) {
    if (!rawTitle) return '';
    let clean = String(rawTitle).replace(/\s+/g, ' ').trim();
    // Strip common Google Meet prefixes & suffixes:
    // "Meet - Design Retrospective" -> "Design Retrospective"
    // "Google Meet - Design Retrospective" -> "Design Retrospective"
    // "Design Retrospective - Google Meet" -> "Design Retrospective"
    clean = clean.replace(/^Google Meet\s*[-–—:]?\s*/i, '');
    clean = clean.replace(/^Meet\s*[-–—:]\s*/i, '');
    clean = clean.replace(/\s*[-–—:]\s*Google Meet$/i, '');
    clean = clean.replace(/\s*[-–—:]\s*Meet$/i, '');
    clean = clean.trim();

    const lower = clean.toLowerCase();
    const code = (meetingCode || '').toLowerCase().trim();
    if (
      !clean ||
      lower === 'google meet' ||
      lower === 'meet' ||
      (code && (lower === code || lower.split(code).join('').replace(/\s+/g, '') === ''))
    ) {
      return '';
    }
    return clean;
  }

  function isValidMeetingCode(code) {
    if (typeof code !== 'string') return false;
    const trimmed = code.trim();
    if (!trimmed) return false;
    if (trimmed.includes('/') || trimmed.includes('\\')) return false;
    const lower = trimmed.toLowerCase();
    if (INVALID_MEETING_CODES.has(lower)) return false;
    if (/^[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(lower)) return true;
    return /^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$/i.test(trimmed);
  }

  function getMeetingCode(pathname) {
    const hasExplicitPath = typeof pathname === 'string';
    const rawPath = hasExplicitPath
      ? pathname
      : ((typeof window !== 'undefined' && window.location && window.location.pathname) ? window.location.pathname : '');
    const cleanPath = rawPath.replace(/^\/+/, '').replace(/\/+$/, '').split('?')[0].split('#')[0];

    if (cleanPath) {
      // 1. Standard Google Meet 3-4-3 room code (handles /u/0/abc-defg-hij as well as /abc-defg-hij)
      const standardMatch = cleanPath.match(/\b([a-z]{3}-[a-z]{4}-[a-z]{3})\b/i);
      if (standardMatch) {
        return standardMatch[1].toLowerCase();
      }

      // 2. Nickname lookup path: /lookup/room-nickname
      const lookupMatch = cleanPath.match(/^lookup\/([^/]+)/i);
      if (lookupMatch) {
        const nick = lookupMatch[1].toLowerCase().trim();
        if (nick && !INVALID_MEETING_CODES.has(nick)) {
          return nick;
        }
      }

      return cleanPath;
    }

    // 3. DOM fallback if URL pathname was not explicitly provided and did not yield a code
    if (!hasExplicitPath && typeof document !== 'undefined' && typeof document.querySelector === 'function') {
      const domCodeEl = document.querySelector('[data-meeting-code], [data-call-id], [data-unresolved-meeting-id]');
      if (domCodeEl) {
        const domCode = domCodeEl.getAttribute('data-meeting-code') ||
                        domCodeEl.getAttribute('data-call-id') ||
                        domCodeEl.getAttribute('data-unresolved-meeting-id');
        if (domCode) {
          const match = domCode.match(/\b([a-z]{3}-[a-z]{4}-[a-z]{3})\b/i);
          if (match) return match[1].toLowerCase();
        }
      }
    }

    return '';
  }

  function queryAllElements(rootDoc, selector) {
    if (!rootDoc) return [];
    if (typeof rootDoc.querySelectorAll === 'function') {
      return Array.from(rootDoc.querySelectorAll(selector) || []);
    }
    if (typeof rootDoc.querySelector === 'function') {
      const single = rootDoc.querySelector(selector);
      return single ? [single] : [];
    }
    return [];
  }

  function getCleanElementText(el) {
    if (!el) return '';
    if (typeof el.cloneNode === 'function') {
      try {
        const clone = el.cloneNode(true);
        if (clone && typeof clone.querySelectorAll === 'function') {
          clone.querySelectorAll('[role="tooltip"]').forEach(t => t.remove());
          return clone.textContent || '';
        }
      } catch {}
    }
    return el.textContent || '';
  }

  function resolveMeetingTitle(meetingCode, rootDoc = (typeof document !== 'undefined' ? document : null)) {
    const code = meetingCode || getMeetingCode();
    if (!rootDoc) return '';

    // 1. Explicit [data-meeting-title] attribute first, then element text
    const dataTitleEls = queryAllElements(rootDoc, '[data-meeting-title]');
    for (const el of dataTitleEls) {
      const attrVal = typeof el.getAttribute === 'function' ? el.getAttribute('data-meeting-title') : '';
      const fromAttr = cleanMeetingTitle(attrVal, code);
      if (fromAttr && !isStaticMeetUiTitle(fromAttr)) return fromAttr;
      const fromText = cleanMeetingTitle(getCleanElementText(el), code);
      if (fromText && !isStaticMeetUiTitle(fromText)) return fromText;
    }

    // 2. In-call title elements (.u6vdEc, [jsname="NeC6gb"])
    for (const sel of ['.u6vdEc', '[jsname="NeC6gb"]']) {
      const els = queryAllElements(rootDoc, sel);
      for (const el of els) {
        const domText = cleanMeetingTitle(getCleanElementText(el), code);
        if (domText && !isStaticMeetUiTitle(domText)) return domText;
      }
    }

    // 3. Pre-join greenroom heading ([jsname="r4nke"], [role="heading"][aria-level="1"], h1)
    for (const sel of ['[jsname="r4nke"]', '[role="heading"][aria-level="1"]', 'h1']) {
      const els = queryAllElements(rootDoc, sel);
      for (const el of els) {
        const headingText = cleanMeetingTitle(getCleanElementText(el), code);
        if (headingText && !isStaticMeetUiTitle(headingText)) return headingText;
      }
    }

    // 4. document.title fallback
    if (rootDoc.title) {
      const docText = cleanMeetingTitle(rootDoc.title, code);
      if (docText && !isStaticMeetUiTitle(docText)) return docText;
    }

    return '';
  }

  function getBestSessionTitle(meetingCode, candidateTitle) {
    const resolved = resolveMeetingTitle(meetingCode);
    if (resolved) return resolved;
    const cleanedCandidate = cleanMeetingTitle(candidateTitle, meetingCode);
    if (cleanedCandidate && !isStaticMeetUiTitle(cleanedCandidate)) return cleanedCandidate;
    return isValidMeetingCode(meetingCode) ? meetingCode : 'Google Meet';
  }

  function isPostCallScreen(rootDoc = (typeof document !== 'undefined' ? document : null)) {
    if (!rootDoc) return false;
    const buttons = queryAllElements(rootDoc, 'button, [role="button"]');
    for (const btn of buttons) {
      const attrLabel = typeof btn.getAttribute === 'function' ? btn.getAttribute('aria-label') : '';
      const label = (attrLabel || btn.textContent || '').trim().toLowerCase();
      if (label === 'rejoin' || label === 'return to home screen') {
        return true;
      }
    }
    const headings = queryAllElements(rootDoc, 'h1, [role="heading"]');
    for (const h of headings) {
      const text = (h.textContent || '').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim().toLowerCase();
      if (text === 'you left the meeting' || text === "you've left the call" || text === 'you have left the call') {
        return true;
      }
    }
    return false;
  }

  function isCurrentlyInCall(rootDoc = (typeof document !== 'undefined' ? document : null)) {
    if (!rootDoc || typeof rootDoc.querySelector !== 'function') return false;
    if (isPostCallScreen(rootDoc)) return false;
    return !!rootDoc.querySelector(
      '[aria-label*="Leave call" i], [aria-label*="call controls" i], [role="toolbar"] button[aria-label*="caption" i]'
    );
  }

  function getPageMeetingState(rootDoc = (typeof document !== 'undefined' ? document : null), meetingCode) {
    const code = meetingCode !== undefined ? meetingCode : getMeetingCode();
    if (meetingCode !== undefined || typeof window !== 'undefined') {
      if (!isValidMeetingCode(code)) return 'home';
    }
    if (!rootDoc) return 'waiting_room';
    if (isPostCallScreen(rootDoc)) return 'left_meeting';
    if (isCurrentlyInCall(rootDoc)) return 'in_meeting';
    return 'waiting_room';
  }

  function getExportFilename(session, ext) {
    const code = session?.meetingCode || 'meet-call';
    const rawTitle = session?.title || '';
    const cleaned = cleanMeetingTitle(rawTitle, code);
    const cleanTitle = (cleaned && !isStaticMeetUiTitle(cleaned)) ? cleaned : '';
    const dateStr = session?.startTime ? getDateString(new Date(session.startTime)) : getDateString();

    if (cleanTitle) {
      // Sanitize filename: replace invalid chars with hyphen and coalesce multiple hyphens
      const safeTitle = cleanTitle
        .replace(/[/\\?%*:|"<>#~&`$!=+@{}[\];]/g, '-')
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '');
      return `${safeTitle}_${code}_${dateStr}.${ext}`;
    }
    return `${code}_transcript_${dateStr}.${ext}`;
  }

  // ==========================================
  // IndexedDB Storage Layer (MeetDB)
  // ==========================================
  const MeetDB = {
    DB_NAME: 'MeetTranscriptDB',
    DB_VERSION: 1,
    STORE_NAME: 'sessions',
    _dbPromise: null,

    async getDB() {
      if (this._dbPromise) return this._dbPromise;
      this._dbPromise = new Promise((resolve, reject) => {
        const idb = (typeof window !== 'undefined' && window.indexedDB) || (typeof indexedDB !== 'undefined' ? indexedDB : null);
        if (!idb) {
          this._dbPromise = null;
          return reject(new Error('IndexedDB not supported'));
        }
        const req = idb.open(this.DB_NAME, this.DB_VERSION);
        req.onupgradeneeded = (e) => {
          const db = e.target.result;
          if (!db.objectStoreNames.contains(this.STORE_NAME)) {
            const store = db.createObjectStore(this.STORE_NAME, { keyPath: 'id' });
            store.createIndex('meetingCode', 'meetingCode', { unique: false });
            store.createIndex('startTime', 'startTime', { unique: false });
            store.createIndex('lastUpdated', 'lastUpdated', { unique: false });
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => {
          this._dbPromise = null;
          reject(req.error || new Error('Failed to open IndexedDB'));
        };
        req.onblocked = () => {
          this._dbPromise = null;
          reject(new Error('IndexedDB open blocked'));
        };
      });
      return this._dbPromise;
    },

    async saveSession(session) {
      try {
        const db = await this.getDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.put(session);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] saveSession failed:', err);
      }
    },

    async updateSessionTitle(id, title, { bumpUpdated = true } = {}) {
      if (!id || !title) return;
      try {
        const db = await this.getDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.get(id);
          req.onsuccess = () => {
            const session = req.result;
            if (session) {
              if (session.title !== title) {
                session.title = title;
                if (bumpUpdated) {
                  session.lastUpdated = Math.max(session.lastUpdated || 0, Date.now());
                }
              }
              const putReq = store.put(session);
              putReq.onsuccess = () => resolve(session);
              putReq.onerror = () => reject(putReq.error);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] updateSessionTitle error:', err);
      }
    },

    async markSessionSynced(id, syncedUpdatedAt, noteRelPath = '') {
      if (!id) return;
      try {
        const db = await this.getDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.get(id);
          req.onsuccess = () => {
            const session = req.result;
            if (session) {
              session.syncedUpdatedAt = Math.max(session.syncedUpdatedAt || 0, syncedUpdatedAt || 0);
              if (noteRelPath) {
                session.noteRelPath = noteRelPath;
              }
              const putReq = store.put(session);
              putReq.onsuccess = () => resolve(session);
              putReq.onerror = () => reject(putReq.error);
            } else {
              resolve(null);
            }
          };
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] markSessionSynced error:', err);
      }
    },

    async getSession(id) {
      try {
        const db = await this.getDB();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readonly');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.get(id);
          req.onsuccess = () => resolve(req.result || null);
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] getSession error:', err);
        return null;
      }
    },

    async getLatestSessionForCode(meetingCode) {
      try {
        const db = await this.getDB();
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readonly');
          const store = tx.objectStore(this.STORE_NAME);
          const index = store.index('meetingCode');
          const req = index.getAll(meetingCode);
          req.onsuccess = () => {
            const sessions = req.result || [];
            if (!sessions.length) return resolve(null);
            sessions.sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));
            resolve(sessions[0]);
          };
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] getLatestSessionForCode error:', err);
        return null;
      }
    },

    async _getAllRawSessions() {
      let sessions = [];
      try {
        const db = await this.getDB();
        sessions = await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readonly');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.getAll();
          req.onsuccess = () => resolve(req.result || []);
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] listSessions failed:', err);
        sessions = [];
      }

      // Filter out empty ghost sessions (0 utterances) and sort descending by lastUpdated
      const validSessions = sessions.filter(s => {
        const count = s.utterances ? s.utterances.length : (s.utteranceCount || 0);
        return count > 0;
      });

      validSessions.sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));
      return validSessions;
    },

    async listFullSessions() {
      return await this._getAllRawSessions();
    },

    async listSessions() {
      const validSessions = await this._getAllRawSessions();

      return validSessions.map(s => {
        const utterances = s.utterances || [];
        let preview = '';
        if (utterances.length > 0) {
          const first = utterances[0];
          const text = (first && typeof first.text === 'string') ? first.text : '';
          const speaker = (first && first.speaker) ? String(first.speaker) : 'Speaker';
          const textPreview = text.length > 80 ? `${text.substring(0, 80)}…` : text;
          preview = text ? `${speaker}: "${textPreview}"` : '';
        }
        return {
          id: s.id,
          meetingCode: s.meetingCode,
          title: s.title,
          startTime: s.startTime,
          lastUpdated: s.lastUpdated,
          syncedUpdatedAt: s.syncedUpdatedAt || 0,
          noteRelPath: s.noteRelPath || '',
          utteranceCount: utterances.length || (s.utteranceCount || 0),
          preview
        };
      });
    },

    async deleteSession(id) {
      try {
        const db = await this.getDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.delete(id);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] deleteSession error:', err);
      }
    },

    async deleteSessions(ids) {
      try {
        const db = await this.getDB();
        await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          for (const id of ids) {
            store.delete(id);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] deleteSessions error:', err);
      }
    },

    async migrateLegacyStorage() {
      let db = null;
      try {
        db = await this.getDB();
      } catch {
        return;
      }
      if (!db) return;

      // 1. Scan sessionStorage for any legacy gmeet_transcript_*
      try {
        if (typeof sessionStorage !== 'undefined') {
          const keys = [];
          for (let i = 0; i < sessionStorage.length; i++) {
            const key = sessionStorage.key(i);
            if (key && key.startsWith('gmeet_transcript_')) keys.push(key);
          }
          for (const key of keys) {
            const code = key.replace('gmeet_transcript_', '');
            const raw = sessionStorage.getItem(key);
            if (!raw) continue;
            const utterances = JSON.parse(raw);
            if (Array.isArray(utterances) && utterances.length > 0) {
              const legacyId = `legacy_session_${code}`;
              const existing = await this.getSession(legacyId);
              if (!existing) {
                await this.saveSession({
                  id: legacyId,
                  meetingCode: code,
                  title: `Google Meet (${code})`,
                  startTime: Date.now() - 3600000,
                  lastUpdated: Date.now() - 1800000,
                  utteranceCount: utterances.length,
                  utterances
                });
              }
            }
            sessionStorage.removeItem(key);
          }
        }
      } catch (e) {
        console.warn('[MeetTranscript] sessionStorage legacy scan failed:', e);
      }

      // 2. Migrate and remove any legacy localStorage gmeet_transcript_* or old meet_session_* snapshots
      try {
        if (typeof localStorage !== 'undefined') {
          const legacyKeys = [];
          const snapshotKeys = [];
          let hasIndex = false;
          for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (!key) continue;
            if (key.startsWith('gmeet_transcript_')) legacyKeys.push(key);
            else if (key === 'meet_session_index') hasIndex = true;
            else if (key.startsWith('meet_session_')) snapshotKeys.push(key);
          }

          for (const key of legacyKeys) {
            const code = key.replace('gmeet_transcript_', '');
            try {
              const utterances = JSON.parse(localStorage.getItem(key) || 'null');
              if (Array.isArray(utterances) && utterances.length > 0) {
                const legacyId = `legacy_local_${code}`;
                const existing = await this.getSession(legacyId);
                if (!existing) {
                  await this.saveSession({
                    id: legacyId,
                    meetingCode: code,
                    title: `Google Meet (${code})`,
                    startTime: Date.now() - 3600000,
                    lastUpdated: Date.now() - 1800000,
                    utteranceCount: utterances.length,
                    utterances
                  });
                }
              }
            } catch {}
            localStorage.removeItem(key);
          }

          for (const key of snapshotKeys) {
            try {
              const parsed = JSON.parse(localStorage.getItem(key) || 'null');
              if (parsed && parsed.id) {
                const existing = await this.getSession(parsed.id);
                const fallbackCount = parsed.utterances?.length || parsed.utteranceCount || 0;
                const existingCount = existing?.utterances?.length || existing?.utteranceCount || 0;
                if (!existing || fallbackCount > existingCount || (parsed.lastUpdated || 0) > (existing.lastUpdated || 0)) {
                  await this.saveSession(parsed);
                }
              }
            } catch {}
            localStorage.removeItem(key);
          }

          if (hasIndex) {
            localStorage.removeItem('meet_session_index');
          }
        }
      } catch (e) {
        console.warn('[MeetTranscript] localStorage legacy migration failed:', e);
      }
    }
  };

  // ==========================================
  // Sink Configuration Helpers
  // ==========================================
  function loadSinkConfig() {
    const defaults = {
      enabled: true,
      url: SINK_DEFAULT_URL,
      authToken: ''
    };
    try {
      if (typeof localStorage === 'undefined') return defaults;
      const raw = localStorage.getItem(SINK_CONFIG_STORAGE_KEY);
      if (!raw) return defaults;
      const parsed = JSON.parse(raw);
      const rawUrl = typeof parsed?.url === 'string' ? parsed.url.trim().replace(/\/+$/, '') : '';
      return {
        enabled: parsed?.enabled !== false,
        url: rawUrl || SINK_DEFAULT_URL,
        authToken: typeof parsed?.authToken === 'string' ? parsed.authToken.trim() : ''
      };
    } catch {
      return defaults;
    }
  }

  function saveSinkConfig(nextConfig) {
    const rawUrl = typeof nextConfig?.url === 'string' ? nextConfig.url.trim().replace(/\/+$/, '') : '';
    const sanitized = {
      enabled: nextConfig?.enabled !== false,
      url: rawUrl || SINK_DEFAULT_URL,
      authToken: typeof nextConfig?.authToken === 'string' ? nextConfig.authToken.trim() : ''
    };
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(SINK_CONFIG_STORAGE_KEY, JSON.stringify(sanitized));
      }
    } catch {}
    return sanitized;
  }

  function loadHudPosition() {
    try {
      if (typeof localStorage === 'undefined') return null;
      const raw = localStorage.getItem(HUD_POS_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (typeof parsed?.x === 'number' && Number.isFinite(parsed.x) && typeof parsed?.y === 'number' && Number.isFinite(parsed.y)) {
        return { x: Math.round(parsed.x), y: Math.round(parsed.y) };
      }
      return null;
    } catch {
      return null;
    }
  }

  function saveHudPosition(pos) {
    try {
      if (typeof localStorage === 'undefined') return;
      if (!pos) {
        localStorage.removeItem(HUD_POS_STORAGE_KEY);
        return;
      }
      localStorage.setItem(HUD_POS_STORAGE_KEY, JSON.stringify({ x: Math.round(pos.x), y: Math.round(pos.y) }));
    } catch {}
  }

  function supportsNativePopover() {
    return typeof HTMLElement !== 'undefined' && Object.hasOwn(HTMLElement.prototype, 'popover');
  }

  function supportsNativeInvokerCommands() {
    return typeof HTMLButtonElement !== 'undefined' && 'commandForElement' in HTMLButtonElement.prototype;
  }

  function supportsAnchorPositioning() {
    return typeof CSS !== 'undefined' && typeof CSS.supports === 'function' && CSS.supports('position-area', 'block-start');
  }

  // ==========================================
  // Panel Controller & Web Component (<meet-transcript-panel-v5>)
  // Works both as a registered Custom Element and via direct Shadow DOM attachment
  // (e.g. Violentmonkey isolated content world where window.customElements is null).
  // ==========================================
  const PanelControllerPrototype = {
    setCaptionsActive(active) {
      this._captionsActive = Boolean(active);
      this._updateStatusDisplay();
    },

    setMeetingCode(code) {
      this._meetingCode = code || '';
      this._updateStatusDisplay();
    },

    setMeetingState(stateName, code) {
      this._pageMeetingState = stateName || 'home';
      if (code !== undefined) {
        this._meetingCode = code || '';
      }
      this._updateStatusDisplay();
    },

    setSelfIdentity(identity, format, customName) {
      this._selfIdentity = identity || { name: '', email: '', avatar: '' };
      if (format) this._selfFormat = format;
      if (customName !== undefined) this._customSelfName = customName;
      const btn = this.shadowRoot?.getElementById('btn-self-identity');
      if (btn) {
        btn.textContent = this._getDisplaySelfName();
      }
    },

    _getDisplaySelfName() {
      if (this._customSelfName) return this._customSelfName;
      const id = this._selfIdentity || {};
      if (this._selfFormat === 'email') {
        return id.email || id.name || 'You';
      }
      return id.name || id.email || 'You';
    },

    _updateStatusDisplay() {
      const dot = this.shadowRoot?.getElementById('status-dot');
      const countEl = this.shadowRoot?.getElementById('entry-count');

      if (dot) {
        dot.className = 'status-dot';
        if (this._pageMeetingState === 'in_meeting') {
          if (!this._captionsActive) {
            dot.classList.add('off');
            dot.setAttribute('title', `Captions OFF (${this._meetingCode || 'in call'})`);
          } else {
            dot.setAttribute('title', `Captions ON (${this._meetingCode || 'in call'})`);
          }
        } else if (this._pageMeetingState === 'waiting_room') {
          dot.classList.add('waiting');
          dot.setAttribute('title', `Waiting room (${this._meetingCode || 'meet'}) - Ready to join`);
        } else if (this._pageMeetingState === 'left_meeting') {
          dot.classList.add('ended');
          dot.setAttribute('title', `Call ended (${this._meetingCode || 'meet'})`);
        } else {
          dot.classList.add('off');
          dot.setAttribute('title', 'Idle (no meeting)');
        }
      }

      if (countEl) {
        if (this._pageMeetingState === 'in_meeting') {
          countEl.textContent = `${this._transcript.length} line${this._transcript.length === 1 ? '' : 's'}`;
        } else if (this._pageMeetingState === 'waiting_room') {
          countEl.textContent = 'Waiting room';
        } else if (this._pageMeetingState === 'left_meeting') {
          countEl.textContent = 'Call ended';
        } else {
          countEl.textContent = 'Idle (no call)';
        }
      }
    },

    setSinkState(nextState = {}) {
      this._sinkState = { ...this._sinkState, ...nextState };
      const dot = this.shadowRoot?.getElementById('sink-status-dot');
      const noteBtn = this.shadowRoot?.getElementById('btn-open-note');
      const statusText = this.shadowRoot?.getElementById('sink-status-text');
      const notePathEl = this.shadowRoot?.getElementById('sink-note-path');

      const enabled = this._sinkState.enabled !== false;
      const reachable = this._sinkState.reachable;
      let dotClass = 'unknown';
      let label = 'Idle';
      if (!enabled && reachable !== true) {
        dotClass = 'disabled';
        label = 'Disabled';
      } else if (reachable === true) {
        dotClass = 'online';
        label = this._sinkState.syncing ? 'Syncing…' : 'Connected';
      } else if (reachable === false) {
        dotClass = 'offline';
        label = 'Offline';
      } else if (this._sinkState.syncing) {
        dotClass = 'unknown';
        label = 'Syncing…';
      }

      if (dot) {
        dot.className = `sink-dot ${dotClass}`;
      }
      if (noteBtn) {
        const statusDetail = reachable === true
          ? 'Open meeting note in Obsidian (meet-sink connected)'
          : (reachable === false
            ? 'Open meeting note in Obsidian (meet-sink offline)'
            : 'Open meeting note in Obsidian via meet-sink');
        noteBtn.setAttribute('title', statusDetail);
      }
      if (statusText) {
        statusText.textContent = label;
        statusText.className = `sink-status-text ${dotClass}`;
      }
      if (notePathEl) {
        notePathEl.textContent = this._sinkState.noteRelPath ? this._sinkState.noteRelPath : '';
        notePathEl.title = this._sinkState.noteRelPath || '';
      }
    },

    updateTranscript(entries, meetingCode) {
      this._transcript = Array.isArray(entries) ? entries : [];
      if (meetingCode !== undefined) {
        this._meetingCode = meetingCode || '';
      }
      this._updateStatusDisplay();
      const liveBadge = this.shadowRoot?.getElementById('live-tab-badge');
      if (liveBadge) {
        liveBadge.textContent = this._transcript.length;
      }
      if (this._isDrawerOpen && this._activeTab === 'live') {
        this.syncDrawerEntries();
      }
    },

    showToast(message) {
      const container = this.shadowRoot?.getElementById('toast-container');
      if (!container) return;

      const text = String(message || '');
      if (typeof document !== 'undefined' && typeof document.ariaNotify === 'function') {
        try {
          document.ariaNotify(text);
        } catch {}
      } else {
        const liveRegion = this.shadowRoot?.getElementById('sr-live-region');
        if (liveRegion) {
          liveRegion.textContent = '';
          liveRegion.textContent = text;
        }
      }

      if (supportsNativePopover() && typeof container.showPopover === 'function') {
        try {
          if (!container.matches?.(':popover-open')) {
            container.showPopover();
          }
        } catch {}
      }

      const toast = document.createElement('div');
      toast.className = 'hud-toast';
      toast.textContent = text;
      container.appendChild(toast);

      const dismiss = () => {
        if (toast.matches?.(':focus-within')) {
          setTimeout(dismiss, 1000);
          return;
        }
        toast.classList.add('is-leaving');
        setTimeout(() => {
          toast.remove();
          if (supportsNativePopover() && typeof container.hidePopover === 'function' && container.children?.length === 0) {
            try {
              if (container.matches?.(':popover-open')) {
                container.hidePopover();
              }
            } catch {}
          }
        }, 250);
      };

      setTimeout(dismiss, 2500);
    },

    setHudPosition(x, y, { persist = true } = {}) {
      const pill = this.shadowRoot?.querySelector?.('.hud-pill');
      const rect = typeof pill?.getBoundingClientRect === 'function'
        ? pill.getBoundingClientRect()
        : (typeof this.getBoundingClientRect === 'function' ? this.getBoundingClientRect() : null);
      const pillW = rect && rect.width > 0 ? rect.width : 420;
      const pillH = rect && rect.height > 0 ? rect.height : 42;
      const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440;
      const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 900;

      const maxX = Math.max(HUD_EDGE_MARGIN, vw - pillW - HUD_EDGE_MARGIN);
      const maxY = Math.max(HUD_EDGE_MARGIN, vh - pillH - HUD_EDGE_MARGIN);
      const clampedX = Math.round(Math.min(Math.max(HUD_EDGE_MARGIN, Number(x) || 0), maxX));
      const clampedY = Math.round(Math.min(Math.max(HUD_EDGE_MARGIN, Number(y) || 0), maxY));

      this._hudPosition = { x: clampedX, y: clampedY };
      if (this.style && typeof this.style.setProperty === 'function') {
        this.style.setProperty('--hud-x', `${clampedX}px`);
        this.style.setProperty('--hud-y', `${clampedY}px`);
      } else if (this.style) {
        this.style.left = `${clampedX}px`;
        this.style.top = `${clampedY}px`;
      }
      this.setAttribute('data-positioned', 'true');

      if (persist) {
        saveHudPosition(this._hudPosition);
      }
      if (!supportsAnchorPositioning() && this._isDrawerOpen) {
        this._syncFallbackDrawerPosition();
      }
      return this._hudPosition;
    },

    resetHudPosition() {
      this._hudPosition = null;
      if (this.style && typeof this.style.removeProperty === 'function') {
        this.style.removeProperty('--hud-x');
        this.style.removeProperty('--hud-y');
      }
      if (typeof this.removeAttribute === 'function') {
        this.removeAttribute('data-positioned');
      }
      saveHudPosition(null);
      if (!supportsAnchorPositioning() && this._isDrawerOpen) {
        this._syncFallbackDrawerPosition();
      }
    },

    clampHudPosition() {
      if (!this._hudPosition) return;
      this.setHudPosition(this._hudPosition.x, this._hudPosition.y, { persist: true });
    },

    _syncFallbackDrawerPosition() {
      const drawer = this.shadowRoot?.getElementById('drawer');
      const pill = this.shadowRoot?.querySelector?.('.hud-pill');
      if (!drawer || !pill || typeof pill.getBoundingClientRect !== 'function') return;

      const pillRect = pill.getBoundingClientRect();
      const vw = typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1440;
      const vh = typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 900;
      const drawerW = Math.min(500, vw - 32);
      const gap = 10;
      const spaceAbove = pillRect.top - gap - HUD_EDGE_MARGIN;
      const spaceBelow = vh - pillRect.bottom - gap - HUD_EDGE_MARGIN;
      const openBelow = spaceAbove < 280 && spaceBelow > spaceAbove;
      const maxH = Math.max(200, Math.min(520, openBelow ? spaceBelow : spaceAbove));

      let left = pillRect.left;
      if (left + drawerW > vw - HUD_EDGE_MARGIN) {
        left = Math.max(HUD_EDGE_MARGIN, pillRect.right - drawerW);
      }
      const top = openBelow
        ? Math.min(vh - maxH - HUD_EDGE_MARGIN, pillRect.bottom + gap)
        : Math.max(HUD_EDGE_MARGIN, pillRect.top - maxH - gap);

      drawer.style.left = `${Math.round(left)}px`;
      drawer.style.top = `${Math.round(top)}px`;
      drawer.style.bottom = 'auto';
      drawer.style.right = 'auto';
      drawer.style.height = `${Math.round(maxH)}px`;
    },

    _syncDrawerOpenState(isOpen, { restoreFocus = false } = {}) {
      const btnToggle = this.shadowRoot?.getElementById('btn-toggle-drawer');
      const drawer = this.shadowRoot?.getElementById('drawer');
      this._isDrawerOpen = Boolean(isOpen);

      if (btnToggle) {
        btnToggle.setAttribute('aria-expanded', String(this._isDrawerOpen));
        btnToggle.classList.toggle('active', this._isDrawerOpen);
      }
      if (drawer && !supportsNativePopover()) {
        drawer.classList.toggle('is-open', this._isDrawerOpen);
      }

      if (this._isDrawerOpen) {
        if (!supportsAnchorPositioning()) {
          this._syncFallbackDrawerPosition();
        }
        this.syncSinkConfigInputs();
        this.refreshHistory();
        if (this._activeTab === 'live') {
          this.syncDrawerEntries();
        }
      } else if (restoreFocus && typeof btnToggle?.focus === 'function') {
        btnToggle.focus();
      }
    },

    openDrawer() {
      const drawer = this.shadowRoot?.getElementById('drawer');
      if (!drawer) return;
      if (supportsNativePopover() && typeof drawer.showPopover === 'function') {
        try {
          if (!drawer.matches?.(':popover-open')) {
            drawer.showPopover();
          }
          return;
        } catch {}
      }
      this._syncDrawerOpenState(true);
    },

    closeDrawer({ restoreFocus = false } = {}) {
      const drawer = this.shadowRoot?.getElementById('drawer');
      if (!drawer) return;
      this._restoreFocusOnDrawerClose = restoreFocus;
      if (supportsNativePopover() && typeof drawer.hidePopover === 'function') {
        try {
          if (drawer.matches?.(':popover-open')) {
            drawer.hidePopover();
          }
          return;
        } catch {}
      }
      this._restoreFocusOnDrawerClose = false;
      this._syncDrawerOpenState(false, { restoreFocus });
    },

    toggleDrawer() {
      if (this._isDrawerOpen) {
        this.closeDrawer();
      } else {
        this.openDrawer();
      }
    },

    mount() {
      this.render();
      this.attachListeners();
      this._updateStatusDisplay();
      this.setSelfIdentity(this._selfIdentity, this._selfFormat, this._customSelfName);
      this.setSinkState(this._sinkState);
      this.syncSinkConfigInputs();
      this.refreshHistory();
      const savedPos = loadHudPosition();
      if (savedPos) {
        this.setHudPosition(savedPos.x, savedPos.y, { persist: false });
      }
      this.__meetTranscriptMounted = true;
    },

    syncSinkConfigInputs() {
      const cfg = loadSinkConfig();
      const chkEnabled = this.shadowRoot?.getElementById('chk-sink-enabled');
      const inputUrl = this.shadowRoot?.getElementById('input-sink-url');
      const inputToken = this.shadowRoot?.getElementById('input-sink-token');
      if (chkEnabled) chkEnabled.checked = cfg.enabled;
      if (inputUrl) inputUrl.value = cfg.url;
      if (inputToken) inputToken.value = cfg.authToken;
    },

    render() {
      const css = `
        @layer tokens, base, components, states;

        @layer tokens {
          :host {
            --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
            --surface-pill: rgb(32 33 36 / 0.94);
            --surface-panel: rgb(32 33 36 / 0.97);
            --surface-subtle: rgb(255 255 255 / 0.04);
            --surface-hover: rgb(255 255 255 / 0.08);
            --surface-btn: rgb(255 255 255 / 0.08);
            --surface-btn-hover: rgb(255 255 255 / 0.16);
            --border-subtle: rgb(255 255 255 / 0.1);
            --border-default: rgb(255 255 255 / 0.14);
            --border-strong: rgb(255 255 255 / 0.22);
            --text-primary: #f1f3f4;
            --text-body: #e8eaed;
            --text-secondary: #9aa0a6;
            --text-preview: #bdc1c6;
            --accent: #8ab4f8;
            --accent-solid: #1a73e8;
            --accent-solid-hover: #1557b0;
            --accent-soft: rgb(138 180 248 / 0.18);
            --accent-tint: rgb(138 180 248 / 0.07);
            --status-on: #34a853;
            --status-on-text: #81c995;
            --status-off: #ea4335;
            --status-waiting: #fbbc04;
            --status-ended: #9aa0a6;
            --danger-text: #f28b82;
            --danger-bg: rgb(234 67 53 / 0.15);
            --danger-bg-hover: rgb(234 67 53 / 0.26);
            --danger-border: rgb(234 67 53 / 0.38);
            --shadow-pill: 0 6px 20px rgb(0 0 0 / 0.42);
            --shadow-panel: 0 14px 36px rgb(0 0 0 / 0.56);
            --shadow-toast: 0 6px 18px rgb(0 0 0 / 0.38);
            --radius-pill: 999px;
            --radius-panel: 16px;
            --radius-card: 10px;
            --radius-btn: 14px;
            --radius-input: 8px;
          }
        }

        @layer base {
          :host {
            position: fixed;
            left: 20px;
            bottom: 84px;
            z-index: 100000;
            color-scheme: dark;
            accent-color: var(--accent);
            font-family: var(--font-sans);
            font-size: 13px;
            line-height: 1.4;
            color: var(--text-primary);
            -webkit-font-smoothing: antialiased;
          }

          :host([data-positioned="true"]) {
            left: var(--hud-x);
            top: var(--hud-y);
            right: auto;
            bottom: auto;
          }

          ::selection {
            background: rgb(138 180 248 / 0.32);
            color: #ffffff;
          }

          :where(button, input, [tabindex]):focus-visible {
            outline: 2px solid var(--accent);
            outline-offset: 2px;
          }

          .sr-only {
            position: fixed;
            inline-size: 1px;
            block-size: 1px;
            padding: 0;
            margin: -1px;
            overflow: clip;
            clip-path: inset(50%);
            white-space: nowrap;
            border: 0;
          }
        }

        @layer components {
          .hud-pill {
            anchor-name: --meet-hud-pill;
            display: inline-flex;
            align-items: safe center;
            gap: 8px;
            background: var(--surface-pill);
            backdrop-filter: blur(12px);
            -webkit-backdrop-filter: blur(12px);
            padding-block: 6px;
            padding-inline: 8px 12px;
            border-radius: var(--radius-pill);
            border: 1px solid var(--border-default);
            box-shadow: var(--shadow-pill);
            user-select: none;
            transition: border-color 150ms ease, box-shadow 150ms ease;

            &:hover {
              border-color: var(--border-strong);
            }

            &.is-dragging {
              border-color: var(--accent);
              box-shadow: 0 10px 28px rgb(0 0 0 / 0.58);
            }
          }

          .hud-gripper {
            display: inline-flex;
            align-items: center;
            justify-content: center;
            padding-block: 4px;
            padding-inline: 4px;
            margin-inline-end: -2px;
            border: 0;
            border-radius: 8px;
            background: transparent;
            color: var(--text-secondary);
            cursor: grab;
            touch-action: none;
            flex-shrink: 0;
            transition: color 150ms ease, background-color 150ms ease;

            &:hover {
              color: var(--text-primary);
              background: var(--surface-hover);
            }

            &:active {
              cursor: grabbing;
              color: var(--accent);
            }

            & svg {
              display: block;
            }
          }

          .hud-pill.is-dragging .hud-gripper {
            cursor: grabbing;
            color: var(--accent);
          }

          .status-dot {
            inline-size: 8px;
            block-size: 8px;
            border-radius: 50%;
            background-color: var(--status-on);
            box-shadow: 0 0 8px rgb(52 168 83 / 0.8);
            transition: background-color 250ms ease, box-shadow 250ms ease;
            flex-shrink: 0;

            &.off {
              background-color: var(--status-off);
              box-shadow: 0 0 8px rgb(234 67 53 / 0.8);
            }

            &.waiting {
              background-color: var(--status-waiting);
              box-shadow: 0 0 8px rgb(251 188 4 / 0.8);
            }

            &.ended {
              background-color: var(--status-ended);
              box-shadow: none;
            }
          }

          .sink-dot {
            inline-size: 6px;
            block-size: 6px;
            border-radius: 50%;
            background-color: var(--text-secondary);
            display: inline-block;
            flex-shrink: 0;
            transition: background-color 250ms ease, box-shadow 250ms ease;

            &.online {
              background-color: var(--status-on);
              box-shadow: 0 0 6px rgb(52 168 83 / 0.8);
            }

            &.offline {
              background-color: var(--status-off);
              box-shadow: 0 0 6px rgb(234 67 53 / 0.7);
            }

            &.disabled {
              background-color: #5f6368;
            }
          }

          .entry-count {
            font-weight: 500;
            color: var(--text-body);
            min-inline-size: 60px;
            font-variant-numeric: tabular-nums;
          }

          .hud-btn {
            background: var(--surface-btn);
            color: var(--text-body);
            border: 1px solid rgb(255 255 255 / 0.12);
            border-radius: var(--radius-btn);
            padding-block: 4px;
            padding-inline: 10px;
            font: inherit;
            font-size: 12px;
            font-weight: 500;
            line-height: 1.3;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 5px;
            white-space: nowrap;
            transition: background-color 150ms ease, border-color 150ms ease, color 150ms ease, scale 120ms ease;

            &:hover:not(:disabled) {
              background: var(--surface-btn-hover);
              border-color: var(--border-strong);
            }

            @media (prefers-reduced-motion: no-preference) {
              &:active:not(:disabled) {
                scale: 0.97;
              }
            }

            &.compact {
              font-size: 11px;
              padding-block: 3px;
              padding-inline: 7px;
            }

            &.primary {
              background: var(--accent-solid);
              border-color: var(--accent-solid);
              color: #ffffff;

              &:hover:not(:disabled) {
                background: var(--accent-solid-hover);
                border-color: var(--accent-solid-hover);
              }
            }

            &.active {
              background: var(--accent-soft);
              border-color: rgb(138 180 248 / 0.5);
              color: var(--accent);
            }

            &.danger {
              background: var(--danger-bg);
              border-color: var(--danger-border);
              color: var(--danger-text);

              &:hover:not(:disabled) {
                background: var(--danger-bg-hover);
                border-color: rgb(234 67 53 / 0.6);
              }
            }

            &:disabled {
              opacity: 0.4;
              cursor: not-allowed;
            }
          }

          /* Top-layer anchored View Panel */
          .drawer {
            box-sizing: border-box;
            inline-size: min(500px, calc(100dvi - 32px));
            block-size: min(520px, calc(100dvb - 110px));
            min-block-size: min(260px, calc(100dvb - 96px));
            background: var(--surface-panel);
            backdrop-filter: blur(16px);
            -webkit-backdrop-filter: blur(16px);
            border: 1px solid var(--border-default);
            border-radius: var(--radius-panel);
            corner-shape: squircle;
            box-shadow: var(--shadow-panel);
            color: var(--text-primary);
            padding: 0;
            flex-direction: column;
            overflow: clip;
            user-select: text;
            opacity: 0;
            transition-property: opacity, transform, display, overlay;
            transition-duration: 180ms;
            transition-timing-function: ease-out;
            transition-behavior: allow-discrete;

            @media (prefers-reduced-motion: no-preference) {
              transform: scale(0.97);
            }

            @media (prefers-reduced-motion: reduce) {
              transition-duration: 80ms;
            }
          }

          .drawer:is(:popover-open, .is-open) {
            display: flex;
            opacity: 1;

            @starting-style {
              opacity: 0;
            }

            @media (prefers-reduced-motion: no-preference) {
              transform: scale(1);
              transition-timing-function: linear(0, 0.48 18%, 1.04 42%, 0.99 68%, 1);

              @starting-style {
                transform: scale(0.97);
              }
            }
          }

          @supports not selector(:popover-open) {
            .drawer:not(.is-open) {
              display: none;
            }
          }

          @supports (position-area: block-start) {
            .drawer {
              position-anchor: --meet-hud-pill;
              position-area: block-start span-inline-end;
              position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
              position-try-order: most-block-size;
              inset: auto;
              margin: 0;
              margin-block: 10px;
              max-block-size: min(520px, calc(100% - 20px));
              block-size: min(520px, calc(100% - 20px));
            }
          }

          @supports not (position-area: block-start) {
            .drawer {
              position: fixed;
              inset: auto auto 132px 20px;
              margin: 0;
            }
          }

          .drawer-header {
            display: flex;
            align-items: safe center;
            justify-content: space-between;
            gap: 8px;
            padding-block: 10px;
            padding-inline: 14px;
            background: var(--surface-subtle);
            border-block-end: 1px solid var(--border-subtle);
            font-weight: 600;
            font-size: 13px;
            user-select: none;
          }

          .drawer-tabs {
            display: flex;
            gap: 6px;
            flex-shrink: 0;
          }

          .tab-btn {
            background: transparent;
            border: 0;
            color: var(--text-secondary);
            padding-block: 4px;
            padding-inline: 8px;
            border-radius: 12px;
            font: inherit;
            font-size: 12px;
            font-weight: 600;
            cursor: pointer;
            display: inline-flex;
            align-items: center;
            gap: 6px;
            white-space: nowrap;
            flex-shrink: 0;
            transition: background-color 150ms ease, color 150ms ease;

            &:hover {
              color: var(--text-primary);
              background: var(--surface-hover);
            }

            &.active {
              background: rgb(255 255 255 / 0.12);
              color: #ffffff;
            }
          }

          .badge {
            background: rgb(255 255 255 / 0.15);
            padding-block: 1px;
            padding-inline: 6px;
            border-radius: 10px;
            font-size: 10px;
            font-variant-numeric: tabular-nums;
          }

          .drawer-header-actions {
            display: flex;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
          }

          .version-badge {
            font-size: 11px;
            color: var(--text-secondary);
            background: rgb(255 255 255 / 0.06);
            border: 1px solid var(--border-subtle);
            border-radius: 10px;
            padding-block: 2px;
            padding-inline: 7px;
            font-weight: 500;
            letter-spacing: 0.3px;
            user-select: none;
            font-variant-numeric: tabular-nums;
          }

          .hud-version-badge {
            font-size: 10px;
            padding-block: 1px;
            padding-inline: 6px;
          }

          .sink-settings {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding-block: 10px;
            padding-inline: 14px;
            background: var(--accent-tint);
            border-block-end: 1px solid var(--border-subtle);
            font-size: 11px;

            &.hidden {
              display: none;
            }
          }

          .sink-settings-row {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
          }

          .sink-checkbox-label,
          .select-all-label {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            cursor: pointer;
            color: var(--text-body);
            font-size: 11px;
            font-weight: 500;
          }

          .sink-status-text {
            font-size: 11px;
            font-weight: 600;
            color: var(--text-secondary);

            &.online {
              color: var(--status-on-text);
            }

            &.offline {
              color: var(--danger-text);
            }
          }

          .sink-settings-fields {
            display: flex;
            gap: 6px;
          }

          .sink-input,
          .history-search {
            flex: 1 1 auto;
            min-inline-size: 0;
            box-sizing: border-box;
            background: var(--surface-btn);
            border: 1px solid var(--border-default);
            border-radius: var(--radius-input);
            padding-block: 5px;
            padding-inline: 9px;
            color: var(--text-primary);
            font: inherit;
            font-size: 11px;
            transition: border-color 150ms ease, background-color 150ms ease;

            &::placeholder {
              color: var(--text-secondary);
            }

            &:focus {
              border-color: var(--accent);
            }
          }

          .history-search {
            inline-size: 100%;
            padding-block: 6px;
            padding-inline: 10px;
          }

          .sink-settings-actions {
            display: flex;
            align-items: center;
            gap: 6px;
          }

          .sink-note-path {
            margin-inline-start: auto;
            min-inline-size: 0;
            color: var(--text-secondary);
            font-size: 10px;
            overflow: clip;
            text-overflow: ellipsis;
            white-space: nowrap;
            max-inline-size: 200px;
          }

          .tab-panel {
            display: flex;
            flex-direction: column;
            flex: 1 1 auto;
            min-block-size: 0;
            overflow: clip;
          }

          .live-toolbar {
            display: flex;
            flex-wrap: wrap;
            justify-content: space-between;
            align-items: center;
            gap: 6px 10px;
            padding-block: 7px;
            padding-inline: 14px;
            background: rgb(255 255 255 / 0.02);
            border-block-end: 1px solid rgb(255 255 255 / 0.08);
          }

          .self-identity-group,
          .live-export-group {
            display: flex;
            align-items: center;
            gap: 6px;
            font-size: 11px;
            color: var(--text-secondary);
            flex-shrink: 0;
            white-space: nowrap;
          }

          .live-export-group {
            gap: 5px;
          }

          .self-identity-btn {
            color: var(--accent);
            max-inline-size: 190px;
            overflow: clip;
            text-overflow: ellipsis;
          }

          .drawer-body {
            flex: 1 1 auto;
            min-block-size: 0;
            overflow-y: auto;
            scrollbar-gutter: stable;
            overscroll-behavior: contain;
            scrollbar-color: rgb(255 255 255 / 0.28) transparent;
            padding-block: 12px;
            padding-inline: 14px;
            display: flex;
            flex-direction: column;
            gap: 10px;
            font-size: 13px;
            line-height: 1.45;
          }

          .entry-card {
            background: var(--surface-subtle);
            border: 1px solid rgb(255 255 255 / 0.06);
            padding-block: 9px;
            padding-inline: 12px;
            border-radius: var(--radius-card);
            corner-shape: squircle;
            border-inline-start: 3px solid var(--accent);
            transition: background-color 150ms ease;

            &:hover {
              background: rgb(255 255 255 / 0.07);
            }
          }

          .entry-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            margin-block-end: 5px;
            font-size: 11px;
            color: var(--text-secondary);
            font-variant-numeric: tabular-nums;
          }

          .entry-speaker-group {
            display: flex;
            align-items: center;
            gap: 6px;
            min-inline-size: 0;
          }

          .entry-avatar {
            display: block;
            inline-size: 18px;
            block-size: 18px;
            aspect-ratio: 1;
            border-radius: 50%;
            object-fit: cover;
            flex-shrink: 0;
          }

          .entry-speaker {
            font-weight: 600;
            color: var(--accent);
          }

          .entry-text {
            color: var(--text-body);
            overflow-wrap: anywhere;
          }

          .history-toolbar {
            display: flex;
            flex-direction: column;
            padding-block: 8px;
            padding-inline: 14px;
            background: rgb(255 255 255 / 0.02);
            border-block-end: 1px solid rgb(255 255 255 / 0.08);
            gap: 8px;
          }

          .history-toolbar-controls {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
          }

          .history-card {
            background: var(--surface-subtle);
            border: 1px solid rgb(255 255 255 / 0.08);
            border-radius: var(--radius-card);
            corner-shape: squircle;
            padding-block: 10px;
            padding-inline: 12px;
            display: flex;
            flex-direction: column;
            gap: 6px;
            transition: border-color 150ms ease, background-color 150ms ease;

            &:hover {
              border-color: rgb(255 255 255 / 0.16);
              background: rgb(255 255 255 / 0.06);
            }

            &:has(.session-chk:checked) {
              border-color: rgb(138 180 248 / 0.45);
              background: var(--accent-tint);
            }
          }

          .history-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            font-size: 12px;
            font-weight: 600;
          }

          .history-meta {
            font-size: 11px;
            color: var(--text-secondary);
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            font-variant-numeric: tabular-nums;
          }

          .history-preview {
            font-size: 11px;
            color: var(--text-preview);
            background: rgb(0 0 0 / 0.25);
            border-inline-start: 2px solid var(--accent);
            padding-block: 5px;
            padding-inline: 8px;
            border-radius: 0 4px 4px 0;
            overflow: clip;
            text-overflow: ellipsis;
            white-space: nowrap;
            cursor: pointer;

            &:hover {
              color: #ffffff;
              background: rgb(0 0 0 / 0.35);
            }
          }

          .history-actions,
          .inspect-bar-actions {
            display: flex;
            align-items: center;
            flex-wrap: wrap;
            flex-wrap: balance;
            gap: 6px;
          }

          .history-actions {
            margin-block-start: 4px;
          }

          .inspect-bar {
            display: flex;
            flex-direction: column;
            gap: 8px;
            padding-block: 10px;
            padding-inline: 14px;
            background: rgb(26 115 232 / 0.15);
            border-block-end: 1px solid rgb(26 115 232 / 0.3);
            font-size: 12px;
          }

          .inspect-bar-header {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 10px;
          }

          .inspect-title {
            font-weight: 600;
            color: var(--accent);
            min-inline-size: 0;
            overflow: clip;
            text-overflow: ellipsis;
            white-space: nowrap;
          }

          .empty-state {
            text-align: center;
            color: var(--text-secondary);
            margin-block: auto;
            padding-block: 40px;
            padding-inline: 10px;
          }

          .toast-container {
            background: transparent;
            border: 0;
            padding: 0;
            overflow: visible;
            display: flex;
            flex-direction: column;
            gap: 6px;
            pointer-events: none;
          }

          .toast-container:not(:popover-open):not(:has(.hud-toast)) {
            display: none;
          }

          @supports (position-area: block-start) {
            .toast-container {
              position-anchor: --meet-hud-pill;
              position-area: block-start span-inline-end;
              position-try-fallbacks: flip-block, flip-inline, flip-block flip-inline;
              inset: auto;
              margin: 0;
              margin-block: 10px;
            }
          }

          @supports not (position-area: block-start) {
            .toast-container {
              position: fixed;
              inset: auto auto 134px 20px;
              margin: 0;
              z-index: 100001;
            }
          }

          .hud-toast {
            background: var(--accent-solid);
            color: #ffffff;
            padding-block: 7px;
            padding-inline: 14px;
            border-radius: 8px;
            font-size: 12px;
            font-weight: 500;
            box-shadow: var(--shadow-toast);
            opacity: 1;
            transition: opacity 220ms ease, transform 220ms ease;

            @starting-style {
              opacity: 0;
            }

            @media (prefers-reduced-motion: no-preference) {
              @starting-style {
                transform: translateY(6px);
              }
            }

            &.is-leaving {
              opacity: 0;

              @media (prefers-reduced-motion: no-preference) {
                transform: translateY(6px);
              }
            }

            @media (prefers-reduced-motion: reduce) {
              transition-duration: 80ms;
            }
          }
        }
      `;

      const html = `
        <style>${css}</style>
        <div class="hud-pill">
          <button id="hud-gripper" type="button" class="hud-gripper" aria-label="Drag transcript toolbar (arrow keys move, double-click resets position)" title="Drag to reposition toolbar (double-click to reset)">
            <svg width="10" height="16" viewBox="0 0 10 16" fill="currentColor" aria-hidden="true">
              <circle cx="3" cy="3" r="1.25"></circle>
              <circle cx="7" cy="3" r="1.25"></circle>
              <circle cx="3" cy="8" r="1.25"></circle>
              <circle cx="7" cy="8" r="1.25"></circle>
              <circle cx="3" cy="13" r="1.25"></circle>
              <circle cx="7" cy="13" r="1.25"></circle>
            </svg>
          </button>
          <div id="status-dot" class="status-dot ${this._captionsActive ? '' : 'off'}" title="${this._captionsActive ? 'Captions ON' : 'Captions OFF'}"></div>
          <span id="entry-count" class="entry-count">${this._transcript.length} line${this._transcript.length === 1 ? '' : 's'}</span>
          <span class="version-badge hud-version-badge" title="Userscript version">v${SCRIPT_VERSION}</span>
          <button id="btn-toggle-drawer" type="button" class="hud-btn" commandfor="drawer" command="toggle-popover" aria-controls="drawer" aria-expanded="false" title="Open live transcript viewer">👁️ View</button>
          <button id="btn-open-note" type="button" class="hud-btn" title="Open meeting note in Obsidian via meet-sink"><span id="sink-status-dot" class="sink-dot unknown"></span>📝 Note</button>
          <button id="btn-copy-vtt" type="button" class="hud-btn primary" title="Copy WebVTT transcript for Anarlog import">📋 VTT</button>
          <button id="btn-download-vtt" type="button" class="hud-btn" title="Download WebVTT file for Anarlog import">📥 VTT</button>
          <button id="btn-copy-md" type="button" class="hud-btn" title="Copy Markdown formatted transcript">📋 MD</button>
          <button id="btn-download-md" type="button" class="hud-btn" title="Download Markdown file">📥 MD</button>
          <button id="btn-download-json" type="button" class="hud-btn" title="Download JSON file">📥 JSON</button>
        </div>

        <div id="drawer" class="drawer" popover="manual" role="region" aria-label="Meet transcript viewer">
          <div class="drawer-header">
            <div class="drawer-tabs" role="tablist" aria-label="Transcript views">
              <button id="tab-live" type="button" role="tab" aria-selected="${this._activeTab === 'live' ? 'true' : 'false'}" class="tab-btn ${this._activeTab === 'live' ? 'active' : ''}">
                🔴 Live Call <span id="live-tab-badge" class="badge">${this._transcript.length}</span>
              </button>
              <button id="tab-history" type="button" role="tab" aria-selected="${this._activeTab === 'history' ? 'true' : 'false'}" class="tab-btn ${this._activeTab === 'history' ? 'active' : ''}">
                📜 History <span id="history-tab-badge" class="badge">0</span>
              </button>
            </div>
            <div class="drawer-header-actions">
              <button id="btn-toggle-sink-settings" type="button" class="hud-btn compact ${this._sinkSettingsOpen ? 'active' : ''}" aria-controls="sink-settings-panel" aria-expanded="${this._sinkSettingsOpen ? 'true' : 'false'}" title="Configure local Obsidian meet-sink">⚙️ Sink</button>
              <span class="version-badge" title="Userscript version">v${SCRIPT_VERSION}</span>
              <button id="btn-close-drawer" type="button" class="hud-btn" commandfor="drawer" command="hide-popover" title="Close drawer">✕ Close</button>
            </div>
          </div>

          <div id="sink-settings-panel" class="sink-settings ${this._sinkSettingsOpen ? '' : 'hidden'}">
            <div class="sink-settings-row">
              <label class="sink-checkbox-label">
                <input type="checkbox" id="chk-sink-enabled" />
                <span>Auto-sync to Obsidian</span>
              </label>
              <span id="sink-status-text" class="sink-status-text">Idle</span>
            </div>
            <div class="sink-settings-fields">
              <input type="text" id="input-sink-url" class="sink-input" placeholder="http://127.0.0.1:27182" aria-label="Sink URL" />
              <input type="password" id="input-sink-token" class="sink-input" placeholder="Auth token (optional)" aria-label="Auth Token" />
            </div>
            <div class="sink-settings-actions">
              <button id="btn-sink-save" type="button" class="hud-btn compact primary">Save</button>
              <button id="btn-sink-sync-history" type="button" class="hud-btn compact">🔄 Sync History</button>
              <span id="sink-note-path" class="sink-note-path"></span>
            </div>
          </div>

          <div id="history-view-container" class="tab-panel" style="display: ${this._activeTab === 'history' ? 'flex' : 'none'};">
            <div class="history-toolbar">
              <input type="text" id="history-search" class="history-search" placeholder="🔍 Filter past transcripts by code or title..." aria-label="Filter past transcripts" />
              <div class="history-toolbar-controls">
                <label class="select-all-label">
                  <input type="checkbox" id="chk-select-all" />
                  <span>Select All</span>
                </label>
                <button id="btn-delete-selected" type="button" class="hud-btn danger" disabled title="Delete selected sessions">🗑️ Delete (0)</button>
              </div>
            </div>
            <div id="history-body" class="drawer-body"></div>
          </div>

          <div id="inspect-container" class="tab-panel" style="display: none;">
            <div class="inspect-bar">
              <div class="inspect-bar-header">
                <button id="btn-inspect-back" type="button" class="hud-btn">← Back to History</button>
                <span id="inspect-title" class="inspect-title">Past Session</span>
              </div>
              <div class="inspect-bar-actions">
                <button id="btn-inspect-copy-vtt" type="button" class="hud-btn primary" title="Copy WebVTT for Anarlog import">📋 VTT</button>
                <button id="btn-inspect-dl-vtt" type="button" class="hud-btn" title="Download WebVTT file for Anarlog">📥 VTT</button>
                <button id="btn-inspect-copy" type="button" class="hud-btn" title="Copy Markdown transcript">📋 MD</button>
                <button id="btn-inspect-dl" type="button" class="hud-btn" title="Download Markdown file">📥 MD</button>
                <button id="btn-inspect-dl-json" type="button" class="hud-btn" title="Download JSON file">📥 JSON</button>
              </div>
            </div>
            <div id="inspect-body" class="drawer-body"></div>
          </div>

          <div id="live-body-container" class="tab-panel" style="display: ${this._activeTab === 'live' ? 'flex' : 'none'};">
            <div class="live-toolbar">
              <div class="self-identity-group">
                <span>Speaking as:</span>
                <button id="btn-self-identity" type="button" class="hud-btn compact self-identity-btn" title="Click to toggle Name/Email, right-click to enter custom name">${this._getDisplaySelfName()}</button>
              </div>
              <div class="live-export-group">
                <span>Export:</span>
                <button id="btn-live-copy-vtt" type="button" class="hud-btn compact primary" title="Copy WebVTT for Anarlog import">📋 VTT</button>
                <button id="btn-live-dl-vtt" type="button" class="hud-btn compact" title="Download WebVTT file for Anarlog">📥 VTT</button>
                <button id="btn-live-copy-md" type="button" class="hud-btn compact" title="Copy Markdown transcript">📋 MD</button>
                <button id="btn-live-dl-md" type="button" class="hud-btn compact" title="Download Markdown file">📥 MD</button>
                <button id="btn-live-dl-json" type="button" class="hud-btn compact" title="Download JSON file">📥 JSON</button>
              </div>
            </div>
            <div id="drawer-body" class="drawer-body">
              <div id="empty-state" class="empty-state">No captions recorded yet. Spoken text will appear here.</div>
            </div>
          </div>
        </div>

        <div id="toast-container" class="toast-container" popover="manual" role="region" aria-label="Transcript notifications"></div>
        <div id="sr-live-region" class="sr-only" aria-live="polite" aria-atomic="true"></div>
      `;

      safeSetHTML(this.shadowRoot, html);
    },

    attachListeners() {
      const btnToggle = this.shadowRoot.getElementById('btn-toggle-drawer');
      const btnClose = this.shadowRoot.getElementById('btn-close-drawer');
      const drawer = this.shadowRoot.getElementById('drawer');
      const gripper = this.shadowRoot.getElementById('hud-gripper');
      const pill = this.shadowRoot.querySelector?.('.hud-pill');

      // Native Popover toggle synchronization
      drawer?.addEventListener('toggle', (e) => {
        const isOpen = e?.newState === 'open';
        const restoreFocus = !isOpen && Boolean(this._restoreFocusOnDrawerClose);
        this._restoreFocusOnDrawerClose = false;
        this._syncDrawerOpenState(isOpen, { restoreFocus });
      });

      // Return focus to trigger when closing via the inside close button
      btnClose?.addEventListener('click', () => {
        this._restoreFocusOnDrawerClose = true;
      });

      // Fallback toggle/close handlers when native Invoker Commands API is unavailable
      if (!supportsNativeInvokerCommands()) {
        btnToggle?.addEventListener('click', () => {
          this.toggleDrawer();
        });
        btnClose?.addEventListener('click', () => {
          this.closeDrawer({ restoreFocus: true });
        });
      }

      // Allow Escape inside the manual popover drawer to close and return focus
      drawer?.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          this.closeDrawer({ restoreFocus: true });
        }
      });

      // Pointer & keyboard drag gripper for deconflicting HUD with Google Meet chrome
      if (gripper) {
        let dragState = null;

        gripper.addEventListener('pointerdown', (e) => {
          if (e.pointerType === 'mouse' && e.button !== 0) return;
          const rect = typeof pill?.getBoundingClientRect === 'function'
            ? pill.getBoundingClientRect()
            : (typeof this.getBoundingClientRect === 'function' ? this.getBoundingClientRect() : { left: 20, top: 80 });
          dragState = {
            pointerId: e.pointerId,
            startX: e.clientX,
            startY: e.clientY,
            originX: rect.left,
            originY: rect.top,
            moved: false
          };
          gripper.setPointerCapture?.(e.pointerId);
          pill?.classList.add('is-dragging');
        });

        gripper.addEventListener('pointermove', (e) => {
          if (!dragState || e.pointerId !== dragState.pointerId) return;
          const dx = e.clientX - dragState.startX;
          const dy = e.clientY - dragState.startY;
          if (!dragState.moved && Math.hypot(dx, dy) >= 2) {
            dragState.moved = true;
          }
          if (dragState.moved) {
            this.setHudPosition(dragState.originX + dx, dragState.originY + dy, { persist: false });
          }
        });

        const endDrag = (e) => {
          if (!dragState || e.pointerId !== dragState.pointerId) return;
          const didMove = dragState.moved;
          dragState = null;
          pill?.classList.remove('is-dragging');
          if (typeof gripper.hasPointerCapture === 'function' && gripper.hasPointerCapture(e.pointerId)) {
            gripper.releasePointerCapture?.(e.pointerId);
          }
          if (didMove && this._hudPosition) {
            saveHudPosition(this._hudPosition);
          }
        };

        gripper.addEventListener('pointerup', endDrag);
        gripper.addEventListener('pointercancel', endDrag);

        gripper.addEventListener('dblclick', () => {
          this.resetHudPosition();
          this.showToast('Toolbar position reset');
        });

        gripper.addEventListener('keydown', (e) => {
          if (e.key === 'Home' || e.key === '0') {
            e.preventDefault();
            this.resetHudPosition();
            this.showToast('Toolbar position reset');
            return;
          }
          const step = e.shiftKey ? 64 : 24;
          let dx = 0;
          let dy = 0;
          if (e.key === 'ArrowLeft') dx = -step;
          else if (e.key === 'ArrowRight') dx = step;
          else if (e.key === 'ArrowUp') dy = -step;
          else if (e.key === 'ArrowDown') dy = step;
          else return;

          e.preventDefault();
          const base = this._hudPosition || (() => {
            const r = typeof pill?.getBoundingClientRect === 'function'
              ? pill.getBoundingClientRect()
              : { left: 20, top: 80 };
            return { x: r.left, y: r.top };
          })();
          this.setHudPosition(base.x + dx, base.y + dy, { persist: true });
        });
      }

      if (!this._resizeListenerBound && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('resize', () => {
          this.clampHudPosition();
        });
        this._resizeListenerBound = true;
      }

      // Open Obsidian note button
      this.shadowRoot.getElementById('btn-open-note')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('sink-open-note'));
      });

      // Sink settings toggle & controls
      const btnToggleSink = this.shadowRoot.getElementById('btn-toggle-sink-settings');
      const sinkPanel = this.shadowRoot.getElementById('sink-settings-panel');
      btnToggleSink?.addEventListener('click', () => {
        this._sinkSettingsOpen = !this._sinkSettingsOpen;
        sinkPanel?.classList.toggle('hidden', !this._sinkSettingsOpen);
        btnToggleSink.classList.toggle('active', this._sinkSettingsOpen);
        btnToggleSink.setAttribute('aria-expanded', String(this._sinkSettingsOpen));
        if (this._sinkSettingsOpen) {
          this.syncSinkConfigInputs();
        }
      });

      const emitSinkConfig = (announce = true, sync = true) => {
        const enabled = Boolean(this.shadowRoot.getElementById('chk-sink-enabled')?.checked);
        const url = this.shadowRoot.getElementById('input-sink-url')?.value || SINK_DEFAULT_URL;
        const authToken = this.shadowRoot.getElementById('input-sink-token')?.value || '';
        const saved = saveSinkConfig({ enabled, url, authToken });
        this.syncSinkConfigInputs();
        this.dispatchEvent(new CustomEvent('sink-config-changed', { detail: { config: saved, announce, sync } }));
      };

      this.shadowRoot.getElementById('chk-sink-enabled')?.addEventListener('change', () => {
        emitSinkConfig(true, true);
      });
      this.shadowRoot.getElementById('btn-sink-save')?.addEventListener('click', () => {
        emitSinkConfig(true, true);
      });
      this.shadowRoot.getElementById('btn-sink-sync-history')?.addEventListener('click', () => {
        emitSinkConfig(false, false);
        this.dispatchEvent(new CustomEvent('sink-sync-history'));
      });

      // Tabs
      this.shadowRoot.getElementById('tab-live')?.addEventListener('click', () => {
        this.switchTab('live');
      });
      this.shadowRoot.getElementById('tab-history')?.addEventListener('click', () => {
        this.switchTab('history');
      });

      // Export buttons in pill
      this.shadowRoot.getElementById('btn-copy-vtt')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'copy-vtt' } }));
      });
      this.shadowRoot.getElementById('btn-download-vtt')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'download-vtt' } }));
      });
      this.shadowRoot.getElementById('btn-copy-md')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'copy-markdown' } }));
      });
      this.shadowRoot.getElementById('btn-download-md')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'download-markdown' } }));
      });
      this.shadowRoot.getElementById('btn-download-json')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'download-json' } }));
      });

      // Live toolbar export buttons
      this.shadowRoot.getElementById('btn-live-copy-vtt')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'copy-vtt' } }));
      });
      this.shadowRoot.getElementById('btn-live-dl-vtt')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'download-vtt' } }));
      });
      this.shadowRoot.getElementById('btn-live-copy-md')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'copy-markdown' } }));
      });
      this.shadowRoot.getElementById('btn-live-dl-md')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'download-markdown' } }));
      });
      this.shadowRoot.getElementById('btn-live-dl-json')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('transcript-export', { detail: { format: 'download-json' } }));
      });

      // Self-identity format toggle and customization
      this.shadowRoot.getElementById('btn-self-identity')?.addEventListener('click', () => {
        this.dispatchEvent(new CustomEvent('toggle-self-format'));
      });
      this.shadowRoot.getElementById('btn-self-identity')?.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        this.dispatchEvent(new CustomEvent('customize-self-name'));
      });

      // History controls
      this.shadowRoot.getElementById('chk-select-all')?.addEventListener('change', (e) => {
        const checked = e.target.checked;
        this._selectedSessionIds.clear();
        if (checked) {
          this._historySessions.forEach(s => this._selectedSessionIds.add(s.id));
        }
        this.renderHistoryList();
      });

      this.shadowRoot.getElementById('history-search')?.addEventListener('input', (e) => {
        this._searchFilter = (e.target.value || '').toLowerCase();
        this.renderHistoryList();
      });

      this.shadowRoot.getElementById('btn-delete-selected')?.addEventListener('click', async () => {
        const count = this._selectedSessionIds.size;
        if (!count) return;
        if (confirm(`Permanently discard ${count} selected session(s)?`)) {
          await MeetDB.deleteSessions(Array.from(this._selectedSessionIds));
          this._selectedSessionIds.clear();
          this.showToast(`Deleted ${count} session(s).`);
          await this.refreshHistory();
        }
      });

      // Inspect controls
      this.shadowRoot.getElementById('btn-inspect-back')?.addEventListener('click', () => {
        this._inspectedSession = null;
        this.shadowRoot.getElementById('inspect-container').style.display = 'none';
        this.shadowRoot.getElementById('history-view-container').style.display = 'flex';
        this.refreshHistory();
      });

      this.shadowRoot.getElementById('btn-inspect-copy-vtt')?.addEventListener('click', () => {
        if (!this._inspectedSession) return;
        const vtt = formatSessionWebVTT(this._inspectedSession);
        navigator.clipboard.writeText(vtt).then(() => this.showToast('Past WebVTT copied for Anarlog!'));
      });

      this.shadowRoot.getElementById('btn-inspect-dl-vtt')?.addEventListener('click', () => {
        if (!this._inspectedSession) return;
        const vtt = formatSessionWebVTT(this._inspectedSession);
        downloadFile(getExportFilename(this._inspectedSession, 'vtt'), vtt, 'text/vtt;charset=utf-8');
        this.showToast('Past WebVTT downloaded.');
      });

      this.shadowRoot.getElementById('btn-inspect-copy')?.addEventListener('click', () => {
        if (!this._inspectedSession) return;
        const md = formatSessionMarkdown(this._inspectedSession);
        navigator.clipboard.writeText(md).then(() => this.showToast('Past transcript copied!'));
      });

      this.shadowRoot.getElementById('btn-inspect-dl')?.addEventListener('click', () => {
        if (!this._inspectedSession) return;
        const md = formatSessionMarkdown(this._inspectedSession);
        downloadFile(getExportFilename(this._inspectedSession, 'md'), md, 'text/markdown');
        this.showToast('Past transcript downloaded.');
      });

      this.shadowRoot.getElementById('btn-inspect-dl-json')?.addEventListener('click', () => {
        if (!this._inspectedSession) return;
        const json = formatSessionJSON(this._inspectedSession);
        downloadFile(getExportFilename(this._inspectedSession, 'json'), json, 'application/json');
        this.showToast('Past JSON downloaded.');
      });
    },

    switchTab(tab) {
      this._activeTab = tab;
      const tabLive = this.shadowRoot.getElementById('tab-live');
      const tabHistory = this.shadowRoot.getElementById('tab-history');
      tabLive?.classList.toggle('active', tab === 'live');
      tabHistory?.classList.toggle('active', tab === 'history');
      tabLive?.setAttribute('aria-selected', String(tab === 'live'));
      tabHistory?.setAttribute('aria-selected', String(tab === 'history'));

      const liveContainer = this.shadowRoot.getElementById('live-body-container');
      const historyContainer = this.shadowRoot.getElementById('history-view-container');
      const inspectContainer = this.shadowRoot.getElementById('inspect-container');

      if (tab === 'live') {
        liveContainer.style.display = 'flex';
        historyContainer.style.display = 'none';
        inspectContainer.style.display = 'none';
        this.syncDrawerEntries();
      } else {
        liveContainer.style.display = 'none';
        // Clicking History tab always returns to the session list view
        this._inspectedSession = null;
        inspectContainer.style.display = 'none';
        historyContainer.style.display = 'flex';
        this.refreshHistory();
      }
    },

    async refreshHistory() {
      try {
        const sessions = await MeetDB.listSessions();
        this._historySessions = sessions;
        const badge = this.shadowRoot?.getElementById('history-tab-badge');
        if (badge) badge.textContent = sessions.length;
        this.renderHistoryList();
      } catch (err) {
        console.error('[MeetTranscript] Failed to load history:', err);
        const body = this.shadowRoot?.getElementById('history-body');
        if (body) {
          body.replaceChildren();
          const errEl = document.createElement('div');
          errEl.className = 'empty-state';
          errEl.style.color = '#ea4335';
          errEl.textContent = `Error loading history: ${err?.message || err}`;
          body.appendChild(errEl);
        }
      }
    },

    renderHistoryList() {
      const body = this.shadowRoot?.getElementById('history-body');
      if (!body) return;

      try {
        const filtered = this._historySessions.filter(s => {
          if (!this._searchFilter) return true;
          const q = this._searchFilter.toLowerCase().trim();
          const code = (s.meetingCode || '').toLowerCase();
          const rawClean = cleanMeetingTitle(s.title, s.meetingCode);
          const cleanT = (rawClean && !isStaticMeetUiTitle(rawClean) ? rawClean : '').toLowerCase();
          return code.includes(q) || cleanT.includes(q);
        });

        const delBtn = this.shadowRoot.getElementById('btn-delete-selected');
        if (delBtn) {
          const count = this._selectedSessionIds.size;
          delBtn.disabled = count === 0;
          delBtn.textContent = `🗑️ Delete (${count})`;
        }

        if (!filtered.length) {
          body.replaceChildren();
          const empty = document.createElement('div');
          empty.className = 'empty-state';
          empty.textContent = this._searchFilter ? 'No matching transcripts found.' : 'No saved sessions found.';
          body.appendChild(empty);
          return;
        }

        body.replaceChildren();
        for (const s of filtered) {
          const card = document.createElement('div');
          card.className = 'history-card';

          const inspectHandler = async () => {
            const fullSession = await MeetDB.getSession(s.id);
            if (fullSession) {
              this.inspectSession(fullSession);
            }
          };

          // Header
          const header = document.createElement('div');
          header.className = 'history-header';

          const label = document.createElement('label');
          label.style.cssText = 'display: flex; align-items: center; gap: 8px; cursor: pointer; flex: 1; min-width: 0;';

          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.className = 'session-chk';
          chk.checked = this._selectedSessionIds.has(s.id);
          chk.addEventListener('change', (e) => {
            if (e.target.checked) {
              this._selectedSessionIds.add(s.id);
            } else {
              this._selectedSessionIds.delete(s.id);
            }
            this.renderHistoryList();
          });

          const rawClean = cleanMeetingTitle(s.title, s.meetingCode);
          const cleanT = (rawClean && !isStaticMeetUiTitle(rawClean)) ? rawClean : '';
          const displayName = cleanT || s.meetingCode || s.id;
          const titleSpan = document.createElement('span');
          titleSpan.className = 'session-title-text';
          titleSpan.style.cssText = 'color: #8ab4f8; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;';
          titleSpan.textContent = displayName;
          titleSpan.title = displayName;
          titleSpan.addEventListener('click', (e) => {
            e.preventDefault();
            inspectHandler();
          });

          label.appendChild(chk);
          label.appendChild(titleSpan);

          if (cleanT && s.meetingCode && cleanT.toLowerCase() !== s.meetingCode.toLowerCase()) {
            const codeSpan = document.createElement('span');
            codeSpan.style.cssText = 'color: #9aa0a6; font-size: 11px;';
            codeSpan.textContent = `(${s.meetingCode})`;
            label.appendChild(codeSpan);
          }

          const badge = document.createElement('span');
          badge.className = 'badge';
          badge.style.cssText = 'margin-left: 8px; flex-shrink: 0;';
          badge.textContent = `${s.utteranceCount || 0} lines`;

          header.appendChild(label);
          header.appendChild(badge);
          card.appendChild(header);

          // Meta
          const meta = document.createElement('div');
          meta.className = 'history-meta';

          const startSpan = document.createElement('span');
          startSpan.textContent = `📅 ${formatDateTime(s.startTime)}`;
          meta.appendChild(startSpan);

          const activeSpan = document.createElement('span');
          activeSpan.textContent = `⏱️ Active: ${formatDateTime(s.lastUpdated)}`;
          meta.appendChild(activeSpan);

          card.appendChild(meta);

          // Preview
          if (s.preview) {
            const prev = document.createElement('div');
            prev.className = 'history-preview';
            prev.textContent = s.preview;
            prev.addEventListener('click', inspectHandler);
            card.appendChild(prev);
          }

          // Actions
          const actions = document.createElement('div');
          actions.className = 'history-actions';

          const btnInspect = document.createElement('button');
          btnInspect.className = 'hud-btn';
          btnInspect.textContent = '🔍 View';
          btnInspect.addEventListener('click', inspectHandler);
          actions.appendChild(btnInspect);

          const btnCopyVtt = document.createElement('button');
          btnCopyVtt.className = 'hud-btn primary btn-copy-vtt';
          btnCopyVtt.title = 'Copy WebVTT for Anarlog import';
          btnCopyVtt.textContent = '📋 VTT';
          btnCopyVtt.addEventListener('click', async () => {
            const fullSession = await MeetDB.getSession(s.id);
            if (fullSession) {
              const vtt = formatSessionWebVTT(fullSession);
              navigator.clipboard.writeText(vtt).then(() => this.showToast('WebVTT copied for Anarlog!'));
            }
          });
          actions.appendChild(btnCopyVtt);

          const btnDlVtt = document.createElement('button');
          btnDlVtt.className = 'hud-btn btn-download-vtt';
          btnDlVtt.title = 'Download WebVTT file for Anarlog';
          btnDlVtt.textContent = '📥 VTT';
          btnDlVtt.addEventListener('click', async () => {
            const fullSession = await MeetDB.getSession(s.id);
            if (fullSession) {
              const vtt = formatSessionWebVTT(fullSession);
              downloadFile(getExportFilename(fullSession, 'vtt'), vtt, 'text/vtt;charset=utf-8');
              this.showToast('WebVTT downloaded.');
            }
          });
          actions.appendChild(btnDlVtt);

          const btnCopyMd = document.createElement('button');
          btnCopyMd.className = 'hud-btn btn-copy';
          btnCopyMd.title = 'Copy Markdown transcript';
          btnCopyMd.textContent = '📋 MD';
          btnCopyMd.addEventListener('click', async () => {
            const fullSession = await MeetDB.getSession(s.id);
            if (fullSession) {
              const md = formatSessionMarkdown(fullSession);
              navigator.clipboard.writeText(md).then(() => this.showToast('Transcript copied to clipboard!'));
            }
          });
          actions.appendChild(btnCopyMd);

          const btnDlMd = document.createElement('button');
          btnDlMd.className = 'hud-btn btn-download-md';
          btnDlMd.title = 'Download Markdown file';
          btnDlMd.textContent = '📥 MD';
          btnDlMd.addEventListener('click', async () => {
            const fullSession = await MeetDB.getSession(s.id);
            if (fullSession) {
              const md = formatSessionMarkdown(fullSession);
              downloadFile(getExportFilename(fullSession, 'md'), md, 'text/markdown');
              this.showToast('Markdown downloaded.');
            }
          });
          actions.appendChild(btnDlMd);

          const btnDlJson = document.createElement('button');
          btnDlJson.className = 'hud-btn btn-download-json';
          btnDlJson.title = 'Download JSON file';
          btnDlJson.textContent = '📥 JSON';
          btnDlJson.addEventListener('click', async () => {
            const fullSession = await MeetDB.getSession(s.id);
            if (fullSession) {
              const json = formatSessionJSON(fullSession);
              downloadFile(getExportFilename(fullSession, 'json'), json, 'application/json');
              this.showToast('JSON downloaded.');
            }
          });
          actions.appendChild(btnDlJson);

          const btnDiscard = document.createElement('button');
          btnDiscard.className = 'hud-btn danger btn-discard';
          btnDiscard.textContent = '🗑️ Discard';
          btnDiscard.addEventListener('click', async () => {
            if (confirm(`Permanently discard session ${s.meetingCode} (${formatDateTime(s.startTime)})?`)) {
              await MeetDB.deleteSession(s.id);
              this._selectedSessionIds.delete(s.id);
              this.showToast('Session discarded.');
              await this.refreshHistory();
            }
          });
          actions.appendChild(btnDiscard);

          card.appendChild(actions);
          body.appendChild(card);
        }
      } catch (err) {
        console.error('[MeetTranscript] renderHistoryList failed:', err);
        const errEl = document.createElement('div');
        errEl.className = 'empty-state';
        errEl.style.color = '#ea4335';
        errEl.textContent = `Error rendering sessions: ${err?.message || err}`;
        body.appendChild(errEl);
      }
    },

    inspectSession(session) {
      this._inspectedSession = session;
      const historyContainer = this.shadowRoot.getElementById('history-view-container');
      const inspectContainer = this.shadowRoot.getElementById('inspect-container');
      const inspectBody = this.shadowRoot.getElementById('inspect-body');
      const inspectTitle = this.shadowRoot.getElementById('inspect-title');

      historyContainer.style.display = 'none';
      inspectContainer.style.display = 'flex';

      const rawClean = cleanMeetingTitle(session.title, session.meetingCode);
      const cleanT = (rawClean && !isStaticMeetUiTitle(rawClean)) ? rawClean : '';
      const displayName = cleanT || session.meetingCode || 'Meet';
      const lineCount = (session.utterances || []).length;
      const subtitle = cleanT && session.meetingCode && cleanT.toLowerCase() !== session.meetingCode.toLowerCase()
        ? ` (${session.meetingCode})`
        : '';
      inspectTitle.textContent = `${displayName}${subtitle} · ${lineCount} lines`;
      inspectTitle.title = `${displayName} (${session.meetingCode || ''})`;
      inspectBody.replaceChildren();

      const utterances = session.utterances || [];
      if (!utterances.length) {
        const empty = document.createElement('div');
        empty.className = 'empty-state';
        empty.textContent = 'No utterances in this session.';
        inspectBody.appendChild(empty);
        return;
      }

      for (const entry of utterances) {
        const card = document.createElement('div');
        card.className = 'entry-card';

        const header = document.createElement('div');
        header.className = 'entry-header';

        const speakerGroup = document.createElement('div');
        speakerGroup.className = 'entry-speaker-group';

        if (entry.avatar) {
          const avatar = document.createElement('img');
          avatar.className = 'entry-avatar';
          avatar.src = entry.avatar;
          avatar.alt = '';
          speakerGroup.appendChild(avatar);
        }

        const speaker = document.createElement('span');
        speaker.className = 'entry-speaker';
        speaker.textContent = entry.speaker || 'Speaker';
        speakerGroup.appendChild(speaker);

        const timeSpan = document.createElement('span');
        timeSpan.textContent = entry.timestamp || '';

        header.appendChild(speakerGroup);
        header.appendChild(timeSpan);

        const textDiv = document.createElement('div');
        textDiv.className = 'entry-text';
        textDiv.textContent = entry.text || '';

        card.appendChild(header);
        card.appendChild(textDiv);
        inspectBody.appendChild(card);
      }
    },

    // High-performance incremental sync for live call view
    syncDrawerEntries() {
      const body = this.shadowRoot?.getElementById('drawer-body');
      if (!body) return;

      const emptyEl = this.shadowRoot.getElementById('empty-state');
      if (!this._transcript.length) {
        if (emptyEl) emptyEl.style.display = 'block';
        this._renderedCards.forEach(c => c.remove());
        this._renderedCards.clear();
        return;
      }

      if (emptyEl) emptyEl.style.display = 'none';

      const wasAtBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;

      // Remove stale cards
      const activeIds = new Set(this._transcript.map(e => e.id));
      this._renderedCards.forEach((card, id) => {
        if (!activeIds.has(id)) {
          card.remove();
          this._renderedCards.delete(id);
        }
      });

      // Insert or update entries incrementally
      for (const entry of this._transcript) {
        if (this._renderedCards.has(entry.id)) {
          const card = this._renderedCards.get(entry.id);
          const textEl = card.querySelector('.entry-text');
          if (textEl && textEl.textContent !== entry.text) {
            textEl.textContent = entry.text;
          }
          const speakerEl = card.querySelector('.entry-speaker');
          const nextSpeaker = entry.speaker || 'Speaker';
          if (speakerEl && speakerEl.textContent !== nextSpeaker) {
            speakerEl.textContent = nextSpeaker;
          }
        } else {
          const card = document.createElement('div');
          card.className = 'entry-card';
          card.id = `card-${entry.id}`;

          const header = document.createElement('div');
          header.className = 'entry-header';

          const speakerGroup = document.createElement('div');
          speakerGroup.className = 'entry-speaker-group';

          if (entry.avatar) {
            const avatar = document.createElement('img');
            avatar.className = 'entry-avatar';
            avatar.src = entry.avatar;
            avatar.alt = '';
            speakerGroup.appendChild(avatar);
          }

          const speaker = document.createElement('span');
          speaker.className = 'entry-speaker';
          speaker.textContent = entry.speaker || 'Speaker';
          speakerGroup.appendChild(speaker);

          const timeSpan = document.createElement('span');
          timeSpan.textContent = entry.timestamp || '';

          header.appendChild(speakerGroup);
          header.appendChild(timeSpan);

          const textDiv = document.createElement('div');
          textDiv.className = 'entry-text';
          textDiv.textContent = entry.text || '';

          card.appendChild(header);
          card.appendChild(textDiv);
          body.appendChild(card);
          this._renderedCards.set(entry.id, card);
        }
      }

      if (wasAtBottom) {
        body.scrollTop = body.scrollHeight;
      }
    }
  };

  function initPanelController(host) {
    if (!host) return host;
    if (!host.shadowRoot && typeof host.attachShadow === 'function') {
      host.attachShadow({ mode: 'open' });
    }
    if (!host.__meetTranscriptAttached) {
      host._transcript = [];
      host._renderedCards = new Map();
      host._captionsActive = false;
      host._isDrawerOpen = false;
      host._activeTab = 'live';
      host._historySessions = [];
      host._selectedSessionIds = new Set();
      host._inspectedSession = null;
      host._searchFilter = '';
      host._meetingCode = '';
      host._pageMeetingState = 'home';
      host._selfIdentity = { name: '', email: '', avatar: '' };
      host._selfFormat = 'name';
      host._customSelfName = '';
      host._hudPosition = null;
      host._resizeListenerBound = false;
      host._restoreFocusOnDrawerClose = false;
      host._sinkSettingsOpen = false;
      host._sinkState = {
        reachable: null,
        enabled: loadSinkConfig().enabled,
        syncing: false,
        noteRelPath: ''
      };

      for (const [name, fn] of Object.entries(PanelControllerPrototype)) {
        host[name] = fn.bind(host);
      }
      host.__meetTranscriptAttached = true;
    }
    return host;
  }

  function registerCustomElement() {
    if (typeof window === 'undefined' || typeof HTMLElement === 'undefined') return false;
    try {
      const ce = typeof customElements !== 'undefined' ? customElements : window.customElements;
      if (!ce || typeof ce.get !== 'function' || typeof ce.define !== 'function') {
        return false;
      }
      if (ce.get(TAG_NAME)) {
        return true;
      }

      class MeetTranscriptPanel extends HTMLElement {
        constructor() {
          super();
          initPanelController(this);
        }

        connectedCallback() {
          if (!this.__meetTranscriptMounted) {
            this.mount();
          }
        }
      }

      ce.define(TAG_NAME, MeetTranscriptPanel);
      return true;
    } catch {
      return false;
    }
  }

  // ==========================================
  // Core Recorder Engine with Session Persistence & meet-sink Sync
  // ==========================================
  const initialMeetingCode = getMeetingCode() || 'meet-call';
  const state = {
    sessionId: null,
    sessionStartTime: null,
    meetingCode: initialMeetingCode,
    meetingTitle: getBestSessionTitle(initialMeetingCode),
    pageMeetingState: 'home', // 'home' | 'waiting_room' | 'in_meeting' | 'left_meeting'
    selfIdentity: { name: '', email: '', avatar: '' },
    selfFormat: (() => {
      try {
        return typeof localStorage !== 'undefined' ? (localStorage.getItem('meet_self_format') || 'name') : 'name';
      } catch {
        return 'name';
      }
    })(),
    customSelfName: (() => {
      try {
        return typeof localStorage !== 'undefined' ? (localStorage.getItem('meet_custom_self_name') || '') : '';
      } catch {
        return '';
      }
    })(),
    transcript: [], // Array of { id, speaker, avatar, timestamp, text }
    seenElementMap: new WeakMap(), // Element -> { entry, speaker }
    captionsActive: false,
    inCall: false,
    sinkStarted: false,
    sinkReachable: null,
    sinkSyncing: false,
    syncedUpdatedAt: 0,
    noteRelPath: '',
    lastSyncedTitle: '',
    lastHeartbeatAt: 0,
    lastBackfillAt: 0,
    leaveClickedAt: 0,
    lastPageUnloadSentAt: 0,
    hudElement: null,
    observer: null,
    observedContainer: null,
    lastUpdated: Date.now()
  };

  // --- Self-Identity Detection & Attribution ---
  const KNOWN_SELF_STRINGS = new Set(['you', 'vous', 'tú', 'tu', 'usted', 'ich', 'você', 'lei']);

  function isSelfSpeaker(speaker) {
    if (!speaker) return false;
    const s = String(speaker).trim().toLowerCase();
    if (KNOWN_SELF_STRINGS.has(s) || s === 'you') return true;
    if (state.customSelfName && s === state.customSelfName.trim().toLowerCase()) return true;
    if (state.selfIdentity.name && s === state.selfIdentity.name.trim().toLowerCase()) return true;
    if (state.selfIdentity.email && s === state.selfIdentity.email.trim().toLowerCase()) return true;
    return false;
  }

  function getSelfSpeakerName() {
    if (state.customSelfName) {
      return state.customSelfName.trim();
    }
    const id = state.selfIdentity || {};
    if (state.selfFormat === 'email') {
      return id.email || id.name || 'You';
    }
    return id.name || id.email || 'You';
  }

  function resolveExportSpeaker(rawSpeaker) {
    if (isSelfSpeaker(rawSpeaker)) {
      return getSelfSpeakerName();
    }
    return rawSpeaker;
  }

  function applySelfIdentityToTranscript(prevSelfName = '') {
    const targetName = getSelfSpeakerName();
    let changed = false;
    for (const entry of state.transcript) {
      const matchesSelf = isSelfSpeaker(entry.speaker) || (prevSelfName && entry.speaker === prevSelfName);
      if (matchesSelf) {
        if (entry.speaker !== targetName) {
          entry.speaker = targetName;
          changed = true;
        }
        if (!entry.avatar && state.selfIdentity.avatar) {
          entry.avatar = state.selfIdentity.avatar;
          changed = true;
        }
      }
    }
    if (state.hudElement) {
      state.hudElement.setSelfIdentity?.(state.selfIdentity, state.selfFormat, state.customSelfName);
      if (changed) {
        state.hudElement.updateTranscript?.(state.transcript);
        persistSessionDebounced();
        if (state.inCall) {
          scheduleSinkLiveSync();
        }
      }
    }
  }

  function detectSelfIdentity() {
    if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
    let name = state.selfIdentity.name || '';
    let email = state.selfIdentity.email || '';
    let avatar = state.selfIdentity.avatar || '';

    // 1. Accessibility Tree: Self video tile action button
    try {
      const moreOptButtons = document.querySelectorAll(
        'button[aria-label*="More options for " i], [role="button"][aria-label*="More options for " i]'
      );
      for (const btn of moreOptButtons) {
        const label = typeof btn.getAttribute === 'function' ? (btn.getAttribute('aria-label') || '') : '';
        const match = label.match(/More options for\s+(.+)$/i);
        if (match && match[1]) {
          const candidate = match[1].trim();
          const container = typeof btn.closest === 'function'
            ? btn.closest('[data-participant-id], [role="region"], div')
            : null;
          if (container && /\b(?:You|you)\b/.test(container.textContent || '')) {
            name = candidate.replace(/\s*\((?:You|you)\)\s*/gi, '').trim();
            break;
          }
        }
      }
    } catch {}

    // 2. Accessibility Tree: Video tile labels with (You)
    if (!name) {
      try {
        const youBadges = Array.from(document.querySelectorAll('[aria-label*="(You)" i], [aria-label*=" (You)"]'));
        for (const el of youBadges) {
          const attrVal = typeof el.getAttribute === 'function' ? el.getAttribute('aria-label') : '';
          const label = attrVal || el.textContent || '';
          const cleaned = label.replace(/\s*\((?:You|you)\)\s*/gi, '').trim();
          if (cleaned && !cleaned.toLowerCase().includes('more options')) {
            name = cleaned;
            break;
          }
        }
      } catch {}
    }

    // 3. Accessibility Tree: Google Account button
    // e.g. [aria-label*="Google Account" i] -> "Google Account: Jane Doe (jane@example.com)"
    try {
      const accountBtn = typeof document.querySelector === 'function'
        ? document.querySelector('[aria-label*="Google Account" i]')
        : null;
      if (accountBtn) {
        const fullAria = typeof accountBtn.getAttribute === 'function' ? (accountBtn.getAttribute('aria-label') || '') : '';
        const emailMatch = fullAria.match(/([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/);
        if (emailMatch) {
          email = emailMatch[1];
        }
        const nameMatch = fullAria.match(/Google Account:\s*([^(\n]+)/i);
        if (nameMatch && !name) {
          const candidateName = nameMatch[1].trim();
          if (candidateName && !candidateName.includes('@')) {
            name = candidateName;
          }
        }
        const img = typeof accountBtn.querySelector === 'function' ? accountBtn.querySelector('img[src]') : null;
        if (img && !avatar) {
          avatar = (typeof img.getAttribute === 'function' ? img.getAttribute('src') : '') || img.src || '';
        }
      }
    } catch {}

    // 4. Fallback: Parse AF_initDataCallback for profile data
    if (!email || !name || !avatar) {
      try {
        const scripts = document.querySelectorAll('script');
        for (const s of scripts) {
          const content = s.textContent || '';
          if (content.includes('AF_initDataCallback') && content.includes('@')) {
            if (!email) {
              const emailMatch = content.match(/"([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})"/);
              if (emailMatch) email = emailMatch[1];
            }
            if (!avatar) {
              const avatarMatch = content.match(/"(https:\/\/lh3\.googleusercontent\.com\/[^"]+)"/);
              if (avatarMatch) avatar = avatarMatch[1];
            }
            if (!name) {
              const nameMatch = content.match(/"([A-Z][a-z]+ [A-Z][a-z]+)"/);
              if (nameMatch) name = nameMatch[1];
            }
          }
        }
      } catch {}
    }

    if (name !== state.selfIdentity.name || email !== state.selfIdentity.email || avatar !== state.selfIdentity.avatar) {
      state.selfIdentity = { name, email, avatar };
      applySelfIdentityToTranscript();
    }
  }

  function updateHudSinkState() {
    const cfg = loadSinkConfig();
    state.hudElement?.setSinkState({
      enabled: cfg.enabled,
      reachable: state.sinkReachable,
      syncing: state.sinkSyncing,
      noteRelPath: state.noteRelPath
    });
  }

  // --- Local meet-sink HTTP Transport (GM_xmlhttpRequest + fetch fallback) ---
  function sinkRequest(method, path, body) {
    const cfg = loadSinkConfig();
    const url = `${cfg.url}${path}`;
    const headers = {
      'Content-Type': 'application/json',
      'X-Meet-Sink': '1'
    };
    if (cfg.authToken) {
      headers.Authorization = `Bearer ${cfg.authToken}`;
    }
    const payload = body !== undefined ? JSON.stringify(body) : undefined;

    function finishResponse(status, responseText) {
      let data = null;
      if (responseText) {
        try {
          data = JSON.parse(responseText);
        } catch {
          data = null;
        }
      }
      if (status >= 200 && status < 300) {
        state.sinkReachable = true;
        return { ok: true, status, data };
      }
      if (status > 0) {
        state.sinkReachable = true;
        return { ok: false, status, data, error: data?.error || `HTTP ${status}` };
      }
      state.sinkReachable = false;
      return { ok: false, status: 0, data: null, error: 'offline' };
    }

    function finishOffline(err) {
      state.sinkReachable = false;
      return { ok: false, status: 0, data: null, error: err?.message || 'offline' };
    }

    if (typeof GM_xmlhttpRequest === 'function') {
      return new Promise((resolve) => {
        try {
          GM_xmlhttpRequest({
            method,
            url,
            headers,
            data: payload,
            timeout: SINK_REQUEST_TIMEOUT_MS,
            onload: (res) => resolve(finishResponse(res?.status || 0, res?.responseText || '')),
            onerror: (err) => resolve(finishOffline(err)),
            ontimeout: () => resolve(finishOffline(new Error('timeout'))),
            onabort: () => resolve(finishOffline(new Error('aborted')))
          });
        } catch (err) {
          resolve(finishOffline(err));
        }
      });
    }

    if (typeof GM !== 'undefined' && typeof GM?.xmlHttpRequest === 'function') {
      return new Promise((resolve) => {
        try {
          const maybePromise = GM.xmlHttpRequest({
            method,
            url,
            headers,
            data: payload,
            timeout: SINK_REQUEST_TIMEOUT_MS,
            onload: (res) => resolve(finishResponse(res?.status || 0, res?.responseText || '')),
            onerror: (err) => resolve(finishOffline(err)),
            ontimeout: () => resolve(finishOffline(new Error('timeout'))),
            onabort: () => resolve(finishOffline(new Error('aborted')))
          });
          if (maybePromise && typeof maybePromise.then === 'function') {
            maybePromise.then(
              (res) => resolve(finishResponse(res?.status || 0, res?.responseText || '')),
              (err) => resolve(finishOffline(err))
            );
          }
        } catch (err) {
          resolve(finishOffline(err));
        }
      });
    }

    if (typeof fetch === 'function') {
      return (async () => {
        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), SINK_REQUEST_TIMEOUT_MS) : null;
        try {
          const fetchOpts = {
            method,
            headers,
            signal: controller ? controller.signal : undefined
          };
          if (payload !== undefined && method !== 'GET' && method !== 'HEAD') {
            fetchOpts.body = payload;
          }
          const res = await fetch(url, fetchOpts);
          const text = await res.text().catch(() => '');
          return finishResponse(res.status, text);
        } catch (err) {
          return finishOffline(err);
        } finally {
          if (timer) clearTimeout(timer);
        }
      })();
    }

    return Promise.resolve(finishOffline(new Error('no-transport')));
  }

  function buildSinkPayload(session, lifecycle) {
    const code = session.meetingCode;
    let title = '';
    if (session.id === state.sessionId) {
      title = getBestSessionTitle(code, session.title);
    } else {
      const cleaned = cleanMeetingTitle(session.title, code);
      title = (cleaned && !isStaticMeetUiTitle(cleaned)) ? cleaned : (isValidMeetingCode(code) ? code : 'Google Meet');
    }

    return {
      sessionId: session.id,
      meetingCode: code,
      title,
      startTime: session.startTime,
      lastUpdated: session.lastUpdated || Date.now(),
      lifecycle,
      utterances: (Array.isArray(session.utterances) ? session.utterances : []).map(entry => {
        if (isSelfSpeaker(entry.speaker)) {
          return { ...entry, speaker: getSelfSpeakerName() };
        }
        return entry;
      })
    };
  }

  let sinkTaskQueue = Promise.resolve();
  function enqueueSinkTask(fn) {
    const run = sinkTaskQueue.then(fn, fn);
    sinkTaskQueue = run.catch(() => {});
    return run;
  }

  async function syncSessionToSink(session, lifecycle) {
    if (!session || !session.id || !isValidMeetingCode(session.meetingCode)) {
      return { ok: false, status: 0, data: null, error: 'invalid-session' };
    }
    const body = buildSinkPayload(session, lifecycle);
    state.sinkSyncing = true;
    updateHudSinkState();
    try {
      const res = await sinkRequest('PUT', `/v1/sessions/${encodeURIComponent(session.id)}`, body);
      if (res.ok) {
        const noteRelPath = res.data?.session?.noteRelPath || res.data?.noteRelPath || res.data?.notePath || '';
        const serverTitleRaw = res.data?.session?.title || '';
        const titleUpdated = await applyServerTitleToLocal(session, serverTitleRaw);
        if (titleUpdated) {
          state.hudElement?.refreshHistory?.();
        }
        if (session.id === state.sessionId) {
          state.sinkStarted = true;
          state.lastSyncedTitle = titleUpdated ? session.title : body.title;
          if (noteRelPath) {
            state.noteRelPath = noteRelPath;
          }
        }
        if (body.utterances.length > 0) {
          await MeetDB.markSessionSynced(session.id, body.lastUpdated, noteRelPath);
          if (session.id === state.sessionId) {
            state.syncedUpdatedAt = Math.max(state.syncedUpdatedAt || 0, body.lastUpdated || 0);
          }
        }
      }
      return res;
    } finally {
      state.sinkSyncing = false;
      updateHudSinkState();
    }
  }

  function snapshotCurrentSession() {
    if (!state.sessionId || !isValidMeetingCode(state.meetingCode)) return null;
    const bestTitle = getBestSessionTitle(state.meetingCode, state.meetingTitle);
    state.meetingTitle = bestTitle;
    return {
      id: state.sessionId,
      meetingCode: state.meetingCode,
      title: bestTitle,
      startTime: state.sessionStartTime,
      lastUpdated: state.lastUpdated || Date.now(),
      utterances: state.transcript.slice()
    };
  }

  let sinkLiveDebounceTimeout = null;
  function clearSinkLiveDebounce() {
    if (sinkLiveDebounceTimeout) {
      clearTimeout(sinkLiveDebounceTimeout);
      sinkLiveDebounceTimeout = null;
    }
  }

  function syncCurrentSessionToSink(lifecycle, { force = false } = {}) {
    const cfg = loadSinkConfig();
    if (!force && !cfg.enabled) return Promise.resolve(null);
    const snapshot = snapshotCurrentSession();
    if (!snapshot) return Promise.resolve(null);
    return enqueueSinkTask(() => syncSessionToSink(snapshot, lifecycle));
  }

  function scheduleSinkLiveSync() {
    const cfg = loadSinkConfig();
    if (!cfg.enabled) return;
    if (!state.sessionId || !isValidMeetingCode(state.meetingCode)) return;
    clearSinkLiveDebounce();
    sinkLiveDebounceTimeout = setTimeout(() => {
      sinkLiveDebounceTimeout = null;
      if (state.inCall) {
        state.lastHeartbeatAt = Date.now();
        syncCurrentSessionToSink('live');
      }
    }, SINK_LIVE_DEBOUNCE_MS);
  }

  async function openCurrentSessionNote() {
    const snapshot = snapshotCurrentSession();
    if (!snapshot) {
      state.hudElement?.showToast('Join a meeting URL first to open its note.');
      return;
    }
    const lifecycle = state.inCall ? 'live' : 'prejoin';
    const body = buildSinkPayload(snapshot, lifecycle);
    state.sinkSyncing = true;
    updateHudSinkState();
    try {
      const res = await sinkRequest('POST', `/v1/sessions/${encodeURIComponent(snapshot.id)}/open`, body);
      if (res.ok) {
        const noteRelPath = res.data?.session?.noteRelPath || res.data?.noteRelPath || res.data?.notePath || '';
        state.sinkStarted = true;
        state.lastSyncedTitle = body.title;
        if (noteRelPath) {
          state.noteRelPath = noteRelPath;
        }
        if (body.utterances.length > 0) {
          await MeetDB.markSessionSynced(snapshot.id, body.lastUpdated, noteRelPath);
          state.syncedUpdatedAt = Math.max(state.syncedUpdatedAt || 0, body.lastUpdated || 0);
        }
        state.hudElement?.showToast('Opened note in Obsidian');
      } else if (res.status === 401 || res.status === 403) {
        state.hudElement?.showToast('meet-sink auth failed — check token in ⚙️ Sink');
      } else {
        state.hudElement?.showToast('meet-sink offline (run: meet-sink service status)');
      }
    } finally {
      state.sinkSyncing = false;
      updateHudSinkState();
    }
  }

  async function applyServerTitleToLocal(session, serverTitleRaw) {
    if (!session || !serverTitleRaw) return false;
    const code = session.meetingCode?.includes('/') ? getMeetingCode(session.meetingCode) : session.meetingCode;
    const serverTitle = cleanMeetingTitle(serverTitleRaw, code);
    const localCleaned = cleanMeetingTitle(session.title, code);
    const localNeedsTitle = !localCleaned || isStaticMeetUiTitle(localCleaned);
    if (!serverTitle || isStaticMeetUiTitle(serverTitle) || !localNeedsTitle) {
      return false;
    }
    await MeetDB.updateSessionTitle(session.id, serverTitle, { bumpUpdated: false });
    session.title = serverTitle;
    if (session.id === state.sessionId) {
      state.meetingTitle = serverTitle;
      state.lastSyncedTitle = serverTitle;
    }
    return true;
  }

  async function pullServerTitles(localSessions) {
    if (!Array.isArray(localSessions) || !localSessions.length) return 0;
    const res = await sinkRequest('GET', '/v1/sessions');
    if (!res.ok || !Array.isArray(res.data?.sessions)) return 0;

    const serverMap = new Map();
    for (const s of res.data.sessions) {
      if (s && s.sessionId && s.title) {
        serverMap.set(s.sessionId, s.title);
      }
    }

    let updatedTitles = 0;
    for (const local of localSessions) {
      const serverTitleRaw = serverMap.get(local.id);
      if (serverTitleRaw && await applyServerTitleToLocal(local, serverTitleRaw)) {
        updatedTitles += 1;
      }
    }
    if (updatedTitles > 0) {
      state.hudElement?.refreshHistory?.();
    }
    return updatedTitles;
  }

  let activeBackfillPromise = null;
  async function syncHistoryBackfill({ forceAll = false, manual = false } = {}) {
    if (activeBackfillPromise) {
      if (!manual && !forceAll) {
        return { synced: 0, updatedTitles: 0, skipped: true };
      }
      await activeBackfillPromise.catch(() => {});
    }
    const cfg = loadSinkConfig();
    if (!manual && !cfg.enabled) return { synced: 0, updatedTitles: 0, skipped: true };

    const run = (async () => {
      state.lastBackfillAt = Date.now();
      const allSessions = await MeetDB.listFullSessions();
      const dirty = allSessions.filter(s => (s.lastUpdated || 0) > (s.syncedUpdatedAt || 0));
      const targets = forceAll ? allSessions : dirty;

      let synced = 0;
      let lastRes = null;
      if (targets.length > 0) {
        for (const rawSession of targets) {
          const normalizedCode = rawSession.meetingCode?.includes('/')
            ? getMeetingCode(rawSession.meetingCode)
            : rawSession.meetingCode;
          if (!isValidMeetingCode(normalizedCode)) continue;
          const session = normalizedCode !== rawSession.meetingCode
            ? { ...rawSession, meetingCode: normalizedCode }
            : rawSession;
          const lifecycle = (session.id === state.sessionId && state.inCall) ? 'live' : 'backfill';
          const res = await enqueueSinkTask(() => syncSessionToSink(session, lifecycle));
          lastRes = res;
          if (res.ok) {
            synced++;
          } else if (!state.sinkReachable) {
            break;
          }
        }
      } else if (manual) {
        const snapshot = snapshotCurrentSession();
        if (snapshot) {
          const res = await syncCurrentSessionToSink(state.inCall ? 'live' : 'prejoin', { force: true });
          lastRes = res;
          if (res?.ok) synced = 1;
        }
      }

      const updatedTitles = (state.sinkReachable !== false) ? await pullServerTitles(allSessions) : 0;
      if (!targets.length && updatedTitles === 0 && !synced) {
        const healthRes = await sinkRequest('GET', '/v1/health');
        lastRes = lastRes || healthRes;
      }
      updateHudSinkState();
      return { synced, updatedTitles, total: targets.length, res: lastRes };
    })();

    activeBackfillPromise = run;
    try {
      return await run;
    } finally {
      if (activeBackfillPromise === run) {
        activeBackfillPromise = null;
      }
    }
  }

  // --- Session Lifecycle & Persistence ---
  let persistTimeout = null;
  function persistSessionDebounced() {
    state.lastUpdated = Date.now();
    if (persistTimeout) clearTimeout(persistTimeout);
    persistTimeout = setTimeout(() => {
      persistSessionNow();
    }, 800);
  }

  async function persistSessionNow() {
    if (!state.sessionId || !isValidMeetingCode(state.meetingCode)) return;
    if (!state.transcript || state.transcript.length === 0) return;
    state.lastUpdated = Date.now();
    const resolvedTitle = resolveMeetingTitle(state.meetingCode);
    if (resolvedTitle) {
      state.meetingTitle = resolvedTitle;
    }
    const sessionData = {
      id: state.sessionId,
      meetingCode: state.meetingCode,
      title: getBestSessionTitle(state.meetingCode, state.meetingTitle),
      startTime: state.sessionStartTime,
      lastUpdated: state.lastUpdated,
      syncedUpdatedAt: state.syncedUpdatedAt || 0,
      noteRelPath: state.noteRelPath || '',
      utteranceCount: state.transcript.length,
      utterances: state.transcript
    };
    await MeetDB.saveSession(sessionData);
  }

  // --- Continuous Title Sync (Zero 10s Timeout Cliff) ---
  let titleObserver = null;
  function syncMeetingTitle() {
    if (!isValidMeetingCode(state.meetingCode)) return;
    const resolved = resolveMeetingTitle(state.meetingCode);
    if (resolved && resolved !== state.meetingTitle) {
      state.meetingTitle = resolved;
      if (state.sessionId && state.transcript.length > 0) {
        MeetDB.updateSessionTitle(state.sessionId, resolved);
      }
      if (state.hudElement && typeof state.hudElement.refreshHistory === 'function') {
        state.hudElement.refreshHistory();
      }
      if (state.inCall || state.sinkStarted) {
        syncCurrentSessionToSink(state.inCall ? 'live' : 'prejoin');
      }
    } else if (resolved && (state.inCall || state.sinkStarted) && resolved !== state.lastSyncedTitle) {
      syncCurrentSessionToSink(state.inCall ? 'live' : 'prejoin');
    }
  }

  function setupTitleObserver() {
    syncMeetingTitle();

    const titleNode = document.querySelector('title');
    if (!titleObserver && titleNode && window.MutationObserver) {
      titleObserver = new MutationObserver(() => {
        syncMeetingTitle();
      });
      titleObserver.observe(titleNode, { subtree: true, characterData: true, childList: true });
    }
  }

  async function initSession(targetCode) {
    const code = targetCode || getMeetingCode() || 'meet-call';
    state.meetingCode = code;

    if (!isValidMeetingCode(code)) {
      state.sessionId = null;
      state.sessionStartTime = null;
      state.meetingTitle = 'Google Meet';
      state.transcript = [];
      state.syncedUpdatedAt = 0;
      state.noteRelPath = '';
      state.lastSyncedTitle = '';
      state.lastUpdated = Date.now();
      state.hudElement?.updateTranscript(state.transcript);
      updateHudSinkState();
      return;
    }

    state.meetingTitle = getBestSessionTitle(code);

    // Migrate any legacy localStorage or sessionStorage records first
    await MeetDB.migrateLegacyStorage();

    // 1. Check if active session ID is stored in sessionStorage for this browser tab (and matches meetingCode)
    let activeSessionId = null;
    try {
      activeSessionId = sessionStorage.getItem('gmeet_active_session_id');
    } catch {}
    let activeSession = null;

    if (activeSessionId) {
      const candidate = await MeetDB.getSession(activeSessionId);
      if (candidate && candidate.meetingCode === code) {
        activeSession = candidate;
      } else {
        activeSessionId = null;
      }
    }

    // 2. If not found, check if a recent session exists for this meetingCode within 30 min of last activity
    if (!activeSession) {
      const latest = await MeetDB.getLatestSessionForCode(code);
      if (latest && (Date.now() - (latest.lastUpdated || 0)) < SESSION_INACTIVITY_LIMIT_MS) {
        activeSession = latest;
        activeSessionId = latest.id;
      }
    }

    // 3. Resume active session or fork new session
    let needsPersist = false;
    if (activeSession) {
      state.sessionId = activeSession.id;
      state.sessionStartTime = activeSession.startTime || Date.now();
      state.transcript = activeSession.utterances || [];
      state.syncedUpdatedAt = activeSession.syncedUpdatedAt || 0;
      state.noteRelPath = activeSession.noteRelPath || '';
      state.lastUpdated = activeSession.lastUpdated || Date.now();
      state.meetingTitle = getBestSessionTitle(code, activeSession.title);
      if (state.transcript.length > 0 && state.meetingTitle !== activeSession.title) {
        needsPersist = true;
      }
      console.log(`[MeetTranscript] Resumed existing session ${state.sessionId} with ${state.transcript.length} utterances.`);
    } else {
      const now = Date.now();
      state.sessionId = `${code}_${now}`;
      state.sessionStartTime = now;
      state.transcript = [];
      state.syncedUpdatedAt = 0;
      state.noteRelPath = '';
      state.lastSyncedTitle = '';
      state.lastUpdated = now;
      console.log(`[MeetTranscript] Started new session ${state.sessionId}.`);

      // Migrate any legacy sessionStorage transcript if present
      try {
        const legacyRaw = sessionStorage.getItem(`gmeet_transcript_${code}`);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw);
          if (Array.isArray(legacy) && legacy.length) {
            state.transcript = legacy;
            needsPersist = true;
            console.log(`[MeetTranscript] Migrated ${legacy.length} utterances from legacy sessionStorage into new session.`);
          }
        }
      } catch {}
    }

    try {
      sessionStorage.setItem('gmeet_active_session_id', state.sessionId);
    } catch {}
    setupTitleObserver();
    if (needsPersist && state.transcript.length > 0) {
      await persistSessionNow();
    }
    state.hudElement?.updateTranscript(state.transcript);
    updateHudSinkState();
  }

  function disconnectCaptionObserver() {
    if (state.observer) {
      state.observer.disconnect();
      state.observer = null;
      state.observedContainer = null;
    }
  }

  function handleExplicitLeaveAction(fromClick = false) {
    if (!state.sessionId || !isValidMeetingCode(state.meetingCode)) return;
    if (fromClick) {
      state.leaveClickedAt = Date.now();
    }
    if (!state.inCall && !state.sinkStarted) return;

    clearSinkLiveDebounce();
    disconnectCaptionObserver();
    const wasInCall = state.inCall;
    state.inCall = false;
    state.pageMeetingState = getPageMeetingState();
    state.captionsActive = false;
    state.hudElement?.setCaptionsActive(false);
    state.hudElement?.setMeetingState?.(state.pageMeetingState, isValidMeetingCode(state.meetingCode) ? state.meetingCode : '');

    if (state.transcript.length > 0) {
      persistSessionNow();
    }
    if (wasInCall || state.sinkStarted) {
      syncCurrentSessionToSink('left_call');
    }
  }

  function syncCallLifecycleState() {
    const nextPageState = getPageMeetingState();
    const validCode = isValidMeetingCode(state.meetingCode);
    const prevPageState = state.pageMeetingState;
    state.pageMeetingState = nextPageState;

    if (prevPageState !== nextPageState) {
      state.hudElement?.setMeetingState?.(nextPageState, validCode ? state.meetingCode : '');
    }

    if (!state.sessionId || !validCode) {
      state.inCall = false;
      disconnectCaptionObserver();
      return;
    }

    const inCallNow = nextPageState === 'in_meeting';
    if (!inCallNow && state.leaveClickedAt) {
      state.leaveClickedAt = 0;
    }

    const wasInCall = state.inCall;

    if (!wasInCall && inCallNow) {
      if (state.leaveClickedAt && (Date.now() - state.leaveClickedAt) < 5000) {
        return;
      }
      state.leaveClickedAt = 0;
      state.inCall = true;
      state.sinkStarted = true;
      state.lastHeartbeatAt = Date.now();
      const resolved = resolveMeetingTitle(state.meetingCode);
      if (resolved) {
        state.meetingTitle = resolved;
      }
      detectSelfIdentity();
      state.hudElement?.setMeetingState?.('in_meeting', state.meetingCode);
      // Immediately create/update Obsidian stub note at call start (even with 0 utterances)
      syncCurrentSessionToSink('live');
      return;
    }

    if (wasInCall && !inCallNow) {
      handleExplicitLeaveAction(false);
      return;
    }

    if (!inCallNow) {
      disconnectCaptionObserver();
    }

    if (state.inCall && (Date.now() - state.lastHeartbeatAt) >= SINK_HEARTBEAT_INTERVAL_MS) {
      state.lastHeartbeatAt = Date.now();
      syncCurrentSessionToSink('live');
    }
  }

  let routeTransitionPromise = Promise.resolve();
  function handleRouteChange(nextCode) {
    routeTransitionPromise = routeTransitionPromise.then(async () => {
      if (nextCode === state.meetingCode) return;

      clearSinkLiveDebounce();
      if (persistTimeout) {
        clearTimeout(persistTimeout);
        persistTimeout = null;
      }

      if (state.sessionId && isValidMeetingCode(state.meetingCode)) {
        if (state.transcript.length > 0) {
          await persistSessionNow();
        }
        if (state.inCall) {
          await syncCurrentSessionToSink('left_call');
        }
      }

      disconnectCaptionObserver();
      state.seenElementMap = new WeakMap();
      state.inCall = false;
      state.captionsActive = false;
      state.sinkStarted = false;
      state.syncedUpdatedAt = 0;
      state.noteRelPath = '';
      state.lastSyncedTitle = '';
      state.lastHeartbeatAt = 0;
      state.leaveClickedAt = 0;
      state.transcript = [];

      await initSession(nextCode);
      syncCallLifecycleState();
      syncMeetingTitle();
      detectSelfIdentity();
      state.hudElement?.setMeetingState?.(state.pageMeetingState, isValidMeetingCode(state.meetingCode) ? state.meetingCode : '');
      state.hudElement?.setSelfIdentity?.(state.selfIdentity, state.selfFormat, state.customSelfName);
      state.hudElement?.refreshHistory?.();
      ensureCaptionsOn();
      setupCaptionObserver();
    }).catch((err) => {
      console.warn('[MeetTranscript] Route transition error:', err);
    });
    return routeTransitionPromise;
  }

  // --- Caption Enforcer (Accessibility-Based Selectors) ---
  const ACCESSIBILITY_CAPTION_SELECTORS = [
    // Scoped to toolbar/call controls if present
    '[aria-label*="call control" i] button[aria-label*="caption" i]:not([aria-label*="setting" i]):not([aria-label*="jump" i]):not([aria-label*="recent" i])',
    '[role="toolbar"] button[aria-label*="caption" i]:not([aria-label*="setting" i]):not([aria-label*="jump" i]):not([aria-label*="recent" i])',
    '[role="region"] button[aria-label*="caption" i]:not([aria-label*="setting" i]):not([aria-label*="jump" i]):not([aria-label*="recent" i])',
    // Global accessibility button selectors
    'button[aria-label*="caption" i]:not([aria-label*="setting" i]):not([aria-label*="jump" i]):not([aria-label*="recent" i])',
    '[role="button"][aria-label*="caption" i]:not([aria-label*="setting" i]):not([aria-label*="jump" i]):not([aria-label*="recent" i])',
    'button[data-tooltip*="caption" i]:not([data-tooltip*="setting" i])',
    '[role="button"][data-tooltip*="caption" i]:not([data-tooltip*="setting" i])'
  ].join(', ');

  function findCaptionButton() {
    return document.querySelector(ACCESSIBILITY_CAPTION_SELECTORS);
  }

  function isCaptionButtonOff(btn) {
    if (!btn) return false;
    const pressed = btn.getAttribute('aria-pressed');
    const label = (btn.getAttribute('aria-label') || btn.getAttribute('data-tooltip') || '').toLowerCase();

    // 1. Explicit WAI-ARIA aria-pressed state
    if (pressed === 'false') return true;
    if (pressed === 'true') return false;

    // 2. Semantic action label (e.g. "Turn on captions (c)" vs "Turn off captions (c)")
    if (label.includes('turn on') || label.includes('activer') || label.includes('activar') || label.includes('aktiver')) {
      return true;
    }
    if (label.includes('turn off') || label.includes('désactiver') || label.includes('desactivar') || label.includes('deaktiver')) {
      return false;
    }

    // 3. Fallback check for glyph icon
    const iconText = (btn.querySelector('i')?.textContent || '').trim().toLowerCase();
    if (iconText.includes('closed_caption_off')) return true;
    if (iconText === 'closed_caption') return false;

    return false;
  }

  function ensureCaptionsOn() {
    if (!isValidMeetingCode(state.meetingCode) || state.pageMeetingState !== 'in_meeting') return;
    if (!isCurrentlyInCall() || isPostCallScreen()) return;

    const btn = findCaptionButton();
    if (btn) {
      const isOff = isCaptionButtonOff(btn);

      if (isOff) {
        console.log('[MeetTranscript] Captions are OFF per accessibility attributes. Auto-enabling...');
        btn.click();
        state.captionsActive = true;
      } else {
        // Captions are already ON — do NOT click (clicking would toggle them off)
        state.captionsActive = true;
      }

      state.hudElement?.setCaptionsActive(state.captionsActive);
    }
  }

  // --- Caption Parsing & Extraction (Accessibility Region) ---
  function findCaptionContainer() {
    return document.querySelector('[role="region"][aria-label*="caption" i]') ||
           document.querySelector('[aria-live="polite"][aria-label*="caption" i]') ||
           document.querySelector('[aria-live="assertive"][aria-label*="caption" i]');
  }

  function parseCaptionBlock(blockEl) {
    if (!blockEl || blockEl.nodeType !== Node.ELEMENT_NODE) return null;

    let speaker = '';
    const speakerEl = blockEl.querySelector('.KcIKyf, .jxFHg, span.NWpY1d, [data-sender-name]');
    if (speakerEl) {
      speaker = speakerEl.textContent.trim();
    }

    // Accessibility Tree fallback: Image alt text
    if (!speaker) {
      const altImg = blockEl.querySelector('img[alt]');
      if (altImg) {
        const alt = (altImg.getAttribute('alt') || '').trim();
        if (alt && !/avatar|photo|profile|picture/i.test(alt)) {
          speaker = alt;
        }
      }
    }

    let avatar = '';
    const imgEl = blockEl.querySelector('img.Z6byG, img.r6DyN, .adE6rb img') || blockEl.querySelector('img[src]');
    if (imgEl) {
      avatar = (typeof imgEl.getAttribute === 'function' ? imgEl.getAttribute('src') : '') || imgEl.src || '';
    }

    // Normalize self speaker ("You" -> detected user name or email)
    if (isSelfSpeaker(speaker)) {
      speaker = getSelfSpeakerName();
      if (!avatar && state.selfIdentity?.avatar) {
        avatar = state.selfIdentity.avatar;
      }
    }

    let text = '';
    const textNodes = blockEl.querySelectorAll('.ygicle, .VbkSUe, [jsname="YSxPC"]');
    if (textNodes.length) {
      text = Array.from(textNodes).map(n => n.textContent).join(' ');
    } else {
      const clone = blockEl.cloneNode(true);
      if (typeof clone.querySelectorAll === 'function') {
        const toRemove = clone.querySelectorAll('.KcIKyf, .jxFHg, span.NWpY1d, [data-sender-name], img');
        toRemove.forEach(el => el.remove());
      }
      text = clone.textContent || '';
    }

    text = normalizeText(text);
    if (!text || text === 'Jump to bottom' || text.includes('arrow_downward')) {
      return null;
    }

    return { speaker: speaker || 'Unknown', avatar, text };
  }

  // Reconciles incoming caption blocks with split resilience
  function reconcileEntry(parsed, blockEl) {
    const existingTracking = state.seenElementMap.get(blockEl);
    const now = Date.now();

    // Guard: DOM Element Recycling
    if (existingTracking) {
      if (existingTracking.speaker !== parsed.speaker) {
        state.seenElementMap.delete(blockEl);
      } else {
        const boundEntry = existingTracking.entry;
        if (boundEntry.text !== parsed.text) {
          boundEntry.text = parsed.text;
          if (!boundEntry.startMs) boundEntry.startMs = now;
          if (!boundEntry.timestamp) boundEntry.timestamp = getTimestampString(new Date(boundEntry.startMs));
          boundEntry.endMs = now;
          return boundEntry;
        }
        return null;
      }
    }

    const lastEntry = state.transcript[state.transcript.length - 1];

    // Same speaker continuation / extension
    if (lastEntry && lastEntry.speaker === parsed.speaker) {
      const cleanIncoming = stripBoundaryOverlap(lastEntry.text, parsed.text);

      if (cleanIncoming.startsWith(lastEntry.text) || cleanIncoming.length > lastEntry.text.length) {
        lastEntry.text = cleanIncoming;
        if (!lastEntry.startMs) lastEntry.startMs = now;
        if (!lastEntry.timestamp) lastEntry.timestamp = getTimestampString(new Date(lastEntry.startMs));
        lastEntry.endMs = now;
        state.seenElementMap.set(blockEl, { entry: lastEntry, speaker: parsed.speaker });
        return lastEntry;
      }

      if (lastEntry.text.startsWith(cleanIncoming) && cleanIncoming.length > 0) {
        return null;
      }

      // Check if ASR split an existing sentence
      const combined = `${lastEntry.text} ${cleanIncoming}`.trim();
      lastEntry.text = combined;
      if (!lastEntry.startMs) lastEntry.startMs = now;
      if (!lastEntry.timestamp) lastEntry.timestamp = getTimestampString(new Date(lastEntry.startMs));
      lastEntry.endMs = now;
      state.seenElementMap.set(blockEl, { entry: lastEntry, speaker: parsed.speaker });
      return lastEntry;
    }

    // New speaker turn
    const cleanText = lastEntry ? stripBoundaryOverlap(lastEntry.text, parsed.text) : parsed.text;
    if (!cleanText) return null;

    const newEntry = {
      id: `${now}-${Math.random().toString(36).substr(2, 6)}`,
      speaker: parsed.speaker,
      avatar: parsed.avatar,
      timestamp: getTimestampString(new Date(now)),
      startMs: now,
      endMs: now + 1200,
      text: cleanText
    };

    state.transcript.push(newEntry);
    state.seenElementMap.set(blockEl, { entry: newEntry, speaker: parsed.speaker });
    return newEntry;
  }

  function processCaptionContainer(container) {
    if (!isValidMeetingCode(state.meetingCode) || state.pageMeetingState !== 'in_meeting') return;
    const blocks = Array.from(container.children).filter(el => {
      return el.nodeType === Node.ELEMENT_NODE &&
             !el.querySelector('button, [role="button"]') &&
             !el.classList.contains('UywwFc-LgbsSe');
    });

    let updated = false;
    for (const blockEl of blocks) {
      const parsed = parseCaptionBlock(blockEl);
      if (!parsed) continue;

      const changed = reconcileEntry(parsed, blockEl);
      if (changed) {
        updated = true;
      }
    }

    if (updated) {
      state.hudElement?.updateTranscript(state.transcript);
      persistSessionDebounced();
      if (state.inCall) {
        scheduleSinkLiveSync();
      }
    }
  }

  function setupCaptionObserver() {
    if (!isValidMeetingCode(state.meetingCode) || state.pageMeetingState !== 'in_meeting') {
      disconnectCaptionObserver();
      return;
    }
    const container = findCaptionContainer();
    if (!container) {
      disconnectCaptionObserver();
      return;
    }
    if (container === state.observedContainer) return;

    disconnectCaptionObserver();

    state.observedContainer = container;
    processCaptionContainer(container);

    state.observer = new MutationObserver(() => {
      processCaptionContainer(container);
    });

    state.observer.observe(container, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  // --- Export Formatters ---
  function formatSessionMarkdown(session) {
    const lines = [];
    const code = session.meetingCode || 'meet-call';
    const rawClean = cleanMeetingTitle(session.title, code);
    const cleanT = (rawClean && !isStaticMeetUiTitle(rawClean)) ? rawClean : '';
    const title = cleanT ? `${cleanT} (${code})` : (session.title || code);
    const dateStr = session.startTime ? getDateString(new Date(session.startTime)) : getDateString();
    const utterances = session.utterances || [];

    lines.push(`# Google Meet Transcript: ${title}`);
    lines.push(`**Meeting Code:** \`${code}\``);
    lines.push(`**Date:** ${dateStr}`);
    if (session.startTime) {
      lines.push(`**Started:** ${new Date(session.startTime).toLocaleTimeString()}`);
    }
    if (session.lastUpdated) {
      lines.push(`**Last Active:** ${new Date(session.lastUpdated).toLocaleTimeString()}`);
    }
    lines.push(`**Recorded Utterances:** ${utterances.length}`);
    lines.push('\n---\n');

    for (const entry of utterances) {
      const speaker = resolveExportSpeaker(entry.speaker);
      lines.push(`### [${entry.timestamp}] ${speaker}`);
      lines.push(`${entry.text}\n`);
    }

    return lines.join('\n');
  }

  function formatSessionJSON(session) {
    const code = session.meetingCode || 'meet-call';
    const rawClean = cleanMeetingTitle(session.title, code);
    const cleanT = (rawClean && !isStaticMeetUiTitle(rawClean)) ? rawClean : '';
    const out = {
      sessionId: session.id,
      meetingTitle: cleanT || session.title || 'Google Meet',
      meetingCode: code,
      startTime: session.startTime,
      lastUpdated: session.lastUpdated,
      generatedAt: new Date().toISOString(),
      utterances: (session.utterances || []).map(entry => {
        const speaker = resolveExportSpeaker(entry.speaker);
        return speaker !== entry.speaker ? { ...entry, speaker } : entry;
      })
    };
    return JSON.stringify(out, null, 2);
  }

  function formatVttTimestamp(ms) {
    const clamped = Math.max(0, Math.floor(ms));
    const hours = Math.floor(clamped / 3600000).toString().padStart(2, '0');
    const mins = Math.floor((clamped % 3600000) / 60000).toString().padStart(2, '0');
    const secs = Math.floor((clamped % 60000) / 1000).toString().padStart(2, '0');
    const millis = Math.floor(clamped % 1000).toString().padStart(3, '0');
    return `${hours}:${mins}:${secs}.${millis}`;
  }

  function formatSessionWebVTT(session) {
    const lines = ['WEBVTT', ''];
    const utterances = session.utterances || [];
    if (!utterances.length) return lines.join('\n');

    const sessionStartTime = session.startTime || (utterances[0]?.startMs || Date.now());
    let prevEndMs = 0;

    for (let i = 0; i < utterances.length; i++) {
      const entry = utterances[i];
      const rawSpeaker = resolveExportSpeaker(entry.speaker);
      const speaker = (rawSpeaker || 'Speaker').trim().replace(/[<>]/g, '');
      const text = (entry.text || '').trim();
      if (!text) continue;

      const wordCount = text.split(/\s+/).length;
      const estimatedDuration = Math.max(1200, wordCount * 280);
      const duration = (typeof entry.endMs === 'number' && entry.endMs > entry.startMs)
        ? Math.max(800, entry.endMs - entry.startMs)
        : estimatedDuration;

      let startMs;
      if (typeof entry.startMs === 'number' && entry.startMs >= sessionStartTime) {
        startMs = entry.startMs - sessionStartTime;
      } else {
        // Fallback for older sessions without startMs
        startMs = prevEndMs + 200;
      }

      // Enforce strictly monotonic non-overlapping cues without collapsing duration
      if (startMs < prevEndMs) {
        startMs = prevEndMs + 50;
      }
      const endMs = startMs + duration;
      prevEndMs = endMs;

      // Timing
      lines.push(`${formatVttTimestamp(startMs)} --> ${formatVttTimestamp(endMs)}`);
      // Standard WebVTT voice tag (natively parsed by Anarlog and media players)
      lines.push(`<v ${speaker}>${text}</v>`);
      lines.push(''); // Blank line separator
    }

    return lines.join('\n');
  }

  function downloadFile(filename, content, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 200);
  }

  // --- HUD Mounting (Custom Element + Isolated Content-World Fallback) ---
  function mountHUD() {
    let hud = document.querySelector(TAG_NAME);
    if (!hud) {
      hud = document.createElement(TAG_NAME);
      initPanelController(hud);
      document.body.appendChild(hud);
      if (!hud.__meetTranscriptMounted) {
        hud.mount();
      }
    } else {
      initPanelController(hud);
      if (!hud.__meetTranscriptMounted) {
        hud.mount();
      }
    }
    state.hudElement = hud;

    if (!hud.__meetTranscriptListenersBound) {
      hud.addEventListener('transcript-export', (e) => {
        const format = e.detail?.format;
        const currentSessionData = {
          id: state.sessionId,
          meetingCode: state.meetingCode,
          title: getBestSessionTitle(state.meetingCode, state.meetingTitle),
          startTime: state.sessionStartTime,
          lastUpdated: state.lastUpdated,
          utterances: state.transcript
        };

        if (format === 'copy-markdown') {
          const md = formatSessionMarkdown(currentSessionData);
          navigator.clipboard.writeText(md).then(() => hud.showToast('Markdown copied to clipboard!'));
        } else if (format === 'copy-vtt') {
          const vtt = formatSessionWebVTT(currentSessionData);
          navigator.clipboard.writeText(vtt).then(() => hud.showToast('WebVTT copied for Anarlog!'));
        } else if (format === 'download-vtt') {
          const vtt = formatSessionWebVTT(currentSessionData);
          downloadFile(getExportFilename(currentSessionData, 'vtt'), vtt, 'text/vtt;charset=utf-8');
          hud.showToast('WebVTT downloaded.');
        } else if (format === 'download-markdown') {
          const md = formatSessionMarkdown(currentSessionData);
          downloadFile(getExportFilename(currentSessionData, 'md'), md, 'text/markdown');
          hud.showToast('Markdown downloaded.');
        } else if (format === 'download-json') {
          const json = formatSessionJSON(currentSessionData);
          downloadFile(getExportFilename(currentSessionData, 'json'), json, 'application/json');
          hud.showToast('JSON downloaded.');
        }
      });

      hud.addEventListener('sink-open-note', () => {
        openCurrentSessionNote();
      });

      hud.addEventListener('sink-config-changed', (e) => {
        const cfg = e.detail?.config || loadSinkConfig();
        updateHudSinkState();
        if (e.detail?.announce) {
          hud.showToast(cfg.enabled ? 'Sink settings saved (Auto-sync ON)' : 'Sink settings saved (Auto-sync OFF)');
        }
        if (cfg.enabled && e.detail?.sync !== false) {
          syncHistoryBackfill({ manual: false });
        }
      });

      hud.addEventListener('sink-sync-history', async () => {
        const res = await syncHistoryBackfill({ forceAll: true, manual: true });
        if (res.synced > 0 && res.updatedTitles > 0) {
          hud.showToast(`Synced ${res.synced} session(s) and updated ${res.updatedTitles} title(s)`);
        } else if (res.synced > 0) {
          hud.showToast(`Synced ${res.synced} session(s) to Obsidian`);
        } else if (res.updatedTitles > 0) {
          hud.showToast(`Updated ${res.updatedTitles} meeting title(s) from Obsidian`);
        } else if (state.sinkReachable === false) {
          hud.showToast('meet-sink offline (run: meet-sink service status)');
        } else {
          hud.showToast('No sessions needed syncing.');
        }
      });

      hud.addEventListener('toggle-self-format', () => {
        const prevSelfName = getSelfSpeakerName();
        state.selfFormat = state.selfFormat === 'name' ? 'email' : 'name';
        try {
          if (typeof localStorage !== 'undefined') {
            localStorage.setItem('meet_self_format', state.selfFormat);
          }
        } catch {}
        applySelfIdentityToTranscript(prevSelfName);
        hud.showToast(`Speaking as: ${getSelfSpeakerName()} (${state.selfFormat})`);
      });

      hud.addEventListener('customize-self-name', () => {
        const prevSelfName = getSelfSpeakerName();
        const current = state.customSelfName || prevSelfName;
        const entered = typeof prompt === 'function'
          ? prompt('Enter your custom speaker name for transcripts (leave blank to use auto-detected account):', current)
          : null;
        if (entered !== null) {
          state.customSelfName = entered.trim();
          try {
            if (typeof localStorage !== 'undefined') {
              if (state.customSelfName) {
                localStorage.setItem('meet_custom_self_name', state.customSelfName);
              } else {
                localStorage.removeItem('meet_custom_self_name');
              }
            }
          } catch {}
          applySelfIdentityToTranscript(prevSelfName);
          hud.showToast(`Custom speaker name set: ${getSelfSpeakerName()}`);
        }
      });

      hud.__meetTranscriptListenersBound = true;
    }

    hud.setMeetingState?.(state.pageMeetingState, isValidMeetingCode(state.meetingCode) ? state.meetingCode : '');
    hud.setSelfIdentity?.(state.selfIdentity, state.selfFormat, state.customSelfName);
    hud.updateTranscript(state.transcript);
    hud.setCaptionsActive(state.captionsActive);
    updateHudSinkState();
  }

  // --- Flush on Page Hide / Unload ---
  function handlePageUnload() {
    const now = Date.now();
    if (now - state.lastPageUnloadSentAt < 1000) return;
    state.lastPageUnloadSentAt = now;

    clearSinkLiveDebounce();
    persistSessionNow();

    if (state.sessionId && isValidMeetingCode(state.meetingCode) && (state.sinkStarted || state.transcript.length > 0)) {
      syncCurrentSessionToSink('page_unload');
    }
  }

  function checkRouteChange() {
    const nextCode = getMeetingCode() || 'meet-call';
    if (nextCode !== state.meetingCode) {
      handleRouteChange(nextCode);
      return true;
    }
    return false;
  }

  // --- Main Initialization ---
  async function init() {
    state.pageMeetingState = getPageMeetingState();
    await MeetDB.migrateLegacyStorage();
    await initSession();
    mountHUD();
    syncCallLifecycleState();
    detectSelfIdentity();
    ensureCaptionsOn();
    setupCaptionObserver();
    setupTitleObserver();

    state.lastBackfillAt = Date.now();
    setTimeout(() => {
      syncHistoryBackfill({ manual: false });
    }, 2000);

    // Lightweight periodic check (1.5s): handles SPA route transitions, continuous title sync,
    // 4-state call lifecycle transitions, self-identity detection, caption enforcement, HUD resilience, and 30s backfill/heartbeat
    setInterval(() => {
      if (checkRouteChange()) {
        return;
      }

      syncMeetingTitle();
      syncCallLifecycleState();
      if (state.pageMeetingState === 'in_meeting' || state.pageMeetingState === 'waiting_room') {
        if (!state.selfIdentity.name || !state.selfIdentity.email) {
          detectSelfIdentity();
        }
      }
      ensureCaptionsOn();
      setupCaptionObserver();
      if (!document.querySelector(TAG_NAME)) {
        mountHUD();
      }

      if ((Date.now() - state.lastBackfillAt) >= SINK_HEARTBEAT_INTERVAL_MS) {
        syncHistoryBackfill({ manual: false });
      }
    }, 1500);
  }

  if (globalThis.__MEET_TRANSCRIPT_TEST_HOOK__) {
    globalThis.__MEET_TRANSCRIPT_EXPORTS__ = {
      cleanMeetingTitle,
      isValidMeetingCode,
      isStaticMeetUiTitle,
      resolveMeetingTitle,
      getMeetingCode,
      isCurrentlyInCall,
      isPostCallScreen,
      getPageMeetingState,
      isSelfSpeaker,
      stripBoundaryOverlap,
      formatSessionWebVTT,
      formatSessionMarkdown,
      getExportFilename
    };
  }

  if (typeof document !== 'undefined' && typeof window !== 'undefined') {
    registerCustomElement();

    window.addEventListener('pagehide', handlePageUnload);
    window.addEventListener('beforeunload', handlePageUnload);
    window.addEventListener('popstate', () => {
      checkRouteChange();
    });
    window.addEventListener('hashchange', () => {
      setTimeout(checkRouteChange, 50);
    });
    if (window.navigation && typeof window.navigation.addEventListener === 'function') {
      window.navigation.addEventListener('currententrychange', () => {
        setTimeout(checkRouteChange, 50);
      });
    }

    // Capture explicit "Leave call" clicks immediately before DOM teardown
    document.addEventListener('click', (e) => {
      const target = e.target;
      const leaveBtn = target && typeof target.closest === 'function'
        ? target.closest('[aria-label*="Leave call" i]')
        : null;
      if (leaveBtn) {
        handleExplicitLeaveAction(true);
      }
    }, { capture: true });

    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }
})();
