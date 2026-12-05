# Agent Guidelines (`meet-transcript`)

Agent-only index and hard invariants for `meet-transcript`; human setup and usage docs live in [README.md](./README.md) and [docs/](./docs/architecture.md).

## Commands

```bash
# Syntax, oxlint (including TDZ no-use-before-define), offline tests (root + meeting-enrich), and Obsidian plugin build
npm run check

# macOS sandboxes where TMPDIR points to /var/folders/... (symlinked to /private/var/folders/...)
TMPDIR="$(node -e 'import("node:fs").then(fs=>console.log(fs.realpathSync(require("node:os").tmpdir())))')" npm run check

# Obsidian TypeScript typecheck
npm --workspace packages/meeting-obsidian run typecheck

# Live end-to-end check against real Chrome + https://meet.google.com + ephemeral meet-sink
npm run test:live

# ScriptCat External Access source parity and patch deployment (requires browser-side approval)
sctl status
sctl get <uuid> -o source | diff -u - meet-transcript.user.js
sctl edit <uuid> -f edits.json
```

## Documentation Index

- **Architecture**: [docs/architecture.md](./docs/architecture.md) — 3-stage topology, data ownership, zero-dep vs workspace boundaries, security boundaries
- **Enrichment Pipeline**: [docs/enrichment-pipeline.md](./docs/enrichment-pipeline.md) — `calendar.v1`/`glossary.v1`/`minutes.v1`/`links.v1` contracts, turn stitching, ARPAbet + PanPhon vectors, AI SDK v7 / `apple:system`, ACP read-only gate, caching & `USER_EDITED_SUMMARY`
- **Obsidian & Sink**: [docs/obsidian-and-sink.md](./docs/obsidian-and-sink.md) — 3-file vault contract, HTTP routes & CSRF/Bearer/loopback guards, `meet-sink` CLI, `meeting-obsidian` plugin & `Meetings.base`
- **Development**: [docs/development.md](./docs/development.md) — Workspace layout, `agent-browser`/CDP loop, `npm run check`, `sctl` workflow, anonymized fixtures
- **Live Verification**: [docs/live-verification.md](./docs/live-verification.md) — Synthetic WebRTC + Chrome CDP E2E harness and `sctl` deployment

## Hard Invariants

- **Zero-dependency runtime core**: `meet-transcript.user.js` and `sink/` must remain pure zero-dependency JavaScript (`Node >= 20` built-ins only in `sink/`); never import workspace or npm packages into `sink/` or the userscript.
- **Single-writer data ownership**:
  - `Meetings/_artifacts/.state.json` and `*-transcript.{md,json}` are owned exclusively by `meet-sink`.
  - `Meetings/_artifacts/.enrich/<sessionId>.json` and `*-candidate-summary.md` are owned exclusively by `meeting-enrich`.
  - Human notes (`Meetings/YYYY-MM-DD HHmm <Title>.md`) are created once with `wx`, renamed at most once when untitled/unopened and matching `stubSha256`, and never overwritten.
  - `*-summary.md` is guarded by SHA-256 comparison (`USER_EDITED_SUMMARY`): manual edits are never overwritten without `--allow-overwrite-edited` (which archives to `_artifacts/revisions/` first).
- **Strict `.nullable()` AI SDK schemas**: All Zod schemas in `packages/meeting-enrich/src/schemas/*.mjs` must use `.nullable()` (never `.optional()`) and pass `assertStrictJsonSchema` (`additionalProperties: false`, every key in `required[]`).
- **ACP read-only boundary**: `meeting-link` (`packages/meeting-enrich/src/link/`) must enforce `writeTextFile: false`, `realpath` path containment within `cwd` + `allowedReadRoots`, mutating-verb/shell-metacharacter rejection, and command allowlisting (`DEFAULT_ALLOWED_COMMANDS` / `config.link.allowedCommands`).
- **Public-repo hygiene**: Never commit real emails, display names, Google profile avatar URLs, Chrome `browserContextId`, ScriptCat UUIDs, or internal company acronyms/URLs into `fixtures/`, `scripts/`, `test/`, or `docs/`. Keep sample data anonymized (`Alex Rivera`, `alex@example.com`, `abc-defg-hij`, `https://lh3.googleusercontent.com/a/default-user=s192-c-mo`).
