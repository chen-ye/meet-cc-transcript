# Google Meet → Obsidian Transcript Sink (`meet-sink`) Design Spec

## 1. Intent & Why

Build Stage 1 + Stage 2 of a decomposed, Unix-style "Granola on plain Markdown files" workflow for macOS:

1. **`meet-transcript.user.js` (Stage 1 — Capture)**: Extracts live speaker-attributed captions in Google Meet, resolves reliable meeting titles (even after lingering in the pre-join lobby), and streams idempotent session snapshots to localhost.
2. **`meet-sink` (Stage 2 — Spool, Stub & Service CLI)**: A zero-dependency local CLI and HTTP daemon running on the laptop alongside Obsidian (`127.0.0.1:27182`, managed directly via `meet-sink service install | uninstall | status` with no shell scripts). Creates a human-editable meeting note stub on call start, maintains separate single-writer raw transcript and summary artifact files, unifies all three in a single Obsidian view via native `![[...]]` transclusion, and triggers an arbitrary Unix command (`onSessionEndCommand`) when the call ends.
3. **Stage 3 (Post-Call Enhancer — future phase, decoupled via hook)**: Any script or full agent (`opencode run`, or a script calling the `wks` LiteLLM instance over Tailnet) invoked by `onSessionEndCommand` to read the user's rough notes + raw transcript and write `<sessionId>-summary.md`.

All business logic and file state live locally on the laptop next to the Obsidian vault; remote infrastructure (`wks` over Tailnet) is strictly an optional inference resource for Stage 3.

---

## 2. Goals, Non-Goals & Anti-Goals

### Goals
- **Zero-conflict live note-taking**: Create a meeting note stub as soon as a call starts so the user can take notes immediately in Obsidian while live captions update every ~2s without editor clobbering or merge conflicts.
- **Unified single-pane Obsidian reading**: Stitch the user's notes, post-call summary, and raw transcript into one note view using native Obsidian `![[...]]` transclusion.
- **Reliable Google Meet title resolution**: Eliminate the 10-second greenroom timeout cliff so sitting on the pre-join screen for any duration still captures the real meeting title upon joining (and handles SPA navigation from `meet.google.com/`).
- **Cloneless CLI & native service management**: Installable without cloning (`bun install -g github:chen-ye/meet-cc-transcript` or `npm install -g ...`) with built-in `meet-sink service install | uninstall | status` (`launchd` on macOS, `systemd --user` on Linux) and `meet-sink config show | set` rendering portable `~/` paths—no `.sh` installer scripts.
- **Offline resilience & backfill**: Keep `MeetTranscriptDB` (IndexedDB) as the browser's durable store with a `syncedUpdatedAt` cursor so calls taken when `meet-sink` isn't running automatically sync later—and standalone userscript users without `meet-sink` experience zero regressions.
- **Clean Stage 3 Unix seam**: Trigger `onSessionEndCommand` once per completed call (surviving mid-call tab reloads via hangup grace + heartbeat timeout) with standard `MEET_*` environment variables, plus `meet-sink hook run <session-id>` to test/re-run Stage 3 from the terminal.

### Non-Goals (Phase 1)
- Implementing the Stage 3 LLM/agent prompt or `wks` LiteLLM client itself.
- Per-bullet note edit timestamping (deferred to a separate Obsidian snapshot plugin if needed later).
- Audio capture or ASR (continues using Google Meet's closed captions).

### Anti-Goals (Failure Modes Even If "Working")
- **Never overwrite or rename a file the user has edited or opened**: Any mutation to the human note file after user modification or editor open is strictly forbidden.
- **Never fire post-call hooks on mid-call tab reloads**: `beforeunload`/`pagehide` alone must not finalize a live meeting.
- **Never spam Stage 3 hooks during historical backfill**: Syncing existing past sessions from `MeetTranscriptDB` must write their files without launching background LLM jobs unless `runHookOnBackfill` is explicitly enabled.
- **Never couple business logic to Obsidian being open or Tailnet being connected**.

---

## 3. Constraints

- **Google Meet CSP & Localhost Access**: `meet.google.com` enforces strict `connect-src` CSP and `TrustedTypes`. Userscript network calls use `@grant GM_xmlhttpRequest` (`@connect 127.0.0.1`, `@connect localhost`).
- **Userscript Sandbox Compatibility**: Must support Tampermonkey, Violentmonkey (including isolated `content`-world fallback where `window.customElements` may be `null`), and `agent-browser eval` live injection (where `GM_xmlhttpRequest` is absent).
- **Localhost CSRF Protection**: `meet-sink` binds strictly to `127.0.0.1`, emits no CORS headers, requires `Content-Type: application/json` + `X-Meet-Sink: 1` on mutating endpoints, and supports an optional bearer token.
- **Zero Runtime Dependencies**: Pure Node.js (`>= 20` / Bun compatible) built-in `node:*` standard library modules with zero runtime npm packages and zero shell scripts.

---

## 4. Approaches Considered

1. **Chosen — Local `127.0.0.1` zero-dep `meet-sink` CLI/daemon inside `meet-cc-transcript` + `GM_xmlhttpRequest`**:
   - Keeps userscript and sink contract versioned together in one repo; cloneless global CLI install; runs 24/7 via native `meet-sink service install`; instant (<10ms) local stub creation; clean `onSessionEndCommand` seam.
2. **Rejected — Custom Obsidian Plugin HTTP Listener**:
   - Couples persistence to Obsidian being open during the call and traps pipeline logic inside Electron/Obsidian APIs.
3. **Rejected — Dumb JSON Spooler + Separate `fswatch` Daemon**:
   - Splits call-end grace/heartbeat state across two daemons and lockfiles without adding capability over `onSessionEndCommand`.
4. **Rejected — Pushing Directly Over Tailnet to `wks`**:
   - Breaks offline/off-Tailnet stub creation and violates keeping business logic co-located with Obsidian on the laptop.

---

## 5. Architecture & Detailed Design

### 5.1 Repository Layout

```text
meet-cc-transcript/
├── meet-transcript.user.js       # Updated userscript (v1.7.0)
├── sink/
│   ├── cli.mjs                   # Executable CLI (`serve`, `config`, `service`, `session`, `hook`)
│   ├── config.mjs                # ~/.config/meet-sink/config.json loader/writer (`~/` path handling)
│   ├── core.mjs                  # Testable session store, 3-file renderer, state machine, hook runner
│   ├── server.mjs                # 127.0.0.1 HTTP server & CSRF/auth boundary
│   └── service.mjs               # Native macOS launchd plist & Linux systemd --user manager
└── test/
    ├── sink-core.test.mjs        # 3-file contract, title rename, timers, empty-call guard, hook serialization
    ├── sink-server-cli.test.mjs  # HTTP endpoints, CSRF guard, CLI config/service --dry-run/hook commands
    └── userscript-title.test.mjs # Meet title cleaning, lobby/in-call resolution, overlap & VTT helpers
```

### 5.2 Three-File Vault Contract

Configured via `~/.config/meet-sink/config.json` (accepting and rendering `~/` homedir paths):

```json
{
  "port": 27182,
  "vaultDir": "~/Documents/Obsidian",
  "meetingsSubdir": "Meetings",
  "artifactsSubdir": "Meetings/_artifacts",
  "graceSeconds": 60,
  "heartbeatTimeoutSeconds": 180,
  "onSessionEndCommand": "",
  "runHookOnBackfill": false,
  "authToken": ""
}
```

- **Vault Root & Link Path Resolution *(Builder call)***: `meet-sink` resolves `realpath(vaultDir)` and walks parent directories to locate `.obsidian/` (falling back to `realpath(vaultDir)` if `.obsidian/` is absent). All `[[...]]` and `![[...]]` paths inside generated stubs are computed relative to that vault root, and artifact filenames use **hyphenated suffixes** (`<sessionId>-summary.md`, `<sessionId>-transcript.md`) so Obsidian's *"Detect all file extensions"* setting never misparses `.summary` or `.transcript` as non-Markdown extensions.

For each session (`sessionId = "${meetingCode}_${startTimeMs}"`):

1. **Human Meeting Note** (`<vaultDir>/<meetingsSubdir>/YYYY-MM-DD HHmm <SafeTitle>.md`):
   - Created **once** via exclusive file open (`wx`), stripping filesystem- and Obsidian-illegal link characters (`/ \ ? % * : | " < > # ^ [ ]`). Appends ` (<meetingCode>)` or `-2` on collision with a different `sessionId`.
   - Tracks `stubSha256`, `titleHydrated: boolean`, and `noteOpened: boolean` in `_artifacts/.state.json`.
   - **Title Hydration Rename Rule *(Builder call)***: Triggers at most once when upgrading from a generic/code fallback (`meetingCode` or `"Google Meet"`) to a real meeting title, **only if** `noteOpened === false` and the file on disk still matches `stubSha256`.
   - **Template**:
     ```markdown
     ---
     type: meeting
     title: "Design Sync"
     date: 2026-11-12
     started_at: 2026-11-12T14:00:12-08:00
     meeting_code: abc-defg-hij
     session_id: abc-defg-hij_1762984812000
     transcript: "[[Meetings/_artifacts/abc-defg-hij_1762984812000-transcript]]"
     summary: "[[Meetings/_artifacts/abc-defg-hij_1762984812000-summary]]"
     ---

     ## Notes
     - 

     ## Summary
     ![[Meetings/_artifacts/abc-defg-hij_1762984812000-summary]]

     > [!abstract]- Raw Transcript
     > ![[Meetings/_artifacts/abc-defg-hij_1762984812000-transcript]]
     ```

2. **Summary Artifact** (`<vaultDir>/<artifactsSubdir>/<sessionId>-summary.md`):
   - Created on initial session start (if absent) with `> *Call in progress — summary will be generated when the meeting ends.*`.
   - Preserves any existing Stage 3 summary across rejoins rather than resetting to placeholder *(Builder call)*.

3. **Raw Transcript Artifacts** (`<sessionId>-transcript.md` + `<sessionId>-transcript.json`):
   - Owned exclusively by `meet-sink` and written atomically (`tmp` + `rename`).
   - `-transcript.md` holds YAML frontmatter (hidden inside Obsidian `![[...]]` embeds) + speaker-attributed timestamped utterances.
   - `-transcript.json` holds structured utterance objects (`startMs`, `endMs`, `speaker`, `text`) for downstream Stage 3 tools.

### 5.3 Google Meet Title Resolution & `📝 Note` Launch

1. **Continuous Title & SPA Route Sync**:
   - Replaces the 10-second `setTimeout` cliff with continuous checks inside the existing 3-second `setInterval` loop + SPA `location.pathname` transition handling.
   - Selector priority: `[data-meeting-title]` → `.u6vdEc` / `[jsname="NeC6gb"]` → pre-join lobby calendar heading (`[role="heading"]` / `h1`, filtering static Meet lobby phrases) → `document.title`.
2. **Stub Creation & Local Obsidian Open *(Builder call)***:
   - Automatic `PUT /v1/sessions/:sessionId` (`lifecycle: "live"`) fires immediately on `inCall` entry (even at `0` utterances).
   - Clicking `📝 Note` in the HUD pill sends `POST /v1/sessions/:sessionId/open` (`prejoin` in lobby, `live` in call); `meet-sink` invokes `/usr/bin/open "obsidian://open?path=..."` locally on macOS (avoiding Meet's `beforeunload` warning and Chrome's external-protocol banner) and sets `noteOpened = true`.

### 5.4 Session Lifecycle & Stage 3 Hook Runner

- **States**: `prejoin` (no expiry) → `live` → `grace` (`60s` after explicit hangup) → `ended` (after `grace` expiry or `180s` missed heartbeat; `page_unload` flushes utterances without starting the short `60s` grace timer).
- **Empty-Call Guard & Hook Serialization *(Builder call)***:
  - `onSessionEndCommand` runs on `ended` iff `utterances.length > 0` **or** the human note differs from `stubSha256`.
  - Runs serialized per `sessionId` (never `SIGTERM`ed mid-run on rejoin; queues one rerun after resumed call ends).
  - Exports `MEET_SESSION_ID`, `MEET_CODE`, `MEET_TITLE`, `MEET_VAULT_DIR`, `MEET_OBSIDIAN_ROOT`, `MEET_NOTE_PATH`, `MEET_TRANSCRIPT_PATH`, `MEET_TRANSCRIPT_JSON_PATH`, `MEET_SUMMARY_PATH`.

### 5.5 CLI Interface (`meet-sink`)

- `meet-sink serve [--port <n>] [--vault-dir <path>]`
- `meet-sink config show [--json]` | `meet-sink config set --vault-dir <path> [...]`
- `meet-sink service install [--vault-dir <path>] [...] [--dry-run]` | `uninstall [--dry-run]` | `status [--json]`
- `meet-sink session list [--json]`
- `meet-sink hook run <session-id> [--cmd <command>] [--dry-run]`
