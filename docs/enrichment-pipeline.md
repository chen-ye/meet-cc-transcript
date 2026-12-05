# Enrichment Pipeline (`packages/meeting-enrich`)

`packages/meeting-enrich` implements a modular, schema-validated enrichment pipeline over Google Meet transcripts. Each stage runs either as a standalone modular CLI (`--in` / `--out` / `--json`) or as part of the `meeting-enrich` DAG orchestrator.

---

## Canonical DAG & Schema Contracts

```
transcript.json ──┬──> [calendar]  ──> calendar.v1.json
                  │                         │
                  ├──> [glossary]  <────────┘──> glossary.v1.json
                  │                                   │
                  ├──> [minutes]   <──────────────────┘──> minutes.v1.json + -minutes.md
                  │                                             │
                  │                    [link]  <────────────────┘──> links.v1.json
                  │                                                       │
                  └──> [summarize] <──────────────────────────────────────┘──> -summary.md
```

### Strict AI SDK Schema Invariant

All structured-output Zod schemas (`packages/meeting-enrich/src/schemas/*.mjs`) use `.nullable()` rather than `.optional()` and are validated with `assertStrictJsonSchema` (`additionalProperties: false`, every property listed in `required[]`) so OpenAI-compatible structured outputs, cloud providers, and Apple `FoundationModels` share identical schema guarantees.

| Schema | Artifact / Output | Key Fields |
|---|---|---|
| `calendar.v1` | `*-calendar.json` | `matched`, `matchType`, `eventId`, `recurringEventId`, `title`, `startTime`, `endTime`, `organizer`, `attendees[]`, `description`, `links[]` |
| `glossary.v1` | `*-glossary.json` | `totalIndexed`, `matches[]` (`canonical`, `abbreviation`, `definition`, `matchedSpan`, `utteranceIds[]`, `score`, `matchSource`) |
| `minutes.v1` | `*-minutes.json` | `sessionId`, `title`, `transcriptUtterancesSha256`, `model`, `chatterMode`, `singleSpeakerWarning`, `verifiedSpeakers[]`, `sections[]` (`heading`, `items[]` with `modality`, `owner`, `dueText`, `explicitCommitment`, `utteranceIds[]`), `unclearSpans[]` |
| `links.v1` | `*-links.json` | `sessionId`, `agent`, `cues[]` (`id`, `kind`, `text`, `utteranceIds[]`), `verified[]` (`cueId`, `relation`, `target`, `evidenceQuote`, `rationale`, `utteranceIds[]`), `possibleRelated[]`, `trace` (`steps`, `toolCalls`, `rejectedCount`, `durationMs`) |

---

## Stage 0: Turn Stitching & Adaptive Chunking

Before LLM extraction (`packages/meeting-enrich/src/minutes/normalize.mjs` and `chunker.mjs`), raw utterances are deterministically normalized:

- **Canonical IDs**: Assigns `u001..uNNN` matching `meet-sink`'s `^u###` transcript anchors.
- **Same-speaker coalescing**: Merges consecutive turns by the same speaker when the prior turn lacks terminal punctuation or the next turn begins lowercase.
- **Backchannel collapsing**: Coalesces `Speaker A -> [<=5-word Speaker B backchannel] -> Speaker A` sequences while preserving backchannels in order and retaining all source `utteranceIds[]`.
- **Oversize turn splitting**: Splits turns exceeding `250` words along sentence boundaries without dropping `utteranceIds[]`.
- **Adaptive chunking**: Budgets `1800` characters per chunk for `apple:*` models and `20000` characters for larger models with a `2`-turn overlap (`DEFAULT_OVERLAP_TURNS = 2`), filtering `glossary.v1` matches per chunk via `filterGlossaryForChunk`.

---

## Stage Reference & Standalone CLIs

### 1. Calendar (`meeting-calendar`)

Matches a session's Meet code (`abc-defg-hij` or lookup ID) and start timestamp against Google Calendar events via the `gws` CLI or a local `--events-file` JSON/NDJSON fixture.

- `meeting-calendar match [--in <file|->] [--session-id <id>] [--code <code|url>] [--start-time <ms|iso>] [--events-file <json>] [--calendar-id <id,...>] [--primary-only] [--page-limit <n>] [--out <file>] [--json]`
- `meeting-calendar backfill [--dry-run] [--sink-url <url>] [--calendar-id <id,...>] [--primary-only] [--events-file <json>] [--json]` — updates untitled or code-only sessions in `meet-sink` via `PUT /v1/sessions/:sessionId`.

### 2. Phonetic Glossary (`meeting-glossary`)

Combines exact/initialism matching, user-taught `confusion-pairs.json` overrides, and phonetic similarity using `phonemize` (ARPAbet) and PanPhon 24-dimensional articulatory feature vectors (`packages/meeting-enrich/src/glossary/`):

- Expands dictionary terms (`.xml`, `.json`, `.tsv`), calendar title/attendee terms, and compound/initialism variants (`LETTER_ARPABET`, `DIGIT_ARPABET`) into normalized 39-phone ARPAbet sequences (`panphon-table.json`).
- Projects phoneme sequences into L2-normalized `Float32Array(384)` vectors (hashed phoneme 1/2/skip-2-grams + boundary anchors + mean/delta 24D PanPhon features + feature bigrams) and scores candidates using cosine similarity and PanPhon weighted edit distance (`panphonWeightedEditDistance`).
- Subcommands:
  - `meeting-glossary match [--in <file|->] [--calendar <file>] [--dict <file>] [--max-matches <n>] [--out <file>] [--json]`
  - `meeting-glossary learn <heard> <canonical> [--note <str>] [--json]` — records an exact override (score `1.0`) in `confusion-pairs.json`.
  - `meeting-glossary list [--calendar <file>] [--dict <file>] [--json]`

Example:
```bash
meeting-glossary learn "sea eye" CI --note "Continuous Integration"
```

### 3. Grounded Minutes (`meeting-minutes`)

Extracts structured `minutes.v1.json` and renders `*-minutes.md` with grounded speaker names, action-item modality/ownership, and citations (`[[<rel>#^u001|14:50]]` in Obsidian mode or `[14:50 ^u001]` standalone).

- `meeting-minutes --in <transcript.json|-> [--calendar <file>] [--glossary <file>] [--notes-file <md>] [--model <provider:model>] [--chatter aside|omit|keep] [--citation-style auto|obsidian|standalone] [--obsidian-root <dir>] [--transcript-rel-path <path>] [--chunk-chars <n>] [--out <minutes.v1.json>] [--out-md <minutes.md>] [--json]`

### 4. Read-Only ACP Link Discovery (`meeting-link`)

Reads `minutes.v1.json` (plus optional `--calendar` and `--notes-file`) and delegates cross-corpus discovery to a Bring-Your-Own ACP agent (e.g. `opencode acp`) via `@agentclientprotocol/sdk`:

- **Read-only enforcement (`src/link/permissions.mjs`, `src/link/acp-client.mjs`)**:
  - Advertises `clientCapabilities.fs: { readTextFile: true, writeTextFile: false }`.
  - Enforces `realpath` path containment inside `--vault-dir` (`cwd`) and `allowedReadRoots`.
  - Injects `OPENCODE_CONFIG_CONTENT` read-only permissions when launching `opencode` (including `execute: 'deny'` so MCP tools are exposed directly with `inputSchema` enforcement instead of Code Mode's JS sandbox).
  - Rejects mutating tool kinds (`edit`, `delete`, `move`, `switch_mode`), mutating verb names/titles (`write`, `patch`, `post`, `put`, `delete`, `submit`, etc.), shell metacharacters (`;`, `&`, `|`, `` ` ``, `$(`, etc.), non-`GET`/`HEAD`/`OPTIONS` fetches, and `rg --pre` / `--hostname-bin`.
  - Restricts shell/execute commands to an explicit prefix allowlist (`link.allowedCommands`, defaulting to read-only queries such as `rg`, `gws calendar`, etc.).
  - Explicitly allows only the exact `submit_links` output tool (`meeting_link_output_submit_links` / `submit_links`) when `kind` is `other`/null and `locations` is empty.
- **Schema-enforced `submit_links` MCP tool (`src/link/mcp-submit.mjs`, `src/link/mcp-submit-stdio.mjs`)**:
  - Attaches an ephemeral `meeting_link_output` MCP server (`127.0.0.1:0` Streamable HTTP with per-session Bearer auth when `mcpCapabilities.http` is `true`, or stdio fallback otherwise) exposing `submit_links` with strict `inputSchema` derived from `LinksAgentOutputSchema`.
  - Validates `tools/call` arguments inline via `LinksAgentOutputSchema.safeParse`, returning `isError: true` on schema errors so the agent corrects its payload before finishing.
- **Fallback repair & anti-spam gate (`src/link/gate.mjs`)**: Falls back to `extractAgentJson` + 1-turn JSON schema repair only if the agent skips `submit_links`, drops verified links missing a non-empty `evidenceQuote` or valid relation, deduplicates by `source::id`, and enforces caps (`maxVerified: 10`, `maxPossibleRelated: 3`).
- `meeting-link [--in <minutes.v1.json|->] [--calendar <file>] [--notes-file <md>] [--vault-dir <dir>] [--agent-cmd <cmd>] [--timeout-ms <ms>] [--out <links.v1.json>] [--json]`

### 5. Grounded Summary & Revision Guard (`meeting-summarize`)

Synthesizes `*-summary.md` starting directly with `### Summary` (`### Decisions`, `### Action Items`, `### Key Topics`, `### Related Context`) with:

- **Presets**: `auto`, `standup`, `1on1`, `review`, `interview`.
- **Length scaling**: Adapts depth automatically (`brief`, `standard`, `comprehensive`) based on transcript word/utterance/item counts.
- **User notes emphasis**: Weights topics, headings, and **bolded** phrases found in the parent note's `## Notes` section.
- **Post-processing**: Strips accidental code fences/preambles, normalizes ASR terms via `confusion-pairs.json` and glossary matches (protecting links/wikilinks/code), and skips generation on trivial calls (`<5` words and `<160` formatted chars unless `--force` or user notes exist).
- **`USER_EDITED_SUMMARY` revision guard (`src/summarize/revision.mjs`)**: Compares `-summary.md` against `lastGeneratedSummarySha256` in `.enrich/<sessionId>.json`. If a human edited `-summary.md`, writes `_artifacts/.enrich/<sessionId>-candidate-summary.md` and sets `status: "needs_confirmation"`, `errorCode: "USER_EDITED_SUMMARY"`. Passing `--allow-overwrite-edited` or `--promote-candidate` archives the human copy to `_artifacts/revisions/<sessionId>-summary-<ISO>.md` before updating `-summary.md`.
- `meeting-summarize --in <transcript.json|-> [--minutes <file>] [--calendar <file>] [--glossary <file>] [--links <file>] [--notes-file <md>] [--confusion-pairs <json>] [--model <provider:model>] [--preset <name>] [--instructions <text>] [--out-md <summary.md>] [--force] [--allow-overwrite-edited] [--promote-candidate] [--session <id>] [--json]`

---

## AI SDK v7 & `apple:system` Swift Bridge

`createMeetingProviderRegistry` (`src/providers/registry.mjs`) routes `<provider>:<modelId>` specs across:

- `local:<model>` — OpenAI-compatible server (default `http://127.0.0.1:1234/v1`, `local:default`).
- `apple:system` — macOS on-device Apple `FoundationModels` bridge (`swift/apple-fm.swift`). Lazily compiled with `swiftc -O -parse-as-library` to `~/.cache/meeting-enrich/bin/apple-fm-<hash>` under an in-process lock (`compileLocks`) and wrapped as an AI SDK `specificationVersion: 'v4'` provider.
- `google:<model>`, `anthropic:<model>`, `openai:<model>` — First-party AI SDK v7 providers configured via `$ENV_VAR` tokens.
- `providers.custom.<id>` — Arbitrary OpenAI-compatible endpoints with custom headers and `supportsStructuredOutputs`.

---

## Orchestrator, Caching & Batch (`meeting-enrich`)

`meeting-enrich` coordinates the full DAG for one session or a vault batch:

- **Automatic stage widening**: Requesting `--stages summarize` automatically widens to `glossary,minutes,summarize` when `minutes.v1.json` is missing or its `transcriptUtterancesSha256` no longer matches `transcript.json` (for example after rejoining a call).
- **Stage fingerprint cache**: Each stage computes a canonical SHA-256 input fingerprint stored in `_artifacts/.enrich/<sessionId>.json` and skips unchanged stages unless `--force` is passed.
- **Commands**:
  - `meeting-enrich run [--from-env | --session <id>] [--vault-dir <dir>] [--stages <csv>] [--no-link] [--preset <name>] [--instructions <text>] [--minutes-model <spec>] [--summarize-model <spec>] [--chatter <aside|omit|keep>] [--force] [--dry-run] [--allow-overwrite-edited] [--json]`
  - `meeting-enrich batch [--vault-dir <dir>] [--missing-only] [--stages <csv>] [--no-link] [--limit <n>] [--concurrency <n>] [--dry-run] [--force] [--json]`

---

## Configuration (`~/.config/meeting-enrich/config.json`)

Override the path with `--config` or `MEETING_ENRICH_CONFIG`. String values starting with `$VAR` or `${VAR}` in `apiKey` / `headers` resolve dynamically from environment variables.

| Key | Default | Description |
|---|---|---|
| `sinkUrl` | `http://127.0.0.1:27182` | `meet-sink` base URL |
| `sinkConfigPath` | `~/.config/meet-sink/config.json` | Path to `meet-sink` config |
| `vaultDir` | `""` | Default Obsidian vault directory |
| `cacheDir` | `~/.cache/meeting-enrich` | Cache directory for compiled `apple-fm` binary and glossary index |
| `providers.local` | `baseURL: http://127.0.0.1:1234/v1`, `defaultModel: "default"` | Local OpenAI-compatible provider |
| `providers.apple.enabled` | `true` | Enable `apple:system` Swift bridge on macOS |
| `minutes` | `model: "local:default"`, `chatter: "aside"`, `temperature: 0.1` | Stage 1 extraction defaults |
| `summarize` | `model: "local:default"`, `preset: "auto"`, `temperature: 0.2` | Stage 2 synthesis defaults |
| `link` | `acpCommand: ""`, `timeoutMs: 120000`, `maxVerified: 10`, `maxPossibleRelated: 3` | Stage 1.5 ACP discovery defaults |
| `glossary` | `sources: []`, `confusionPairsPath: ""` | Extra `.xml`/`.json`/`.tsv` dictionaries and learned pairs path |
| `calendar` | `gwsCommand: "gws"`, `calendarId: "primary"` | Google Calendar CLI settings |
