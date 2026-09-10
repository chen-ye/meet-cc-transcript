// ==UserScript==
// @name         Google Meet Auto-Captions & Transcript Recorder
// @namespace    https://github.com/cye/meet-transcript
// @version      1.6.1
// @description  Encapsulated Web Component with IndexedDB session persistence, history browser, batch pruning, and split-resilient caption streaming.
// @author       cye
// @match        https://meet.google.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const SCRIPT_VERSION = (typeof GM_info !== 'undefined' && GM_info?.script?.version) ? GM_info.script.version : '1.6.1';
  const TAG_NAME = 'meet-transcript-panel-v5';
  const SESSION_INACTIVITY_LIMIT_MS = 30 * 60 * 1000; // 30 minutes of inactivity since last update

  // --- Trusted Types Helper (Google Meet CSP Compliance) ---
  const ttPolicy = (function () {
    if (typeof window === 'undefined' || !window.trustedTypes) return null;
    if (window.__meet_transcript_tt_policy) return window.__meet_transcript_tt_policy;
    try {
      const p = window.trustedTypes.createPolicy('meet-transcript-policy-v' + Math.random().toString(36).slice(2), {
        createHTML: (s) => s
      });
      window.__meet_transcript_tt_policy = p;
      return p;
    } catch {
      try {
        if (window.trustedTypes.defaultPolicy) {
          return window.trustedTypes.defaultPolicy;
        }
        return window.trustedTypes.createPolicy('default', {
          createHTML: (s) => s
        });
      } catch {
        return null;
      }
    }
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

  function escapeHTML(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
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

  // --- Title & Filename Utilities ---
  function cleanMeetingTitle(rawTitle, meetingCode) {
    if (!rawTitle) return '';
    let clean = String(rawTitle).trim();
    // Strip common Google Meet prefixes & suffixes:
    // "Meet - Design Retrospective" -> "Design Retrospective"
    // "Google Meet - Design Retrospective" -> "Design Retrospective"
    // "Design Retrospective - Google Meet" -> "Design Retrospective"
    clean = clean.replace(/^Google Meet\s*[-–—:]?\s*/i, '');
    clean = clean.replace(/^Meet\s*[-–—:]\s*/i, '');
    clean = clean.replace(/\s*[-–—:]\s*Google Meet$/i, '');
    clean = clean.replace(/\s*[-–—:]\s*Meet$/i, '');
    clean = clean.trim();

    const code = (meetingCode || '').toLowerCase().trim();
    if (!clean || clean.toLowerCase() === 'google meet' || clean.toLowerCase() === 'meet' || (code && clean.toLowerCase() === code)) {
      return '';
    }
    return clean;
  }

  function getMeetingCode() {
    return (typeof window !== 'undefined' && window.location && window.location.pathname)
      ? window.location.pathname.replace(/^\/+/, '').split('?')[0]
      : '';
  }

  function resolveMeetingTitle(meetingCode) {
    const code = meetingCode || getMeetingCode();

    // 1. Google Meet DOM event title element in top-left bar
    const domEl = document.querySelector('[jsname="NeC6gb"]') || document.querySelector('.u6vdEc');
    if (domEl) {
      const domText = cleanMeetingTitle(domEl.textContent, code);
      if (domText) return domText;
    }

    // 2. Parse document.title
    if (document.title) {
      const docText = cleanMeetingTitle(document.title, code);
      if (docText) return docText;
    }

    return '';
  }

  function getExportFilename(session, ext) {
    const code = session?.meetingCode || 'meet-call';
    const rawTitle = session?.title || '';
    const cleanTitle = cleanMeetingTitle(rawTitle, code);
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
        if (!window.indexedDB) {
          return reject(new Error('IndexedDB not supported'));
        }
        const req = indexedDB.open(this.DB_NAME, this.DB_VERSION);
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
        return await new Promise((resolve, reject) => {
          const tx = db.transaction(this.STORE_NAME, 'readwrite');
          const store = tx.objectStore(this.STORE_NAME);
          const req = store.put(session);
          req.onsuccess = () => resolve();
          req.onerror = () => reject(req.error);
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error || new Error('Transaction aborted'));
        });
      } catch (err) {
        console.warn('[MeetTranscript] saveSession falling back to localStorage:', err);
        this._saveFallback(session);
      }
    },

    async updateSessionTitle(id, title) {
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
              session.title = title;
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
      this._updateTitleFallback(id, title);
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
        return this._getFallback(id);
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
        return this._getLatestFallback(meetingCode);
      }
    },

    async listSessions() {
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
        console.warn('[MeetTranscript] listSessions using localStorage fallback:', err);
        sessions = this._listFallback();
      }

      // Merge any sessions from localStorage fallback not yet in IndexedDB
      const fallbackSessions = this._listFallback();
      const existingIds = new Set(sessions.map(s => s.id));
      for (const fs of fallbackSessions) {
        if (!existingIds.has(fs.id)) {
          sessions.push(fs);
          existingIds.add(fs.id);
        }
      }

      // Filter out empty ghost sessions (0 utterances) and sort descending by lastUpdated
      const validSessions = sessions.filter(s => {
        const count = s.utterances ? s.utterances.length : (s.utteranceCount || 0);
        return count > 0;
      });

      validSessions.sort((a, b) => (b.lastUpdated || 0) - (a.lastUpdated || 0));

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
        // Continue to fallback
      }
      this._deleteFallback(id);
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
        // Continue to fallback
      }
      ids.forEach(id => this._deleteFallback(id));
    },

    async migrateLegacyStorage() {
      // 1. Scan sessionStorage for any gmeet_transcript_*
      try {
        for (let i = 0; i < sessionStorage.length; i++) {
          const key = sessionStorage.key(i);
          if (key && key.startsWith('gmeet_transcript_')) {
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
                console.log(`[MeetTranscript] Migrated legacy sessionStorage transcript for ${code} (${utterances.length} lines)`);
              }
            }
          }
        }
      } catch (e) {
        console.warn('[MeetTranscript] sessionStorage legacy scan failed:', e);
      }

      // 2. Scan localStorage for any gmeet_transcript_*
      try {
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i);
          if (key && key.startsWith('gmeet_transcript_')) {
            const code = key.replace('gmeet_transcript_', '');
            const raw = localStorage.getItem(key);
            if (!raw) continue;
            const utterances = JSON.parse(raw);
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
                console.log(`[MeetTranscript] Migrated legacy localStorage transcript for ${code} (${utterances.length} lines)`);
              }
            }
          }
        }
      } catch (e) {
        console.warn('[MeetTranscript] localStorage legacy scan failed:', e);
      }
    },

    // --- LocalStorage Fallback Helpers ---
    _saveFallback(session) {
      try {
        const key = `meet_session_${session.id}`;
        localStorage.setItem(key, JSON.stringify(session));
        let index = JSON.parse(localStorage.getItem('meet_session_index') || '[]');
        if (!index.includes(session.id)) {
          index.unshift(session.id);
          localStorage.setItem('meet_session_index', JSON.stringify(index));
        }
      } catch {}
    },
    _getFallback(id) {
      try {
        const raw = localStorage.getItem(`meet_session_${id}`);
        return raw ? JSON.parse(raw) : null;
      } catch { return null; }
    },
    _getLatestFallback(meetingCode) {
      const list = this._listFallback();
      const matching = list.filter(s => s.meetingCode === meetingCode);
      if (!matching.length) return null;
      return this._getFallback(matching[0].id);
    },
    _listFallback() {
      try {
        const index = JSON.parse(localStorage.getItem('meet_session_index') || '[]');
        const sessions = [];
        for (const id of index) {
          const s = this._getFallback(id);
          if (s) {
            sessions.push({
              id: s.id,
              meetingCode: s.meetingCode,
              title: s.title,
              startTime: s.startTime,
              lastUpdated: s.lastUpdated,
              utteranceCount: s.utterances ? s.utterances.length : (s.utteranceCount || 0),
              utterances: s.utterances || []
            });
          }
        }
        return sessions;
      } catch { return []; }
    },
    _deleteFallback(id) {
      try {
        localStorage.removeItem(`meet_session_${id}`);
        let index = JSON.parse(localStorage.getItem('meet_session_index') || '[]');
        index = index.filter(x => x !== id);
        localStorage.setItem('meet_session_index', JSON.stringify(index));
      } catch {}
    },
    _updateTitleFallback(id, title) {
      try {
        const key = `meet_session_${id}`;
        const raw = localStorage.getItem(key);
        if (raw) {
          const session = JSON.parse(raw);
          session.title = title;
          localStorage.setItem(key, JSON.stringify(session));
        }
      } catch {}
    }
  };

  // ==========================================
  // Web Component: <meet-transcript-panel-v5>
  // ==========================================
  class MeetTranscriptPanel extends HTMLElement {
    constructor() {
      super();
      this.attachShadow({ mode: 'open' });
      this._transcript = [];
      this._renderedCards = new Map();
      this._captionsActive = false;
      this._isDrawerOpen = false;
      this._activeTab = 'live'; // 'live' | 'history'
      this._historySessions = [];
      this._selectedSessionIds = new Set();
      this._inspectedSession = null;
      this._searchFilter = '';
    }

    connectedCallback() {
      this.render();
      this.attachListeners();
      this.refreshHistory();
    }

    setCaptionsActive(active) {
      this._captionsActive = active;
      const dot = this.shadowRoot.getElementById('status-dot');
      if (dot) {
        dot.classList.toggle('off', !active);
        dot.setAttribute('title', active ? 'Captions are ON' : 'Captions are OFF');
      }
    }

    updateTranscript(entries) {
      this._transcript = entries;
      const countEl = this.shadowRoot.getElementById('entry-count');
      if (countEl) {
        countEl.textContent = `${entries.length} line${entries.length === 1 ? '' : 's'}`;
      }
      const liveBadge = this.shadowRoot.getElementById('live-tab-badge');
      if (liveBadge) {
        liveBadge.textContent = entries.length;
      }
      if (this._isDrawerOpen && this._activeTab === 'live') {
        this.syncDrawerEntries();
      }
    }

    showToast(message) {
      const container = this.shadowRoot.getElementById('toast-container');
      if (!container) return;

      const toast = document.createElement('div');
      toast.className = 'hud-toast';
      toast.textContent = message;
      container.appendChild(toast);

      setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(8px)';
        setTimeout(() => toast.remove(), 350);
      }, 2500);
    }

    render() {
      const css = `
        :host {
          position: fixed;
          bottom: 84px;
          left: 20px;
          z-index: 100000;
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
          font-size: 13px;
          color: #f1f3f4;
          user-select: none;
          -webkit-font-smoothing: antialiased;
        }

        .hud-pill {
          display: inline-flex;
          align-items: center;
          gap: 8px;
          background: rgba(32, 33, 36, 0.94);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          padding: 6px 12px;
          border-radius: 24px;
          border: 1px solid rgba(255, 255, 255, 0.14);
          box-shadow: 0 6px 20px rgba(0, 0, 0, 0.4);
          transition: all 0.2s ease;
        }

        .hud-pill:hover {
          border-color: rgba(255, 255, 255, 0.24);
        }

        .status-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background-color: #34a853;
          box-shadow: 0 0 8px rgba(52, 168, 83, 0.8);
          transition: background-color 0.3s, box-shadow 0.3s;
          flex-shrink: 0;
        }

        .status-dot.off {
          background-color: #ea4335;
          box-shadow: 0 0 8px rgba(234, 67, 53, 0.8);
        }

        .entry-count {
          font-weight: 500;
          color: #e8eaed;
          min-width: 60px;
        }

        .hud-btn {
          background: rgba(255, 255, 255, 0.08);
          color: #e8eaed;
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 14px;
          padding: 4px 10px;
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 4px;
          transition: all 0.15s ease;
          outline: none;
          white-space: nowrap;
        }

        .hud-btn:hover {
          background: rgba(255, 255, 255, 0.16);
          border-color: rgba(255, 255, 255, 0.25);
        }

        .hud-btn.primary {
          background: #1a73e8;
          border-color: #1a73e8;
          color: #ffffff;
        }

        .hud-btn.primary:hover {
          background: #1557b0;
        }

        .hud-btn.danger {
          background: rgba(234, 67, 53, 0.15);
          border-color: rgba(234, 67, 53, 0.35);
          color: #f28b82;
        }

        .hud-btn.danger:hover {
          background: rgba(234, 67, 53, 0.25);
          border-color: rgba(234, 67, 53, 0.55);
        }

        .hud-btn:disabled {
          opacity: 0.4;
          cursor: not-allowed;
        }

        /* Drawer container */
        .drawer {
          position: fixed;
          bottom: 132px;
          left: 20px;
          width: 440px;
          max-height: calc(100vh - 150px);
          height: 520px;
          background: rgba(32, 33, 36, 0.98);
          backdrop-filter: blur(16px);
          -webkit-backdrop-filter: blur(16px);
          border: 1px solid rgba(255, 255, 255, 0.16);
          border-radius: 16px;
          box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
          display: flex;
          flex-direction: column;
          overflow: hidden;
          transition: opacity 0.2s ease, transform 0.2s ease;
          user-select: text;
        }

        .drawer.hidden {
          opacity: 0;
          pointer-events: none;
          transform: translateY(12px) scale(0.98);
        }

        .drawer-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 10px 14px;
          background: rgba(255, 255, 255, 0.04);
          border-bottom: 1px solid rgba(255, 255, 255, 0.1);
          font-weight: 600;
          font-size: 13px;
        }

        .drawer-tabs {
          display: flex;
          gap: 6px;
        }

        .tab-btn {
          background: transparent;
          border: none;
          color: #9aa0a6;
          padding: 4px 10px;
          border-radius: 12px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          transition: all 0.15s;
        }

        .tab-btn.active {
          background: rgba(255, 255, 255, 0.12);
          color: #ffffff;
        }

        .badge {
          background: rgba(255, 255, 255, 0.15);
          padding: 1px 6px;
          border-radius: 10px;
          font-size: 10px;
        }

        .drawer-header-actions {
          display: flex;
          align-items: center;
          gap: 8px;
        }

        .version-badge {
          font-size: 11px;
          color: #9aa0a6;
          background: rgba(255, 255, 255, 0.06);
          border: 1px solid rgba(255, 255, 255, 0.1);
          border-radius: 10px;
          padding: 2px 7px;
          font-weight: 500;
          letter-spacing: 0.3px;
          user-select: none;
        }

        .hud-version-badge {
          font-size: 10px;
          padding: 1px 6px;
        }

        .drawer-body {
          flex: 1;
          overflow-y: auto;
          padding: 12px 14px;
          display: flex;
          flex-direction: column;
          gap: 10px;
          font-size: 13px;
          line-height: 1.45;
        }

        .drawer-body::-webkit-scrollbar {
          width: 6px;
        }

        .drawer-body::-webkit-scrollbar-thumb {
          background: rgba(255, 255, 255, 0.2);
          border-radius: 3px;
        }

        .entry-card {
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.06);
          padding: 9px 12px;
          border-radius: 10px;
          border-left: 3px solid #8ab4f8;
          transition: background 0.15s;
        }

        .entry-card:hover {
          background: rgba(255, 255, 255, 0.07);
        }

        .entry-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          margin-bottom: 5px;
          font-size: 11px;
          color: #9aa0a6;
        }

        .entry-speaker-group {
          display: flex;
          align-items: center;
          gap: 6px;
        }

        .entry-avatar {
          width: 18px;
          height: 18px;
          border-radius: 50%;
          object-fit: cover;
        }

        .entry-speaker {
          font-weight: 600;
          color: #8ab4f8;
        }

        .entry-text {
          color: #e8eaed;
          word-break: break-word;
        }

        /* History view styles */
        .history-toolbar {
          display: flex;
          flex-direction: column;
          padding: 8px 14px;
          background: rgba(255, 255, 255, 0.02);
          border-bottom: 1px solid rgba(255, 255, 255, 0.08);
          gap: 8px;
        }

        .history-toolbar-controls {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }

        .history-search {
          width: 100%;
          box-sizing: border-box;
          background: rgba(255, 255, 255, 0.08);
          border: 1px solid rgba(255, 255, 255, 0.12);
          border-radius: 8px;
          padding: 6px 10px;
          color: white;
          font-size: 11px;
          outline: none;
        }

        .history-search:focus {
          border-color: #8ab4f8;
        }

        .history-card {
          background: rgba(255, 255, 255, 0.04);
          border: 1px solid rgba(255, 255, 255, 0.08);
          border-radius: 10px;
          padding: 10px 12px;
          display: flex;
          flex-direction: column;
          gap: 6px;
        }

        .history-card:hover {
          border-color: rgba(255, 255, 255, 0.16);
          background: rgba(255, 255, 255, 0.06);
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
          color: #9aa0a6;
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
        }

        .history-preview {
          font-size: 11px;
          color: #bdc1c6;
          background: rgba(0, 0, 0, 0.25);
          border-left: 2px solid #8ab4f8;
          padding: 5px 8px;
          border-radius: 0 4px 4px 0;
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          cursor: pointer;
        }

        .history-preview:hover {
          color: #ffffff;
          background: rgba(0, 0, 0, 0.35);
        }

        .history-actions {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
          margin-top: 4px;
        }

        .inspect-bar {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 10px 14px;
          background: rgba(26, 115, 232, 0.15);
          border-bottom: 1px solid rgba(26, 115, 232, 0.3);
          font-size: 12px;
        }

        .inspect-bar-header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }

        .inspect-bar-actions {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
        }

        .empty-state {
          text-align: center;
          color: #9aa0a6;
          margin: auto 0;
          padding: 40px 10px;
        }

        #toast-container {
          position: fixed;
          bottom: 134px;
          left: 20px;
          display: flex;
          flex-direction: column;
          gap: 6px;
          pointer-events: none;
          z-index: 100001;
        }

        .hud-toast {
          background: #1a73e8;
          color: white;
          padding: 7px 14px;
          border-radius: 8px;
          font-size: 12px;
          font-weight: 500;
          box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
          transition: opacity 0.3s ease, transform 0.3s ease;
        }
      `;

      const html = `
        <style>${css}</style>
        <div class="hud-pill">
          <div id="status-dot" class="status-dot ${this._captionsActive ? '' : 'off'}" title="${this._captionsActive ? 'Captions ON' : 'Captions OFF'}"></div>
          <span id="entry-count" class="entry-count">${this._transcript.length} lines</span>
          <span class="version-badge hud-version-badge" title="Userscript version">v${SCRIPT_VERSION}</span>
          <button id="btn-toggle-drawer" class="hud-btn" title="Open live transcript viewer">👁️ View</button>
          <button id="btn-copy-vtt" class="hud-btn primary" title="Copy WebVTT transcript for Anarlog import">📋 VTT</button>
          <button id="btn-download-vtt" class="hud-btn" title="Download WebVTT file for Anarlog import">📥 VTT</button>
          <button id="btn-copy-md" class="hud-btn" title="Copy Markdown formatted transcript">📋 MD</button>
          <button id="btn-download-md" class="hud-btn" title="Download Markdown file">📥 MD</button>
          <button id="btn-download-json" class="hud-btn" title="Download JSON file">📥 JSON</button>
        </div>

        <div id="drawer" class="drawer hidden">
          <div class="drawer-header">
            <div class="drawer-tabs">
              <button id="tab-live" class="tab-btn ${this._activeTab === 'live' ? 'active' : ''}">
                🔴 Live Call <span id="live-tab-badge" class="badge">${this._transcript.length}</span>
              </button>
              <button id="tab-history" class="tab-btn ${this._activeTab === 'history' ? 'active' : ''}">
                📜 History <span id="history-tab-badge" class="badge">0</span>
              </button>
            </div>
            <div class="drawer-header-actions">
              <span class="version-badge" title="Userscript version">v${SCRIPT_VERSION}</span>
              <button id="btn-close-drawer" class="hud-btn" title="Close drawer">✕ Close</button>
            </div>
          </div>

          <div id="history-view-container" style="display: ${this._activeTab === 'history' ? 'flex' : 'none'}; flex-direction: column; flex: 1; overflow: hidden;">
            <div class="history-toolbar">
              <input type="text" id="history-search" class="history-search" placeholder="🔍 Filter past transcripts by code or title..." />
              <div class="history-toolbar-controls">
                <label style="display: flex; align-items: center; gap: 6px; font-size: 11px; cursor: pointer;">
                  <input type="checkbox" id="chk-select-all" />
                  <span>Select All</span>
                </label>
                <button id="btn-delete-selected" class="hud-btn danger" disabled title="Delete selected sessions">🗑️ Delete (0)</button>
              </div>
            </div>
            <div id="history-body" class="drawer-body"></div>
          </div>

          <div id="inspect-container" style="display: none; flex-direction: column; flex: 1; overflow: hidden;">
            <div class="inspect-bar">
              <div class="inspect-bar-header">
                <button id="btn-inspect-back" class="hud-btn">← Back to History</button>
                <span id="inspect-title" style="font-weight: 600; color: #8ab4f8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">Past Session</span>
              </div>
              <div class="inspect-bar-actions">
                <button id="btn-inspect-copy-vtt" class="hud-btn primary" title="Copy WebVTT for Anarlog import">📋 VTT</button>
                <button id="btn-inspect-dl-vtt" class="hud-btn" title="Download WebVTT file for Anarlog">📥 VTT</button>
                <button id="btn-inspect-copy" class="hud-btn" title="Copy Markdown transcript">📋 MD</button>
                <button id="btn-inspect-dl" class="hud-btn" title="Download Markdown file">📥 MD</button>
                <button id="btn-inspect-dl-json" class="hud-btn" title="Download JSON file">📥 JSON</button>
              </div>
            </div>
            <div id="inspect-body" class="drawer-body"></div>
          </div>

          <div id="live-body-container" style="display: ${this._activeTab === 'live' ? 'flex' : 'none'}; flex-direction: column; flex: 1; overflow: hidden;">
            <div class="live-toolbar" style="display: flex; justify-content: flex-end; align-items: center; gap: 6px; padding: 6px 14px; background: rgba(255, 255, 255, 0.02); border-bottom: 1px solid rgba(255, 255, 255, 0.08);">
              <span style="margin-right: auto; font-size: 11px; color: #9aa0a6;">Export:</span>
              <button id="btn-live-copy-vtt" class="hud-btn primary" style="font-size: 11px; padding: 3px 8px;" title="Copy WebVTT for Anarlog import">📋 VTT</button>
              <button id="btn-live-dl-vtt" class="hud-btn" style="font-size: 11px; padding: 3px 8px;" title="Download WebVTT file for Anarlog">📥 VTT</button>
              <button id="btn-live-copy-md" class="hud-btn" style="font-size: 11px; padding: 3px 8px;" title="Copy Markdown transcript">📋 MD</button>
              <button id="btn-live-dl-md" class="hud-btn" style="font-size: 11px; padding: 3px 8px;" title="Download Markdown file">📥 MD</button>
              <button id="btn-live-dl-json" class="hud-btn" style="font-size: 11px; padding: 3px 8px;" title="Download JSON file">📥 JSON</button>
            </div>
            <div id="drawer-body" class="drawer-body">
              <div id="empty-state" class="empty-state">No captions recorded yet. Spoken text will appear here.</div>
            </div>
          </div>
        </div>

        <div id="toast-container"></div>
      `;

      safeSetHTML(this.shadowRoot, html);
    }

    attachListeners() {
      const btnToggle = this.shadowRoot.getElementById('btn-toggle-drawer');
      const btnClose = this.shadowRoot.getElementById('btn-close-drawer');
      const drawer = this.shadowRoot.getElementById('drawer');

      const toggleDrawer = () => {
        this._isDrawerOpen = !this._isDrawerOpen;
        drawer.classList.toggle('hidden', !this._isDrawerOpen);
        if (this._isDrawerOpen) {
          this.refreshHistory();
          if (this._activeTab === 'live') {
            this.syncDrawerEntries();
          }
        }
      };

      btnToggle?.addEventListener('click', toggleDrawer);
      btnClose?.addEventListener('click', () => {
        this._isDrawerOpen = false;
        drawer.classList.add('hidden');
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
    }

    switchTab(tab) {
      this._activeTab = tab;
      this.shadowRoot.getElementById('tab-live')?.classList.toggle('active', tab === 'live');
      this.shadowRoot.getElementById('tab-history')?.classList.toggle('active', tab === 'history');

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
    }

    async refreshHistory() {
      try {
        const sessions = await MeetDB.listSessions();
        this._historySessions = sessions;
        const badge = this.shadowRoot.getElementById('history-tab-badge');
        if (badge) badge.textContent = sessions.length;
        this.renderHistoryList();
      } catch (err) {
        console.error('[MeetTranscript] Failed to load history:', err);
        const body = this.shadowRoot.getElementById('history-body');
        if (body) {
          body.replaceChildren();
          const errEl = document.createElement('div');
          errEl.className = 'empty-state';
          errEl.style.color = '#ea4335';
          errEl.textContent = `Error loading history: ${err?.message || err}`;
          body.appendChild(errEl);
        }
      }
    }

    renderHistoryList() {
      const body = this.shadowRoot.getElementById('history-body');
      if (!body) return;

      try {
        const filtered = this._historySessions.filter(s => {
          if (!this._searchFilter) return true;
          const q = this._searchFilter.toLowerCase().trim();
          const code = (s.meetingCode || '').toLowerCase();
          const cleanT = cleanMeetingTitle(s.title, s.meetingCode).toLowerCase();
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

          const cleanT = cleanMeetingTitle(s.title, s.meetingCode);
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
    }

    inspectSession(session) {
      this._inspectedSession = session;
      const historyContainer = this.shadowRoot.getElementById('history-view-container');
      const inspectContainer = this.shadowRoot.getElementById('inspect-container');
      const inspectBody = this.shadowRoot.getElementById('inspect-body');
      const inspectTitle = this.shadowRoot.getElementById('inspect-title');

      historyContainer.style.display = 'none';
      inspectContainer.style.display = 'flex';

      const cleanT = cleanMeetingTitle(session.title, session.meetingCode);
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
    }

    // High-performance incremental sync for live call view
    syncDrawerEntries() {
      const body = this.shadowRoot.getElementById('drawer-body');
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
  }

  // Register Web Component with versioned tag
  if (!customElements.get(TAG_NAME)) {
    customElements.define(TAG_NAME, MeetTranscriptPanel);
  }

  // ==========================================
  // Core Recorder Engine with Session Persistence
  // ==========================================
  const initialMeetingCode = getMeetingCode() || 'meet-call';
  const state = {
    sessionId: null,
    sessionStartTime: null,
    meetingCode: initialMeetingCode,
    meetingTitle: resolveMeetingTitle(initialMeetingCode) || document.title || 'Google Meet',
    transcript: [], // Array of { id, speaker, avatar, timestamp, text }
    seenElementMap: new WeakMap(), // Element -> { entry, speaker }
    captionsActive: false,
    hudElement: null,
    observer: null,
    observedContainer: null,
    lastUpdated: Date.now()
  };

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
    if (!state.sessionId) return;
    if (!state.transcript || state.transcript.length === 0) return;
    state.lastUpdated = Date.now();
    const resolvedTitle = resolveMeetingTitle(state.meetingCode);
    if (resolvedTitle) {
      state.meetingTitle = resolvedTitle;
    }
    const sessionData = {
      id: state.sessionId,
      meetingCode: state.meetingCode,
      title: state.meetingTitle || document.title || 'Google Meet',
      startTime: state.sessionStartTime,
      lastUpdated: state.lastUpdated,
      utteranceCount: state.transcript.length,
      utterances: state.transcript
    };
    await MeetDB.saveSession(sessionData);
  }

  // --- Title Observer & Auto-Sync ---
  let titleObserver = null;
  function setupTitleObserver() {
    function checkAndUpdate() {
      const resolved = resolveMeetingTitle(state.meetingCode);
      if (resolved && resolved !== state.meetingTitle) {
        state.meetingTitle = resolved;
        if (state.sessionId) {
          MeetDB.updateSessionTitle(state.sessionId, resolved);
        }
        if (state.hudElement && typeof state.hudElement.refreshHistory === 'function') {
          state.hudElement.refreshHistory();
        }
      }
    }

    checkAndUpdate();

    const titleNode = document.querySelector('title');
    if (!titleObserver && titleNode && window.MutationObserver) {
      titleObserver = new MutationObserver(() => {
        checkAndUpdate();
      });
      titleObserver.observe(titleNode, { subtree: true, characterData: true, childList: true });
    }

    // Staged fallbacks for late single-page-app title hydration
    setTimeout(checkAndUpdate, 1000);
    setTimeout(checkAndUpdate, 2500);
    setTimeout(checkAndUpdate, 5000);
    setTimeout(checkAndUpdate, 10000);
  }

  async function initSession() {
    state.meetingCode = getMeetingCode() || 'meet-call';
    state.meetingTitle = resolveMeetingTitle(state.meetingCode) || state.meetingCode;

    // Migrate any legacy localStorage or sessionStorage records first
    await MeetDB.migrateLegacyStorage();

    // 1. Check if active session ID is stored in sessionStorage for this browser tab
    let activeSessionId = sessionStorage.getItem('gmeet_active_session_id');
    let activeSession = null;

    if (activeSessionId) {
      activeSession = await MeetDB.getSession(activeSessionId);
    }

    // 2. If not found, check if a recent session exists for this meetingCode within 30 min of last activity
    if (!activeSession) {
      const latest = await MeetDB.getLatestSessionForCode(state.meetingCode);
      if (latest && (Date.now() - (latest.lastUpdated || 0)) < SESSION_INACTIVITY_LIMIT_MS) {
        activeSession = latest;
        activeSessionId = latest.id;
      }
    }

    // 3. Resume active session or fork new session
    if (activeSession) {
      state.sessionId = activeSession.id;
      state.sessionStartTime = activeSession.startTime || Date.now();
      state.transcript = activeSession.utterances || [];
      state.lastUpdated = Date.now();
      if (activeSession.title && activeSession.title !== 'Google Meet') {
        state.meetingTitle = activeSession.title;
      }
      console.log(`[MeetTranscript] Resumed existing session ${state.sessionId} with ${state.transcript.length} utterances.`);
    } else {
      const now = Date.now();
      state.sessionId = `${state.meetingCode}_${now}`;
      state.sessionStartTime = now;
      state.transcript = [];
      state.lastUpdated = now;
      console.log(`[MeetTranscript] Started new session ${state.sessionId}.`);

      // Migrate any legacy sessionStorage transcript if present
      try {
        const legacyRaw = sessionStorage.getItem(`gmeet_transcript_${state.meetingCode}`);
        if (legacyRaw) {
          const legacy = JSON.parse(legacyRaw);
          if (Array.isArray(legacy) && legacy.length) {
            state.transcript = legacy;
            console.log(`[MeetTranscript] Migrated ${legacy.length} utterances from legacy sessionStorage into new session.`);
          }
        }
      } catch {}
    }

    sessionStorage.setItem('gmeet_active_session_id', state.sessionId);
    setupTitleObserver();
    if (state.transcript.length > 0) {
      await persistSessionNow();
    }
  }

  // --- Caption Enforcer (Accessibility-Based Selectors) ---
  const ACCESSIBILITY_CAPTION_SELECTORS = [
    // Scoped to toolbar/call controls if present
    '[aria-label*="call control" i] button[aria-label*="caption" i]:not([aria-label*="setting" i])',
    '[role="toolbar"] button[aria-label*="caption" i]:not([aria-label*="setting" i])',
    '[role="region"] button[aria-label*="caption" i]:not([aria-label*="setting" i])',
    // Global accessibility button selectors
    'button[aria-label*="caption" i]:not([aria-label*="setting" i])',
    '[role="button"][aria-label*="caption" i]:not([aria-label*="setting" i])',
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
    const inCall = !!document.querySelector('[aria-label*="leave" i], [aria-label*="call controls" i], [role="region"][aria-label*="call" i]');
    if (!inCall) return;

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

    let avatar = '';
    const imgEl = blockEl.querySelector('img.Z6byG, img.r6DyN, .adE6rb img');
    if (imgEl) {
      avatar = imgEl.src;
    }

    let text = '';
    const textNodes = blockEl.querySelectorAll('.ygicle, .VbkSUe, [jsname="YSxPC"]');
    if (textNodes.length) {
      text = Array.from(textNodes).map(n => n.textContent).join(' ');
    } else {
      const clone = blockEl.cloneNode(true);
      if (speakerEl) {
        const cloneSpeaker = clone.querySelector('.KcIKyf, .jxFHg, span.NWpY1d, [data-sender-name]');
        if (cloneSpeaker) cloneSpeaker.remove();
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
          boundEntry.timestamp = getTimestampString();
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
        lastEntry.timestamp = getTimestampString();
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
      lastEntry.timestamp = getTimestampString();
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
      timestamp: getTimestampString(),
      startMs: now,
      endMs: now + 1200,
      text: cleanText
    };

    state.transcript.push(newEntry);
    state.seenElementMap.set(blockEl, { entry: newEntry, speaker: parsed.speaker });
    return newEntry;
  }

  function processCaptionContainer(container) {
    const blocks = Array.from(container.children).filter(el => {
      return el.nodeType === Node.ELEMENT_NODE &&
             !el.querySelector('button') &&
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
    }
  }

  function setupCaptionObserver() {
    const container = findCaptionContainer();
    if (!container || container === state.observedContainer) return;

    if (state.observer) {
      state.observer.disconnect();
    }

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
    const cleanT = cleanMeetingTitle(session.title, code);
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
      lines.push(`### [${entry.timestamp}] ${entry.speaker}`);
      lines.push(`${entry.text}\n`);
    }

    return lines.join('\n');
  }

  function formatSessionJSON(session) {
    const code = session.meetingCode || 'meet-call';
    const cleanT = cleanMeetingTitle(session.title, code);
    const out = {
      sessionId: session.id,
      meetingTitle: cleanT || session.title || 'Google Meet',
      meetingCode: code,
      startTime: session.startTime,
      lastUpdated: session.lastUpdated,
      generatedAt: new Date().toISOString(),
      utterances: session.utterances || []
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
      const speaker = (entry.speaker || 'Speaker').trim();
      const text = (entry.text || '').trim();
      if (!text) continue;

      let startMs;
      let endMs;

      if (typeof entry.startMs === 'number' && entry.startMs >= sessionStartTime) {
        startMs = entry.startMs - sessionStartTime;
        const wordCount = text.split(/\s+/).length;
        const estimatedDuration = Math.max(1200, wordCount * 280);
        const rawDuration = (typeof entry.endMs === 'number' && entry.endMs > entry.startMs)
          ? (entry.endMs - entry.startMs)
          : estimatedDuration;
        endMs = startMs + Math.max(800, rawDuration);
      } else {
        // Fallback for older sessions without startMs
        startMs = prevEndMs + 200;
        const wordCount = text.split(/\s+/).length;
        endMs = startMs + Math.max(1200, wordCount * 280);
      }

      // Enforce strictly monotonic non-overlapping cues
      if (startMs < prevEndMs) {
        startMs = prevEndMs + 50;
      }
      if (endMs <= startMs) {
        endMs = startMs + 800;
      }
      prevEndMs = endMs;

      // Cue identifier (Speaker Name) for Anarlog's aspasia parser
      lines.push(speaker);
      // Timing
      lines.push(`${formatVttTimestamp(startMs)} --> ${formatVttTimestamp(endMs)}`);
      // Voice tag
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

  // --- HUD Mounting ---
  function mountHUD() {
    let hud = document.querySelector(TAG_NAME);
    if (!hud) {
      hud = document.createElement(TAG_NAME);
      document.body.appendChild(hud);
    }
    state.hudElement = hud;

    hud.addEventListener('transcript-export', (e) => {
      const format = e.detail?.format;
      const currentSessionData = {
        id: state.sessionId,
        meetingCode: state.meetingCode,
        title: state.meetingTitle || resolveMeetingTitle(state.meetingCode) || document.title,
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

    hud.updateTranscript(state.transcript);
    hud.setCaptionsActive(state.captionsActive);
  }

  // --- Flush on Page Hide / Unload ---
  function flushSessionSync() {
    if (!state.sessionId || !state.transcript || state.transcript.length === 0) return;
    const resolvedTitle = resolveMeetingTitle(state.meetingCode);
    if (resolvedTitle) state.meetingTitle = resolvedTitle;
    const sessionData = {
      id: state.sessionId,
      meetingCode: state.meetingCode,
      title: state.meetingTitle || document.title || 'Google Meet',
      startTime: state.sessionStartTime,
      lastUpdated: Date.now(),
      utteranceCount: state.transcript.length,
      utterances: state.transcript
    };
    MeetDB._saveFallback(sessionData);
  }

  window.addEventListener('pagehide', () => {
    flushSessionSync();
    persistSessionNow();
  });
  window.addEventListener('beforeunload', () => {
    flushSessionSync();
    persistSessionNow();
  });

  // --- Main Initialization ---
  async function init() {
    await initSession();
    mountHUD();
    ensureCaptionsOn();
    setupCaptionObserver();
    setupTitleObserver();

    // Lightweight periodic check (3s): ensures captions are enabled and observer is active
    // Does NOT use document.body subtree observers to avoid DOM mutation loops and high CPU/RAM usage
    setInterval(() => {
      ensureCaptionsOn();
      setupCaptionObserver();
      if (!document.querySelector(TAG_NAME)) {
        mountHUD();
      }
    }, 3000);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
