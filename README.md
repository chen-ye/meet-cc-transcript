# meet-transcript

Zero-dependency Google Meet live caption recorder, local Obsidian Markdown sink (`meet-sink`), and modular post-call enrichment pipeline.

---

## Architecture

```mermaid
flowchart TB
  userscript["meet-transcript.user.js (Shadow DOM HUD, IndexedDB)"]
  sink["sink/ — meet-sink (127.0.0.1:27182)"]
  vault["Obsidian Vault (Note.md, _artifacts/*, Meetings.base)"]
  plugin["packages/meeting-obsidian (In-note UI & modals)"]
  acp["BYO ACP Agent (read-only)"]

  subgraph enrich["packages/meeting-enrich (5-stage CLI DAG)"]
    direction LR
    cal["meeting-calendar"] --> gloss["meeting-glossary"] --> mins["meeting-minutes"] --> link["meeting-link"] --> sum["meeting-summarize"]
  end

  userscript -- "PUT /v1/sessions/:id" --> sink
  sink -- "writes notes & transcripts" --> vault
  sink -- "onSessionEndCommand / run-hook" --> enrich
  link -. "read-only ACP" .-> acp
  sum -- "writes -summary.md & .enrich/" --> vault
  plugin -- "GET/POST /v1/*" --> sink
  vault -- "renders note, links & base" --> plugin
```

1. **Stage 1 — Capture ([meet-transcript.user.js](./meet-transcript.user.js))**: Zero-dependency browser userscript using Shadow DOM, `TrustedTypes`, WAI-ARIA caption observers, and `MeetTranscriptDB` (IndexedDB) to capture speaker-attributed transcripts in Google Meet.
2. **Stage 2 — Obsidian Sink ([sink/cli.mjs](./sink/cli.mjs))**: Zero-dependency localhost HTTP daemon (`127.0.0.1:27182`) and native background service (`launchd` / `systemd --user`) that creates human notes once, streams transcript artifacts atomically, and schedules post-call hooks.
3. **Stage 3 — Modular Enrichment & UI ([packages/meeting-enrich](./packages/meeting-enrich/package.json) & [packages/meeting-obsidian](./packages/meeting-obsidian/package.json))**: 5-stage schema-validated CLI DAG (`calendar -> glossary -> minutes -> link -> summarize`) with local/Apple/cloud LLMs, read-only ACP link discovery, SHA-256 edit guards, and an Obsidian plugin. See [docs/architecture.md](./docs/architecture.md) for the data ownership matrix and security boundaries.

---

## Surfaces

### Google Meet HUD

![Google Meet live call with the encapsulated Shadow DOM transcript HUD showing speaker-attributed captions, sink connection status, and export controls](./docs/assets/surface-meet-hud.png)

In-call Shadow DOM HUD (`<meet-transcript-panel-v5>`) showing live speaker-attributed captions, `meet-sink` connection status, active note path, and one-click `Note`, `VTT`, `MD`, and `JSON` exports.

### Obsidian Note & Summary

![Obsidian meeting note in Live Preview showing frontmatter properties, human Notes section, in-note enrichment controls, and transcluded Summary with utterance citations](./docs/assets/surface-obsidian-note.png)

Conflict-free meeting note with human `Notes`, the in-note `meeting-enrich` control strip (`Re-summarize`, `Re-link + Summarize`, `Rebuild All`), and transcluded `Summary` with `^u###` utterance citations.

### Link Trace Modal

![Obsidian Link Trace modal displaying ACP agent telemetry, verified cross-corpus links with evidence quotes, possible related meetings, and discovery cues](./docs/assets/surface-links-modal.png)

Read-only ACP link discovery trace inspecting verified cross-corpus links (`obsidian` / `jira`), quoted evidence, `^u###` anchor tags, discovery cues, and step/tool metrics.

### `Meetings.base`, Options & Teach Term

![Split Obsidian workspace showing the Meetings.base table view on the left and the expanded Options drawer and Teach Glossary Term modal on the right](./docs/assets/surface-meetings-base.png)

Native `Meetings.base` table view alongside the per-session `Options` drawer (`preset`, `chatter`, model overrides, custom instructions) and the `+ Teach Term` glossary modal.

---

## Core Workflows

### 1. Live Google Meet -> Obsidian

1. Install [meet-transcript.user.js](./meet-transcript.user.js) in your browser userscript manager and run `meet-sink` as a background service (`127.0.0.1:27182`).
2. When you open a Google Meet URL, the encapsulated Shadow DOM HUD (`<meet-transcript-panel-v5>`) tracks the 4-state call lifecycle (`home` -> `waiting_room` -> `in_meeting` -> `left_meeting`).
3. On join, the userscript automatically turns on closed captions via WAI-ARIA selectors, resolves your self-identity (attributing your own lines by name/email rather than `"You"`), deduplicates boundary overlaps and split DOM blocks, and persists utterances in browser IndexedDB (`MeetTranscriptDB`).
4. Live utterances stream over `GM_xmlhttpRequest` to `meet-sink`, which maintains a conflict-free 3-file layout in your Obsidian vault:
   - Human note: `Meetings/YYYY-MM-DD HHmm <Title>.md` (created once; safe for live note-taking)
   - Live transcript: `Meetings/_artifacts/<sessionId>-transcript.md` (with `^u###` block IDs) and `<sessionId>-transcript.json`
   - Summary: `Meetings/_artifacts/<sessionId>-summary.md` (transcluded into the human note)
5. Clicking `📝 Note` in the HUD opens the active meeting note directly in Obsidian (`obsidian://open`) without triggering Meet's `beforeunload` dialog. You can also export any live or historical session directly from the HUD as **Markdown (`.md`)**, **JSON (`.json`)**, or **WebVTT (`.vtt`)** with `<v Speaker>` voice tags.
6. After hangup + rejoin grace (`60s`) or missed heartbeat (`180s`), `meet-sink` triggers `onSessionEndCommand` (for example `meeting-enrich run --from-env`) to generate minutes, discover links, and synthesize the summary.

### 2. Obsidian In-Note Controls

With the `meeting-enrich` Obsidian plugin installed (`meet-sink plugin install --enable`), every meeting note renders an interactive enrichment control strip directly above `## Summary` in both **Live Preview** and **Reading View**:

- **Summarize / Re-summarize (Fast)**: Generates a summary (or quickly re-synthesizes from cached minutes when the transcript has not changed).
- **Re-link + Summarize**: Runs read-only cross-corpus link discovery (`link`) followed by `summarize`.
- **Rebuild All**: Re-runs all five stages (`calendar`, `glossary`, `minutes`, `link`, `summarize`).
- **+ Teach Term**: Opens a modal to map a recurring ASR mishearing to its canonical term in `confusion-pairs.json` and optionally refresh `glossary -> minutes -> summarize`.
- **Links**: Opens the link trace modal showing verified links, evidence quotes, `^u###` utterance tags, possible related items, discovery cues, and ACP step/tool metrics.
- **Options Drawer**: Override `preset` (`auto`, `standup`, `1on1`, `review`, `interview`), `chatter` (`aside`, `omit`, `keep`), `minutesModel`, `summarizeModel`, and custom instructions per session.
- **Manual-Edit Protection**: If you manually edit `-summary.md`, enrichment stages a candidate preview instead of overwriting and displays a `Review & Apply…` banner to compare and optionally archive your edit under `_artifacts/revisions/` before applying.
- **`Meetings.base`**: Installed in your meetings folder on `meet-sink plugin install`, giving you a native Obsidian Bases table of all meeting notes (excluding `_artifacts/`).

### 3. Standalone Modular CLI Pipeline

Every enrichment stage in `packages/meeting-enrich` is a composable modular CLI reading files or stdin (`--in -`) and writing validated JSON schemas or Markdown:

```bash
meeting-calendar match --in session-transcript.json --out calendar.v1.json
meeting-glossary match --in session-transcript.json --calendar calendar.v1.json --out glossary.v1.json
meeting-minutes --in session-transcript.json --calendar calendar.v1.json --glossary glossary.v1.json --out minutes.v1.json
meeting-link --in minutes.v1.json --calendar calendar.v1.json --vault-dir ~/Documents/Obsidian --agent-cmd "opencode acp" --out links.v1.json
meeting-summarize --in session-transcript.json --minutes minutes.v1.json --calendar calendar.v1.json --glossary glossary.v1.json --links links.v1.json --out-md summary.md
```

Or run the full DAG in one command:

```bash
meeting-enrich run --session <session-id> --vault-dir "~/Documents/Obsidian"
```

### 4. Backfill & Batch

- **Batch enrichment**: Process historical vault transcripts in bulk with caching, concurrency, and dry-run previews:
  ```bash
  meeting-enrich batch --vault-dir "~/Documents/Obsidian" --missing-only --concurrency 2
  ```
- **Calendar title hydration**: Backfill generic or code-only meeting titles from Google Calendar:
  ```bash
  meeting-calendar backfill --dry-run
  meeting-calendar backfill
  ```
- **Block ID backfill**: Add deterministic `^u###` block anchors to older `*-transcript.md` files:
  ```bash
  meet-sink transcript backfill-ids
  ```
- **Offline userscript sync**: Recordings captured while `meet-sink` was stopped remain in `MeetTranscriptDB` and automatically backfill once `meet-sink` becomes reachable (`syncedUpdatedAt` cursor).

---

## Quick Start & Installation

### 1. Install the Browser Userscript

1. Install [Tampermonkey](https://www.tampermonkey.net/), [Violentmonkey](https://violentmonkey.github.io/), or [ScriptCat](https://docs.scriptcat.org/).
2. Create a new script from [meet-transcript.user.js](./meet-transcript.user.js).
3. Ensure `@grant GM_xmlhttpRequest` and `@connect 127.0.0.1` are enabled so the script can sync to `meet-sink`.

### 2. Install & Start `meet-sink`

Install from GitHub (or link a local clone with `npm install && npm link`):

```bash
bun install -g github:chen-ye/meet-cc-transcript
# or: npm install -g github:chen-ye/meet-cc-transcript

# Point meet-sink at your Obsidian vault and register the OS background service
meet-sink service install --vault-dir "~/Documents/Obsidian"

# Verify service health
meet-sink service status
```

### 3. Configure `packages/meeting-enrich`

Install workspace dependencies from the repository root (`Node >= 22` required for `meeting-enrich`):

```bash
npm install
```

Create `~/.config/meeting-enrich/config.json` (or specify `--config` / `MEETING_ENRICH_CONFIG`). By default it targets a local OpenAI-compatible server at `http://127.0.0.1:1234/v1` (`local:default`), with built-in support for `apple:system` (macOS Apple `FoundationModels` Swift bridge), `google:*`, `anthropic:*`, `openai:*`, custom providers, and a read-only ACP agent for `meeting-link`:

```json
{
  "vaultDir": "~/Documents/Obsidian",
  "minutes": { "model": "local:default", "chatter": "aside" },
  "summarize": { "model": "local:default", "preset": "auto" },
  "link": { "acpCommand": "opencode acp" }
}
```

Wire `meet-sink` to run `meeting-enrich` automatically after calls end:

```bash
meet-sink config set --on-session-end "meeting-enrich run --from-env"
```

### 4. Install the Obsidian Plugin

Build and install the `meeting-enrich` Obsidian plugin and `Meetings.base` view into your vault:

```bash
npm --workspace packages/meeting-obsidian run build
meet-sink plugin install --enable
```

Reload Obsidian (or enable Community Plugins if disabled) and open any meeting note in `Meetings/`.

---

## Documentation

- **For Users**
  - [Obsidian Sink & Plugin Reference](./docs/obsidian-and-sink.md) — 3-file vault layout, `meet-sink` CLI/config/HTTP API, and Obsidian in-note controls
  - [Enrichment Pipeline & CLIs](./docs/enrichment-pipeline.md) — Modular CLI reference, phonetic glossary matching, models (`local`, `apple:system`, cloud), read-only ACP linking, and caching
- **For Developers**
  - [Architecture](./docs/architecture.md) — 3-stage topology, file ownership, workspace boundaries, and security model
  - [Development & Testing](./docs/development.md) — Workspace layout, `npm run check`, CDP / `agent-browser` loop, fixtures, and hygiene rules
  - [Live Google Meet Verification & ScriptCat Deployment](./docs/live-verification.md) — Real Chrome CDP + synthetic WebRTC verification and `sctl` deployment
- **For Agents**
  - [Agent Guidelines (`AGENTS.md`)](./AGENTS.md) — Concise repository index, verification commands, and hard invariants
