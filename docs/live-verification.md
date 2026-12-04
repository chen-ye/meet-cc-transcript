# Live Google Meet Verification & ScriptCat Deployment

This project's mocked Node unit/E2E suite (`npm test`) runs fast and offline, while [`scripts/verify-live-meet.mjs`](../scripts/verify-live-meet.mjs) verifies [`meet-transcript.user.js`](../meet-transcript.user.js) end-to-end against a **real `https://meet.google.com` call** and an ephemeral `meet-sink` vault.

---

## Why Direct CDP + Synthetic Media

1. **Direct Chrome DevTools WebSocket (`DevToolsActivePort`)**: `agent-browser --cdp` can stall (`os error 35`) on long-lived Chrome profiles with hundreds of open tabs. Connecting directly over `ws://127.0.0.1:<port><wsPath>` with handshake retries avoids scanning/attaching to unrelated tabs and isolates automation to a newly created test tab (`Target.createTarget` → `Target.closeTarget`).
2. **ScriptCat External Access (`sctl`)**: When [ScriptCat External Access](https://docs.scriptcat.org/en/docs/use/external-access/) is paired, `sctl` lets you inspect source parity (`sctl get <uuid> -o source`) and push content-anchored patches (`sctl edit`) directly to the installed userscript with browser-side approval.
3. **Isolated Synthetic WebRTC Media (`getUserMedia` override)**: Only the ephemeral CDP test tab overrides `navigator.mediaDevices.getUserMedia` via `Page.addScriptToEvaluateOnNewDocument`, feeding:
   - a static `<canvas>.captureStream(5)` video track (physical webcam never activates), and
   - an `AudioContext` `MediaStreamAudioDestinationNode` playing a generated speech WAV (via macOS `say` + `afconvert`, or `--wav <path>`) so Google Meet's production ASR engine emits real live captions without touching your physical microphone.
4. **Ephemeral `meet-sink` Vault**: Spins up an in-process `SinkEngine` + `createSinkServer` targeting a temporary `.obsidian` directory in `os.tmpdir()` with an `openExternal` spy (preventing Obsidian window focus-steal) and restores any prior `localStorage` keys on exit.

---

## Prerequisites

1. Google Chrome running with remote debugging enabled (`chrome://inspect` → *"Allow remote debugging"* or `--remote-debugging-port=9222`) and signed into Google Meet.
2. [`meet-transcript.user.js`](../meet-transcript.user.js) installed in ScriptCat (or Tampermonkey/Violentmonkey).
3. No separate `meet-sink` daemon listening on port `27182` (or pass `--port <n>` when testing with `--inject`, noting userscript `@connect` / `meet_sink_config_v1`).
4. On macOS, `say` and `afconvert` are built in; on Linux, pass `--wav <path-to-16khz-wav>`.

---

## Running Live Verification

```bash
# Default: checks ScriptCat parity via sctl, runs live Meet E2E, and cleans up temp artifacts
npm run test:live

# Preserve screenshots of Waiting room, In-call drawer, and Post-call screens
node scripts/verify-live-meet.mjs --keep-screenshots ./tmp-live-shots

# Inject local userscript directly via CDP instead of ScriptCat
node scripts/verify-live-meet.mjs --skip-sctl-check --inject
```

### What `npm run test:live` Verifies

- **Waiting room**: Mints a fresh room via `https://meet.google.com/new`, reopens it in the pre-join greenroom, verifies yellow `Waiting room` HUD pill, resolved self-identity button, and `📝 Note` (`prejoin` stub filename uses room code rather than tooltip-doubled `Ready to join?Ready to join?`).
- **In-call + Real Meet ASR**: Clicks `Join now`, confirms auto-enabled live captions (`Captions and translation` `aria-pressed="true"`), feeds speech WAV into WebRTC audio, asserts captured speaker is attributed (never literal `"You"`), verifies live drawer layout (`#btn-self-identity` width & single-line `#tab-live`), toggles `name` ↔ `email`, checks clean `<v Speaker>` WebVTT output, and verifies `meet-sink` writes `-transcript.md`.
- **Post-call + Stage 3 hook**: Clicks `Leave call`, confirms gray `Call ended` HUD pill, waits for `grace` → `ended`, confirms Stage 3 hook writes `-summary.md`, and asserts user edits in the human note were never overwritten.

---

## Deploying Edits via `sctl`

```bash
# Confirm daemon + browser extension pairing
sctl status

# List installed scripts and get UUID
sctl get

# Verify source parity against local checkout
sctl get <uuid> -o source | diff -u - meet-transcript.user.js

# Request an edit (opens ScriptCat approval diff tab in Chrome)
sctl edit <uuid> -f edits.json
```
