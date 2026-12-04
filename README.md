# Google Meet Auto-Captions & Live Transcript Recorder

A lightweight, zero-dependency userscript and companion local Obsidian Markdown sink (`meet-sink`) that automatically enforces closed captions on Google Meet calls, records a speaker-attributed real-time transcript, and streams a single-writer 3-file note workflow into your Obsidian vault.

All injected UI is encapsulated in an isolated Custom Element Web Component (`<meet-transcript-panel-v5>`) with Shadow DOM and full compliance with Google Meet's strict `TrustedTypes` Content Security Policy (CSP).

---

## Features

- **Automatic Obsidian Vault Persistence ([meet-sink](./sink/cli.mjs))**:
  - Streams live transcripts over `GM_xmlhttpRequest` to a zero-dependency localhost daemon (`127.0.0.1:27182`) managed natively via `meet-sink service install` (`launchd` on macOS, `systemd --user` on Linux)—works even when Obsidian is closed.
  - **Conflict-Free 3-File Single-Writer Layout**: Creates a human-owned meeting note stub (`Meetings/YYYY-MM-DD HHmm <Title>.md`) on call start so you can take live notes immediately, while atomically writing `<sessionId>-transcript.md` and `<sessionId>-summary.md` in `Meetings/_artifacts/` and unifying all three into one scrollable Obsidian view via native `![[...]]` transclusion.
  - **One-Click `📝 Note` Launcher**: Opens the active call's note directly in Obsidian (`obsidian://open`) from either the pre-join greenroom or mid-call without triggering Meet's `beforeunload` prompt.
  - **Unix Post-Call Hook (`onSessionEndCommand`)**: Fires any Stage 3 enhancer script or agent (`opencode run`, LiteLLM script, etc.) after hangup + rejoin grace window (`60s`) or missed-heartbeat timeout (`180s`), passing `MEET_NOTE_PATH`, `MEET_TRANSCRIPT_PATH`, `MEET_TRANSCRIPT_JSON_PATH`, and `MEET_SUMMARY_PATH`.
  - **Offline Queue & Backfill**: Tracks a `syncedUpdatedAt` cursor in `MeetTranscriptDB` so calls recorded while `meet-sink` is stopped automatically backfill later (and standalone users without `meet-sink` experience zero regressions).
- **Continuous Title & SPA Route Resolution**: Continuously resolves meeting titles across SPA route transitions (`/landing` → `/abc-defg-hij`) and arbitrarily long waits on the pre-join greenroom screen without timeout cliffs.
- **Transcription by Default & WAI-ARIA Accessibility Selectors**: Transcription is enabled automatically upon joining using stable accessibility selectors (`button[aria-label*="caption" i]:not([aria-label*="setting" i])` and `[role="button"]`), completely avoiding brittle, obfuscated internal classnames or minified attributes like `jsname`. The enforcer inspects standard WAI-ARIA accessibility states (`aria-pressed="false"` / `"Turn on captions"` vs `aria-pressed="true"` / `"Turn off captions"`) before acting—ensuring it only enables captions when inactive and never accidentally toggles off active captions.
- **IndexedDB Session-Keyed Persistence**: Transcripts are automatically stored in an asynchronous client database (`MeetTranscriptDB`). Sessions are uniquely keyed by `${meetingCode}_${sessionStartTime}`, ensuring recurring calendar meetings don't overwrite or uncontrollably merge earlier discussions.
- **30-Minute Inactivity Resume**: If you reload, disconnect, or navigate back within **30 minutes of when the session was last active** (`lastUpdated`), the recorder seamlessly resumes your active session. Joining after 30+ minutes of inactivity automatically forks a clean, separate session.
- **Integrated Session History Browser**:
  - Slide-out drawer features dual tabs: **🔴 Live Call** and **📜 History**.
  - History tab displays all past recorded sessions with meeting code, start time, last active time, and utterance count.
  - Quick actions per session: inspect past utterances, copy Markdown, or download as `.md` and `.json`.
- **Batch History Pruning & Discard**:
  - Individual session discard button.
  - Multi-session checkbox selection with a single-click **🗑️ Delete Selected** batch prune action.
  - **No auto-pruning**: Records remain stored permanently in your browser until explicitly deleted.
- **Speaker Attribution**: Attaches the speaker's name and Google profile avatar to every spoken utterance.
- **Streaming Ingest & Isolated Caption Observer**: Monitors Google Meet's live caption region (`[role="region"][aria-label*="caption" i]`) and updates in-flight sentences in real time without creating duplicate lines. Does **not** observe `document.body` subtree, eliminating DOM mutation storms and preserving 0% idle CPU and low RAM usage.
- **Block Split & Diarization Reconciliation**: Detects when Meet splits a single utterance into multiple sibling blocks or retroactively re-attributes parts of a sentence. Reconciles chunks in-place without generating duplicate entries.
- **Boundary Overlap Deduplication**: Uses sliding-window word analysis across consecutive speaker segments to strip stuttered or repeated boundary words.
- **DOM Node Recycling Guard**: Safely detects when Google Meet re-uses or re-mounts DOM elements for different speakers, preventing cross-speaker text corruption.
- **Incremental Drawer Rendering**: Employs a zero-flicker incremental diffing sync in the drawer, ensuring 60 FPS performance even in 2+ hour calls with thousands of utterances.
- **Single-Click Anarlog-Compatible WebVTT Export**:
  - Full support for copying (`📋 VTT`) and downloading (`📥 VTT`) transcripts in standard **WebVTT (`.vtt`)** format.
  - Engineered specifically for direct upload into **Anarlog** notes and sessions (`crates/listener2-core/src/subtitle.rs`).
  - Generates cue identifiers and `<v Speaker Name>` voice tags to feed Anarlog's LLM note enhancer (`triggerEnhance()`).
  - Monotonic millisecond timestamps (`HH:MM:SS.mmm`) relative to session start.
- **Web Component UI (`<meet-transcript-panel-v5>`)**:
  - Fully encapsulated Shadow DOM styles that never interfere with Google Meet's CSS or call layout.
  - Floating status pill displaying caption state (`● ON` / `○ OFF`), line count, and quick export actions (`📋 VTT`, `📥 VTT`, `MD`, `JSON`).
  - Slide-out live transcript drawer (`👁️ View`) with live export toolbar.
  - History viewer with search, inspect, copy, and download actions per session.
  - Toast feedback for user actions.
- **Google Meet CSP / TrustedTypes Compliant**: Works seamlessly with Google's strict `TrustedHTML` policies by utilizing a dedicated TrustedTypes policy (`window.trustedTypes.createPolicy`).

---

## Installation

### 1. Userscript (Tampermonkey or Violentmonkey)
1. Install the [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/) browser extension.
2. Create a new script in your userscript manager.
3. Paste the contents of [meet-transcript.user.js](./meet-transcript.user.js) (or install directly from its raw URL).
4. Save and ensure the script is enabled (`@grant GM_xmlhttpRequest` allows localhost sync to `127.0.0.1:27182`).
5. Join any Google Meet call (`https://meet.google.com/*`).

### 2. Automatic Obsidian Vault Sink (`meet-sink` CLI — Optional)

Install `meet-sink` clonelessly on your laptop and register the native background service (`launchd` on macOS, `systemd --user` on Linux):

```bash
# Install globally without cloning
bun install -g github:chen-ye/meet-cc-transcript
# or: npm install -g github:chen-ye/meet-cc-transcript

# Configure your Obsidian vault directory and start the background service
meet-sink service install --vault-dir "~/Documents/Obsidian"

# Verify service health
meet-sink service status
```

*(For local development inside a checkout, run `npm link` or invoke `node ./sink/cli.mjs` directly.)*

#### Managing Configuration & Stage 3 Post-Call Hooks

Configuration lives at `~/.config/meet-sink/config.json` and is managed via [meet-sink](./sink/cli.mjs):

```bash
# Inspect active configuration
meet-sink config show

# Configure a Stage 3 post-call summary/agent hook
meet-sink config set --on-session-end 'opencode run "Summarize $MEET_NOTE_PATH and $MEET_TRANSCRIPT_PATH into $MEET_SUMMARY_PATH"'

# Preview or manually re-run Stage 3 for an existing session
meet-sink session list
meet-sink hook run <session-id> --dry-run
```

Hook commands receive:
- `MEET_SESSION_ID`, `MEET_CODE`, `MEET_TITLE`
- `MEET_VAULT_DIR`, `MEET_OBSIDIAN_ROOT`
- `MEET_NOTE_PATH` — human meeting note (`Meetings/YYYY-MM-DD HHmm <Title>.md`)
- `MEET_TRANSCRIPT_PATH` — live Markdown transcript (`Meetings/_artifacts/<sessionId>-transcript.md`)
- `MEET_TRANSCRIPT_JSON_PATH` — structured JSON utterances (`Meetings/_artifacts/<sessionId>-transcript.json`)
- `MEET_SUMMARY_PATH` — Stage 3 output file embedded via `![[...]]` (`Meetings/_artifacts/<sessionId>-summary.md`)

---

## Export Formats

### 1. Markdown (`.md`)
```markdown
# Google Meet Transcript: Planning Sync
**Meeting Code:** `abc-defg-hij`
**Date:** 2026-09-09
**Recorded Utterances:** 42

---

### [14:50:00] Alice Smith
Let's look at the implementation plan and make sure the requirements are covered.

### [14:50:08] Bob Jones
Agreed, we can test the new pipeline against our benchmark datasets.
```

### 2. JSON (`.json`)
```json
{
  "meetingTitle": "Meet - abc-defg-hij",
  "meetingCode": "abc-defg-hij",
  "date": "2026-09-09",
  "generatedAt": "2026-09-09T22:00:00.000Z",
  "utterances": [
    {
      "id": "1788990000000-sample1",
      "speaker": "Alice Smith",
      "avatar": "https://lh3.googleusercontent.com/a/default-user=s192-c-mo",
      "timestamp": "14:50:00",
      "text": "Let's look at the implementation plan and make sure the requirements are covered."
    },
    {
      "id": "1788990005000-sample2",
      "speaker": "Bob Jones",
      "avatar": "https://lh3.googleusercontent.com/a/default-user=s192-c-mo",
      "timestamp": "14:50:08",
      "text": "Agreed, we can test the new pipeline against our benchmark datasets."
    }
  ]
}
```

### 3. WebVTT (`.vtt`) — Optimized for Anarlog Import
Export format tailored specifically for direct upload into [Anarlog](file:///Users/cye/Extern/anarlog) notes or sessions (`useUploadFile.ts` and `crates/listener2-core/src/subtitle.rs`):

```vtt
WEBVTT

00:00:01.000 --> 00:00:04.500
<v Alice Smith>Let's look at the implementation plan and make sure the requirements are covered.</v>

00:00:05.000 --> 00:00:09.200
<v Bob Jones>Agreed, we can test the new pipeline against our benchmark datasets.</v>
```

- **Speaker Attribution**: Speaker names are emitted within standard WebVTT `<v Speaker>` voice tags, natively parsed by Anarlog and modern media players.
- **Timing Offsets**: Monotonic, non-overlapping `HH:MM:SS.mmm` offsets from session start.
- **Instant Import**: Click `📋 VTT` to copy to clipboard, or `📥 VTT` to download a `.vtt` file ready for drag-and-drop into Anarlog.

---

## Architecture

```
Google Meet Call Window
  ├── Call Controls / Toolbar
  │     └── Caption Button (WAI-ARIA: button[aria-label*="caption" i], auto-enabled via aria-pressed)
  ├── Captions Live Region ([role="region"][aria-label*="caption" i])
  │     └── MutationObserver detects speaker segments (.KcIKyf, .ygicle)
  ├── IndexedDB (`MeetTranscriptDB`)
  │     └── `sessions` Store (keyed by `${meetingCode}_${sessionStartTime}`)
  │           └── Indexes: meetingCode, startTime, lastUpdated
  └── <meet-transcript-panel-v5> (Encapsulated Custom Element)
        └── #shadow-root (open)
              ├── <style> (Encapsulated CSS)
              ├── .hud-pill (Live Status Dot, Line Counter, Action Buttons)
              ├── .drawer (Slide-out Panel)
              │     ├── .drawer-tabs (🔴 Live Call / 📜 History)
              │     ├── #live-body-container (Real-time Transcript Feed)
              │     ├── #history-view-container (Session Browser & Batch Prune)
              │     └── #inspect-container (Past Session Deep Dive & Export)
              └── #toast-container (Interactive Feedback)
```

---

## Development Guide

This project was built and debugged against live Google Meet calls using [`agent-browser`](https://github.com/agent-browser) via Chrome's remote debugging protocol.

### 1. Connecting to an Active Chrome Browser Session

To interact with a live Google Meet call without launching a separate or headless instance:

1. **Enable Chrome Remote Debugging**:
   - Start Google Chrome with `--remote-debugging-port=9222`, or
   - In Chrome DevTools, open `chrome://inspect` and enable *"Allow remote debugging for this browser instance"*.
2. **Connect via `agent-browser`**:
   Read the active DevTools WebSocket endpoint and connect:
   ```bash
   # On macOS, the active DevTools port and endpoint are stored in DevToolsActivePort:
   PORT=$(head -n 1 "$HOME/Library/Application Support/Google/Chrome/DevToolsActivePort")
   WS_PATH=$(sed -n '2p' "$HOME/Library/Application Support/Google/Chrome/DevToolsActivePort")

   agent-browser connect "ws://127.0.0.1:${PORT}${WS_PATH}"
   ```
3. **Select the Google Meet Tab**:
   ```bash
   # List open tabs and find the Meet session
   agent-browser tab list | grep -i meet

   # Switch context to the Meet tab (e.g. t265)
   agent-browser tab <tab-id>
   ```

---

### 2. The Iterative Engineering Loop

Development follows a 4-stage cycle: **Capture $\rightarrow$ Write $\rightarrow$ Inject $\rightarrow$ Monitor**.

```
  ┌─────────────┐       ┌─────────────┐
  │   Capture   │ ────> │    Write    │
  │ (DOM & A11y)│       │(Userscript) │
  └─────────────┘       └─────────────┘
         ▲                     │
         │                     ▼
  ┌─────────────┐       ┌─────────────┐
  │   Monitor   │ <──── │   Inject    │
  │ (Real-time) │       │(Live Eval)  │
  └─────────────┘       └─────────────┘
```

#### Step 1: Capture (Reverse Engineering & Inspection)
- **Accessibility Tree**: Use `agent-browser snapshot -c` to inspect interactive elements (e.g. captions toggle buttons, regions) without interfering with the user interface.
- **DOM Structure**: Probe the live captions container and child nodes:
  ```bash
  agent-browser eval "(() => {
    const region = document.querySelector('[role=\"region\"][aria-label=\"Captions\"]');
    return {
      classes: region?.className,
      childCount: region?.children?.length,
      sampleBlock: region?.children[0]?.outerHTML
    };
  })()"
  ```
- **Visual Capture**: Take screenshots (`agent-browser screenshot ./fixtures/capture.png`) to verify element placement and ensure HUD components don't block call controls.
- *Tip: Anonymized DOM and accessibility samples are maintained in the [`fixtures/`](./fixtures/) directory for offline reference.*

#### Step 2: Write (Isolated Web Component Architecture)
- Encapsulate all markup and styling inside a Custom Element with open Shadow DOM (`this.attachShadow({ mode: 'open' })`) to prevent any CSS rule leakage into or from Google Meet.
- Implement TrustedTypes compliance (`window.trustedTypes.createPolicy`) to respect Google Meet's strict CSP requirements for dynamic HTML.
- Build the reconciliation engine to handle edge cases:
  - Retroactive block splitting
  - Boundary word overlap deduplication
  - DOM node recycling detection
  - `sessionStorage` automatic state caching

#### Step 3: Inject (Zero-Interruption Hot Reloading)
- Inject the userscript directly into the running Meet tab without reloading the page or disconnecting from the call:
  ```bash
  python3 -c '
  import subprocess
  with open("meet-transcript.user.js") as f:
      code = f.read()
  subprocess.run(["agent-browser", "eval", code])
  '
  ```
- Programmatically trigger and test UI actions:
  ```bash
  # Test opening the transcript drawer inside the Shadow DOM
  agent-browser eval "document.querySelector('meet-transcript-panel').shadowRoot.getElementById('btn-toggle-drawer').click()"
  ```

#### Step 4: Monitor (Live Quality & Continuity Verification)
- Monitor the live session to verify that streaming speech is captured accurately:
  ```bash
  agent-browser eval "(() => {
    const panel = document.querySelector('meet-transcript-panel');
    const transcript = panel?._transcript || [];
    return {
      count: transcript.length,
      captionsActive: panel?._captionsActive,
      recent: transcript.slice(-3)
    };
  })()"
  ```
- Check for zero duplicates, zero boundary word stuttering, and verify that in-flight sentences mutate in-place without generating split lines.

### 3. Automated Live Meet Verification & ScriptCat (`sctl`) Sync

For repeatable end-to-end testing against a **real `https://meet.google.com` session** (using isolated synthetic WebAudio/canvas streams so physical camera/mic never activate) plus an ephemeral `meet-sink` vault:

```bash
# Run offline unit/E2E suite + lint
npm run check

# Run live Google Meet verification against signed-in Chrome CDP
npm run test:live
```

See [Live Google Meet Verification & ScriptCat Deployment](./docs/live-verification.md) for prerequisites, `sctl` deployment commands, and troubleshooting.

---

## Fixtures

Anonymized fixtures representing Google Meet's live caption and pre-join structures are available in the [`fixtures/`](./fixtures/) folder:
- [`fixtures/caption-region-sample.html`](./fixtures/caption-region-sample.html): Anonymized live caption DOM hierarchy.
- [`fixtures/waiting-room-sample.html`](./fixtures/waiting-room-sample.html): Anonymized pre-join greenroom / Google Account DOM hierarchy.
- [`fixtures/accessibility-tree-sample.json`](./fixtures/accessibility-tree-sample.json): Snapshot of the Meet accessibility tree and call controls.
- [`fixtures/transcript-export-sample.json`](./fixtures/transcript-export-sample.json): Example of exported structured JSON data.
- [`fixtures/transcript-export-sample.vtt`](./fixtures/transcript-export-sample.vtt): Example of exported WebVTT data.
