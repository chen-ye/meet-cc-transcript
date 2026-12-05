# Architecture

`meet-transcript` is organized as three decoupled stages that communicate through explicit HTTP, filesystem, and JSON schema contracts so browser capture, local vault persistence, and LLM/agent enrichment can evolve and fail independently.

---

## 3-Stage Topology

```
Stage 1: Capture                 Stage 2: Local Sink                Stage 3: Modular Enrichment
────────────────────────         ──────────────────────────         ──────────────────────────────
Google Meet Tab                  meet-sink (127.0.0.1:27182)        meeting-enrich CLIs / DAG
  ├─ <meet-transcript-panel-v5>    ├─ HTTP API (/v1/*)                ├─ meeting-calendar  (calendar.v1)
  │   └─ Shadow DOM + TrustedTypes ├─ SinkEngine                      ├─ meeting-glossary  (glossary.v1)
  ├─ WAI-ARIA Caption Observer     │   ├─ Human Note (wx once)        ├─ meeting-minutes   (minutes.v1)
  └─ IndexedDB (MeetTranscriptDB)  │   ├─ _artifacts/*-transcript.*   ├─ meeting-link      (links.v1)
         │                         │   ├─ _artifacts/*-summary.md     └─ meeting-summarize (-summary.md)
         │ GM_xmlhttpRequest       │   └─ _artifacts/.state.json             ▲
         └────────────────────────>│                                         │ onSessionEndCommand
                                   ├─ Tick Loop (grace/heartbeat) ───────────┘
                                   └─ Enrich Endpoints (/v1/enrich/*)
                                         ▲
                                         │ fetch (app://obsidian.md)
                                   Obsidian Plugin (meeting-obsidian)
                                     └─ Live Preview + Reading View controls
```

1. **Stage 1 — Browser Capture (`meet-transcript.user.js`)**: Runs inside Google Meet tabs, observes the caption live region, reconciles split/recycled DOM nodes, resolves self-identity, stores sessions locally in IndexedDB, and pushes debounced updates and 30-second heartbeats to `meet-sink`.
2. **Stage 2 — Obsidian Sink (`sink/`)**: A lightweight localhost daemon (`127.0.0.1:27182`) that writes human meeting notes once, streams canonical transcript Markdown/JSON atomically, tracks call lifecycle timers (`graceSeconds`, `heartbeatTimeoutSeconds`), serves session/config metadata to the Obsidian plugin, and spawns `onSessionEndCommand` when a call finishes.
3. **Stage 3 — Modular Enrichment & In-Note UI (`packages/meeting-enrich`, `packages/meeting-obsidian`)**: Composable Node CLIs orchestrated as a 5-stage DAG (`calendar -> glossary -> minutes -> link -> summarize`) with SHA-256 stage caching, user-edit preservation, and an Obsidian plugin providing in-note controls and modals.

---

## Data Ownership Matrix

Each file and store has a single writer to eliminate merge conflicts and data loss across concurrent capture, user note-taking, and background enrichment:

| Store / Artifact | Writer | Readers | Mutability Rules |
|---|---|---|---|
| Browser `MeetTranscriptDB` & `localStorage` | `meet-transcript.user.js` | `meet-transcript.user.js` | Persistent until user deletes; `syncedUpdatedAt` tracks sink backfill |
| `Meetings/YYYY-MM-DD HHmm <Title>.md` | `meet-sink` (creation only), then Human | `meeting-enrich`, `meeting-obsidian`, Human | Created once with `wx`; renamed at most once if unopened, generic title, and SHA-256 matches `stubSha256`; never overwritten |
| `Meetings/_artifacts/<id>-transcript.md` & `.json` | `meet-sink` | `meeting-enrich`, Obsidian transclusion | Atomically rewritten during live call; deterministic `^u###` block IDs |
| `Meetings/_artifacts/.state.json` | `meet-sink` | `meet-sink` | Tracks session lifecycle, hashes, `hookRunning`, `pendingRerun` |
| `Meetings/_artifacts/<id>-{calendar,glossary,minutes,links}.{json,md}` | `meeting-enrich` | `meeting-enrich`, `meeting-obsidian` (`-links.json`) | Atomically written per stage; cached via SHA-256 fingerprints |
| `Meetings/_artifacts/.enrich/<id>.json` | `meeting-enrich` | `meet-sink` (attaches read-only to `/v1/sessions`), `meeting-obsidian` | Stage status, progress, model metadata, `lastGeneratedSummarySha256` |
| `Meetings/_artifacts/<id>-summary.md` | `meet-sink` (placeholder), `meeting-enrich`, Human | Obsidian transclusion, `meeting-enrich` | `USER_EDITED_SUMMARY` guard preserves human edits |
| `Meetings/_artifacts/.enrich/<id>-candidate-summary.md` | `meeting-enrich` | `meeting-obsidian` modal, `meeting-summarize --promote-candidate` | Staged when `-summary.md` has manual edits |
| `Meetings/_artifacts/revisions/<id>-summary-<ISO>.md` | `meeting-enrich` | Human / Obsidian | Archive copy created before overwriting a human-edited summary |
| `Meetings/Meetings.base` | `meet-sink plugin install` (`wx`), then Human | Obsidian Bases | Created only if missing |
| `~/.config/meet-sink/config.json` | `meet-sink config set` / `service install` | `meet-sink`, `meeting-enrich` | Written atomically with mode `0600` |
| `~/.config/meeting-enrich/config.json` & `confusion-pairs.json` | Human, `meeting-glossary learn`, `meet-sink` (`POST /v1/enrich/confusion-pairs`) | `meeting-enrich`, `meet-sink` | `confusion-pairs.json` serialized under in-process write lock |

---

## Zero-Dependency vs Workspace Boundaries

- **Standalone Userscript (`meet-transcript.user.js`)**: Single-file browser userscript with zero build step and zero external dependencies. Supports both Custom Element subclassing (`<meet-transcript-panel-v5>`) and a `PanelControllerPrototype` fallback for isolated userscript sandboxes.
- **Zero-Dependency Sink (`sink/`)**: Uses only Node.js (`>= 20`) standard library modules (`node:http`, `node:fs`, `node:crypto`, `node:child_process`, etc.) so `meet-sink` can be installed clonelessly (`bun install -g` / `npm install -g`) with zero `node_modules` supply-chain surface.
- **Workspace Packages (`packages/*`)**:
  - `packages/meeting-enrich` (`Node >= 22`, ESM): Uses `ai` (AI SDK v7) + provider SDKs, `@agentclientprotocol/sdk`, `phonemize`, `yaml`, and `zod`.
  - `packages/meeting-obsidian` (TypeScript + `esbuild`): Bundles CodeMirror 6 (`@codemirror/state`, `@codemirror/view`) and Obsidian API integrations into `dist/{main.js,manifest.json,styles.css}`.

---

## Security Boundaries

- **Google Meet DOM & CSP**: All injected UI resides inside an open Shadow DOM root (`<meet-transcript-panel-v5>`). HTML assignments pass through a `TrustedTypes` policy (`window.trustedTypes.createPolicy`) to comply with Meet's strict CSP.
- **Local HTTP Sink (`sink/server.mjs`)**:
  - Binds exclusively to `127.0.0.1` (default port `27182`), rejecting non-loopback `Host` headers (`403`).
  - Validates `Origin` when present (`https://meet.google.com`, `app://obsidian.md`, or loopback `http://`).
  - Enforces `X-Meet-Sink: 1` and `Content-Type: application/json` on `PUT`/`POST`, and rejects `OPTIONS` preflights (`405`), blocking cross-site form/CORS CSRF.
  - Supports optional `authToken` checked via HMAC-SHA256 + `crypto.timingSafeEqual` across `/v1/sessions*` and `/v1/enrich*`.
  - Rejects client-supplied `cmd` in `POST /v1/sessions/:id/run-hook` (`400`) and deep-redacts secrets in `GET /v1/enrich/meta`.
- **BYO ACP Link Discovery (`packages/meeting-enrich/src/link/`)**:
  - Spawns external ACP agents with `clientCapabilities.fs.writeTextFile: false`.
  - Restricts `readTextFile` to canonical `realpath`-checked paths inside `cwd` or `allowedReadRoots`.
  - Denies mutating tool kinds, mutating verb names/titles, shell metacharacters, non-read-only HTTP fetches, and commands outside the allowlist.
