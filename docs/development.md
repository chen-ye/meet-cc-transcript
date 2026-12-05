# Development & Testing

---

## Workspace Layout

```
.
├── meet-transcript.user.js        # Zero-dependency Google Meet userscript
├── sink/                          # Zero-dependency meet-sink CLI, server, engine, service manager
│   ├── cli.mjs                    # Entrypoint (`meet-sink` bin)
│   ├── config.mjs                 # Config load/save & home-path contraction
│   ├── core.mjs                   # SinkEngine, 3-file vault writer, lifecycle timers, hooks
│   ├── server.mjs                 # Loopback HTTP server, CSRF/Origin/Bearer auth, redactSecretsDeep
│   └── service.mjs                # launchd (macOS) & systemd --user (Linux) generators
├── packages/
│   ├── meeting-enrich/            # Modular enrichment CLIs, AI SDK v7 bridge, phonetics, ACP client
│   │   ├── bin/                   # meeting-calendar, meeting-glossary, meeting-minutes, meeting-link, meeting-summarize, meeting-enrich
│   │   ├── src/                   # calendar/, enrich/, glossary/, link/, minutes/, providers/, schemas/, summarize/
│   │   ├── swift/apple-fm.swift   # Apple FoundationModels LanguageModelV4 bridge
│   │   └── test/                  # Enrichment unit & pipeline tests
│   └── meeting-obsidian/          # Obsidian plugin (TypeScript + CodeMirror 6 + esbuild)
│       ├── src/                   # live-preview, reading-view, panel, modals, store, settings, api
│       ├── test/                  # Plugin unit tests
│       └── dist/                  # Built plugin bundle (`manifest.json`, `main.js`, `styles.css`)
├── scripts/
│   ├── verify-live-meet.mjs       # Real Google Meet CDP + synthetic WebRTC + ephemeral sink E2E check
│   └── backfill-gcal-titles.mjs   # Standalone Google Calendar title backfill helper
├── fixtures/                      # Anonymized DOM, accessibility, and export samples
├── test/                          # Root userscript, sink, and mocked-DOM E2E test suites
└── docs/                          # Architecture, pipeline, sink/plugin, dev, and live-verification docs
```

---

## Running Checks & Tests

```bash
# Full offline verification: userscript syntax check, oxlint (including TDZ no-use-before-define),
# root + meeting-enrich node --test suites, and meeting-obsidian esbuild bundle
npm run check

# Workaround for macOS sandboxes where TMPDIR points to a /var/folders/... symlink:
TMPDIR="$(node -e 'import("node:fs").then(fs=>console.log(fs.realpathSync(require("node:os").tmpdir())))')" npm run check

# Typecheck the Obsidian TypeScript plugin
npm --workspace packages/meeting-obsidian run typecheck

# Run root tests only or enrichment tests only
npm test
npm --workspace packages/meeting-enrich test
```

Root `test/` suites:
- [test/userscript-title.test.mjs](../test/userscript-title.test.mjs)
- [test/e2e-userscript-to-sink.test.mjs](../test/e2e-userscript-to-sink.test.mjs)
- [test/sink-core.test.mjs](../test/sink-core.test.mjs)
- [test/sink-server-cli.test.mjs](../test/sink-server-cli.test.mjs)
- [test/backfill-gcal-titles.test.mjs](../test/backfill-gcal-titles.test.mjs)

---

## Live Chrome CDP & `agent-browser` Workflow

When inspecting Google Meet DOM changes or prototyping userscript changes against an active Chrome session:

1. **Connect via `DevToolsActivePort`** (or `chrome://inspect` remote debugging):
   ```bash
   PORT=$(head -n 1 "$HOME/Library/Application Support/Google/Chrome/DevToolsActivePort")
   WS_PATH=$(sed -n '2p' "$HOME/Library/Application Support/Google/Chrome/DevToolsActivePort")
   agent-browser connect "ws://127.0.0.1:${PORT}${WS_PATH}"
   ```
2. **Capture**: Inspect WAI-ARIA trees (`agent-browser snapshot -c`) and live caption regions (`[role="region"][aria-label*="caption" i]`) without mutating Meet's UI.
3. **Write**: Keep all UI encapsulated in `<meet-transcript-panel-v5>` Shadow DOM with `TrustedTypes` (`safeSetHTML`) and `PanelControllerPrototype` sandbox fallback.
4. **Inject & Monitor**: Evaluate updated userscript code in the active Meet tab or run the automated CDP harness.

### Automated Live Verification & `sctl` Deployment

For repeatable end-to-end verification against real `https://meet.google.com` using isolated synthetic WebRTC streams (no physical mic/camera) and an ephemeral `meet-sink` vault, plus `sctl` ScriptCat External Access inspection/patching, see:

- [Live Google Meet Verification & ScriptCat Deployment](./live-verification.md)

---

## Fixtures & Public-Repo Hygiene

Anonymized fixtures for offline testing and DOM reference live in `fixtures/`:

- [fixtures/caption-region-sample.html](../fixtures/caption-region-sample.html) — Anonymized live caption DOM hierarchy
- [fixtures/waiting-room-sample.html](../fixtures/waiting-room-sample.html) — Anonymized pre-join greenroom DOM hierarchy
- [fixtures/accessibility-tree-sample.json](../fixtures/accessibility-tree-sample.json) — Meet accessibility tree and call controls snapshot
- [fixtures/transcript-export-sample.md](../fixtures/transcript-export-sample.md) — Example exported Markdown transcript
- [fixtures/transcript-export-sample.json](../fixtures/transcript-export-sample.json) — Example exported JSON transcript
- [fixtures/transcript-export-sample.vtt](../fixtures/transcript-export-sample.vtt) — Example exported WebVTT transcript

**Public repository hygiene**: Never commit real email addresses, display names, Google profile avatar URLs, Chrome `browserContextId`, ScriptCat UUIDs, or un-anonymized Meet page HTML dumps into `fixtures/`, `scripts/`, `test/`, or `docs/`. Always use anonymized placeholders (`Alex Rivera`, `alex@example.com`, `abc-defg-hij`, `https://lh3.googleusercontent.com/a/default-user=s192-c-mo`).
