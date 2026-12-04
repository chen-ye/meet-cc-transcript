# Agent Guidelines (`meet-transcript`)

## Architecture & Key Files

- [`meet-transcript.user.js`](./meet-transcript.user.js): Zero-dependency Google Meet userscript (`<meet-transcript-panel-v5>` Web Component with Shadow DOM, `TrustedTypes` policy, `PanelControllerPrototype` fallback for isolated userscript worlds, IndexedDB `MeetTranscriptDB`, 4-state page lifecycle, self-identity attribution, and `meet-sink` client sync).
- [`sink/`](./sink/cli.mjs): Zero-dependency local `meet-sink` HTTP server, Obsidian 3-file vault writer, service manager (`launchd` / `systemd --user`), and CLI.
- [`test/`](./test/): Offline `node --test` unit and mocked-DOM E2E suites (`userscript-title.test.mjs`, `e2e-userscript-to-sink.test.mjs`, `sink-core.test.mjs`, `sink-server-cli.test.mjs`).
- [`scripts/verify-live-meet.mjs`](./scripts/verify-live-meet.mjs): Live real-Google-Meet CDP verification harness (see [`docs/live-verification.md`](./docs/live-verification.md)).

## Verification Commands

```bash
# Syntax, oxlint (including TDZ no-use-before-define), and offline test suites
npm run check

# Note for macOS sandboxes where TMPDIR points to /var/folders/... (symlinked to /private/var/folders/...):
TMPDIR="$(node -e 'import("node:fs").then(fs=>console.log(fs.realpathSync(require("node:os").tmpdir())))')" npm run check

# Live end-to-end check against real Chrome + https://meet.google.com + ephemeral meet-sink
npm run test:live
```

## Userscript Deployment (`sctl`) & Public Repo Hygiene

- If ScriptCat External Access is connected (`sctl status`), check installed script parity with `sctl get <uuid> -o source` and apply updates with `sctl edit` (requires browser-side user approval).
- **Public repository rules**: Never commit real emails, display names, Google profile avatar URLs, Chrome `browserContextId` / ScriptCat UUIDs, or un-anonymized Meet page HTML dumps into `fixtures/`, `scripts/`, or `test/`. Keep fixture samples anonymized (`Alex Rivera`, `alex@example.com`, `abc-defg-hij`, `https://lh3.googleusercontent.com/a/default-user=s192-c-mo`).
