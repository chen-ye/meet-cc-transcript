# Obsidian Vault Contract, `meet-sink`, & Plugin (`meeting-obsidian`)

This document covers the 3-file vault layout, `meet-sink` HTTP/CLI/service behavior, and the `meeting-obsidian` Obsidian plugin.

---

## 3-File Vault Contract

`meet-sink` splits every recorded meeting into a human-owned note and machine-owned artifacts under `vaultDir` (default `meetingsSubdir: "Meetings"`, `artifactsSubdir: "Meetings/_artifacts"`):

```
<vaultDir>/
└── Meetings/
    ├── Meetings.base
    ├── 2026-09-09 1450 Planning Sync.md              # Human note (written once with wx)
    └── _artifacts/
        ├── .state.json                               # meet-sink internal session store
        ├── .enrich/
        │   ├── <sessionId>.json                      # meeting-enrich stage/progress state
        │   └── <sessionId>-candidate-summary.md      # Staged when -summary.md was edited
        ├── revisions/
        │   └── <sessionId>-summary-<ISO>.md          # Archived human-edited summaries
        ├── <sessionId>-transcript.md                 # Canonical Markdown with ^u### IDs
        ├── <sessionId>-transcript.json               # Canonical utterance JSON
        ├── <sessionId>-summary.md                    # Embedded via ![[...]]
        ├── <sessionId>-minutes.md                    # Embedded inside > [!note]- Detailed Minutes
        ├── <sessionId>-minutes.json                  # Stage 1 minutes.v1
        ├── <sessionId>-calendar.json                 # Calendar match calendar.v1
        ├── <sessionId>-glossary.json                 # Glossary matches glossary.v1
        └── <sessionId>-links.json                    # Stage 1.5 links.v1
```

### Single-Writer & Hydration Guarantees

- **Human note (`Meetings/YYYY-MM-DD HHmm <Safe Title>.md`)**:
  - Written once using exclusive create (`wx`). Contains frontmatter (`type: meeting`, `session_id`, `meeting_code`, `started_at`, `date`, `source: google-meet`), an editable `## Notes` section, an embedded summary (`![[...<sessionId>-summary.md]]`), a collapsed `> [!note]- Detailed Minutes` callout (`![[...<sessionId>-minutes.md]]`), and a collapsed `> [!abstract]- Raw Transcript` callout (`![[...<sessionId>-transcript.md]]`).
  - **One-time title hydration**: When a real title arrives later (for example from Meet or `meeting-calendar backfill`), `meet-sink` renames the note **at most once** only if `!titleHydrated && !noteOpened && !noteRenameBlocked`, the existing filename was generic/code-only, and the file's SHA-256 still matches `stubSha256`. Any user edit blocks automatic renames (`noteRenameBlocked = true`).
- **Deterministic block IDs (`^u###`)**: Every utterance in `*-transcript.md` ends with a sequential block anchor (`**[14:50:00] Alex Rivera:** ... ^u001`) matching `u001..uNNN` in `meeting-enrich`.
- **Call lifecycle & timers**:
  - Userscript lifecycles: `prejoin`, `live`, `page_unload`, `left_call`, `backfill`.
  - `left_call` transitions `live -> grace` for `graceSeconds` (default `60s`; `0` finalizes immediately) so brief reloads or rejoins do not prematurely fire Stage 3 hooks.
  - Missed heartbeats finalize `live` sessions after `heartbeatTimeoutSeconds` (default `180s`). The background `tick()` loop runs every `5s`.

---

## `meet-sink` HTTP API & Security Boundary

`meet-sink serve` binds to `127.0.0.1` (default port `27182`) with a `32 MB` JSON body limit.

### Routes

| Method & Path | Purpose |
|---|---|
| `GET /v1/health` | Health probe returning `{ ok, version, vaultDir, activeSessions, totalSessions }` |
| `GET /v1/enrich/meta` | Reads `MEETING_ENRICH_CONFIG` (or `~/.config/meeting-enrich/config.json`), redacts all secrets, and returns config + resolved `vaultDir`, `artifactsDir`, `confusionPairsPath` |
| `POST /v1/enrich/confusion-pairs` | Validates `{ heard, canonical, note? }` and atomically upserts into `confusion-pairs.json` |
| `GET /v1/sessions` | Lists all sessions with `.enrich/<sessionId>.json` state attached |
| `GET /v1/sessions/:sessionId` | Returns full session metadata + `.enrich` state (`404` if missing) |
| `PUT /v1/sessions/:sessionId` | Upserts session utterances, title, and lifecycle (`prejoin`, `live`, `page_unload`, `left_call`, `backfill`) |
| `POST /v1/sessions/:sessionId/open` | Marks `noteOpened = true` and opens the human note via `obsidian://open` |
| `POST /v1/sessions/:sessionId/run-hook` | Triggers `onSessionEndCommand` asynchronously (with optional `enrichOptions`); rejects any client-supplied `cmd` (`400`) |

### Request Protections

- **Loopback Host check**: `Host` must match `127.0.0.1`, `localhost`, or `[::1]` (with optional port), or `403` is returned.
- **Origin allowlist**: When `Origin` is present, only `https://meet.google.com`, `app://obsidian.md`, and loopback `http://` origins are permitted (`403` otherwise). `OPTIONS` returns `405`.
- **CSRF headers**: All `PUT` and `POST` requests require `X-Meet-Sink: 1` (`403` if missing) and `Content-Type: application/json*` (`415` otherwise).
- **Optional Bearer auth**: Setting `authToken` in `~/.config/meet-sink/config.json` enforces `Authorization: Bearer <token>` (compared via HMAC-SHA256 + `crypto.timingSafeEqual`) on all `/v1/sessions*` and `/v1/enrich*` routes (`401` on mismatch).
- **Session ID validation**: Path `:sessionId` must match `/^[A-Za-z0-9._-]+$/` (`1..200` chars, no `.` or `..`).

### Post-Call Hook Environment Variables

When `onSessionEndCommand` runs (either on session finalization or via `POST /v1/sessions/:id/run-hook`), `meet-sink` provides:

- `MEET_SESSION_ID`, `MEET_CODE`, `MEET_TITLE`
- `MEET_VAULT_DIR`, `MEET_OBSIDIAN_ROOT`, `MEET_ARTIFACTS_DIR`
- `MEET_NOTE_PATH`, `MEET_TRANSCRIPT_PATH`, `MEET_TRANSCRIPT_JSON_PATH`, `MEET_SUMMARY_PATH`, `MEET_MINUTES_PATH`, `MEET_MINUTES_JSON_PATH`, `MEET_LINKS_JSON_PATH`
- Optional per-run overrides from Obsidian controls: `MEET_ENRICH_STAGES`, `MEET_ENRICH_PRESET`, `MEET_ENRICH_INSTRUCTIONS`, `MEET_ENRICH_MINUTES_MODEL`, `MEET_ENRICH_SUMMARIZE_MODEL`, `MEET_ENRICH_CHATTER`, `MEET_ENRICH_NO_LINK=1`, `MEET_ENRICH_ALLOW_OVERWRITE_EDITED=1`.

---

## `meet-sink` CLI & Configuration Reference

Configuration is stored at `~/.config/meet-sink/config.json` (override via `--config` or `MEET_SINK_CONFIG`). Defaults (`DEFAULT_CONFIG` in [sink/config.mjs](../sink/config.mjs)):

| Key | Default | CLI Flag (`config set`) |
|---|---|---|
| `port` | `27182` | `--port <n>` |
| `vaultDir` | `""` | `--vault-dir <path>` |
| `meetingsSubdir` | `"Meetings"` | `--meetings-subdir <dir>` |
| `artifactsSubdir` | `"Meetings/_artifacts"` | `--artifacts-subdir <dir>` |
| `graceSeconds` | `60` | `--grace-seconds <n>` |
| `heartbeatTimeoutSeconds` | `180` | `--heartbeat-timeout-seconds <n>` |
| `onSessionEndCommand` | `""` | `--on-session-end <cmd>` |
| `runHookOnBackfill` | `false` | `--run-hook-on-backfill <true\|false>` |
| `authToken` | `""` | `--auth-token <tok>` |

### Commands

```bash
meet-sink serve [--port <n>] [--vault-dir <path>] [--config <path>]
meet-sink config show [--json] [--config <path>]
meet-sink config set [options] [--json]
meet-sink service install [--vault-dir <path>] [--port <n>] [--on-session-end <cmd>] [--platform darwin|linux] [--dry-run] [--json]
meet-sink service uninstall [--platform darwin|linux] [--dry-run] [--json]
meet-sink service status [--platform darwin|linux] [--config <path>] [--json]
meet-sink session list [--config <path>] [--json]
meet-sink hook run <session-id> [--cmd <cmd>] [--dry-run] [--config <path>] [--json]
meet-sink transcript backfill-ids [--vault-dir <path>] [--config <path>] [--dry-run] [--json]
meet-sink plugin install [--plugin-dir <path>] [--enable] [--vault-dir <path>] [--config <path>] [--dry-run] [--json]
```

---

## Obsidian Plugin (`packages/meeting-obsidian`)

Installed into `<obsidianRoot>/.obsidian/plugins/meeting-enrich/` by `meet-sink plugin install --enable`, which also creates `Meetings/Meetings.base` (if not already present) filtering `note.type == "meeting"` in the meetings folder while excluding `_artifacts/`.

### Rendering & Views

- **Live Preview**: Registers a CodeMirror 6 `StateField` (`createMeetingPanelStateField`) that mounts `MeetingPanelController` as a block widget directly above `## Summary` whenever frontmatter carries a meeting `session_id` and Live Preview is active.
- **Reading View**: Registers a `MarkdownPostProcessor` (`registerMeetingReadingView`) that injects the same control strip above the `Summary` heading (skipping embedded notes, blockquotes, callouts, and code blocks).

### Controls, Commands & Modals

- **Control strip buttons**: `Summarize` / `Re-summarize (Fast)`, `Re-link + Summarize`, `Rebuild All`, `+ Teach Term`, `Links`, and `Options` (collapsible drawer for `preset`, `chatter`, `minutesModel`, `summarizeModel`, and custom instructions).
- **Command Palette commands**:
  - `Summarize current meeting`
  - `Re-link & summarize`
  - `Rebuild minutes + summary`
  - `Teach glossary term`
  - `Inspect link trace`
- **Modals**:
  - `TeachTermModal`: Submits `{ heard, canonical, note }` to `POST /v1/enrich/confusion-pairs` and offers `Save` or `Save & Refresh` (`glossary,minutes,summarize`).
  - `LinkTraceModal`: Reads `<sessionId>-links.json` to display agent metrics (`steps`, `toolCalls`, `rejectedCount`, `durationMs`), verified links with quotes/rationale/`^u###` tags, possible related links, and discovery cues.
  - `RevisionConfirmationModal`: Shown when `USER_EDITED_SUMMARY` occurs; renders candidate vs. current edited summary side-by-side with `Keep My Edit` and `Archive My Edit & Apply`.
- **Plugin Settings (`DEFAULT_SETTINGS`)**: `sinkUrl` (`http://127.0.0.1:27182`, with `Test connection`), `authToken`, `defaultPreset` (`auto`), `showInLivePreview` (`true`), and `showInReadingView` (`true`).
