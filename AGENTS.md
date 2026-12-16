# AGENTS.md

Guidance for coding agents working on **opencode-cortex**, a project-scoped business/architecture memory plugin for OpenCode v2.

## Stack & layout

- Runtime / package manager: **Bun**
- Language: TypeScript (`src/`), tests in `tests/` via `bun test`
- Entry: `src/plugin.ts` → `dist/plugin.js`
- Core files:
  - `src/store.ts` — Turso schema v1, vector/keyword search, versioned writes
  - `src/memory-service.ts` — validation, dedup, secrets, optimistic locking
  - `src/inject.ts` — injection text and per-session cache
  - `src/extraction.ts` — incremental selection, prompt shaping, idle extraction
  - `prompts/extract.md` — extraction prompt (Chinese JSON output)
  - `src/tools.ts` — `memory_search` / `memory_mutate`
  - `src/embedding.ts` — local `Xenova/bge-base-zh-v1.5`
  - `src/project.ts` — project marker and per-project DB identity
- Scripts: `scripts/import.ts`, `scripts/export.ts`, `scripts/smoke.ts`

## Commands

```bash
bun install
bun run typecheck
bun run build
bun test
bun run scripts/smoke.ts
```

## Invariants

- Exactly four categories: `domain_rule`, `arch_decision`, `data_constraint`, `pitfall` (including system/integration/operational pitfalls and workarounds).
- `content` ≤ 400 characters (code points, not bytes); extraction auto-truncates slightly oversized content instead of dropping it.
- Only two model-facing tools (`memory_search`, plus optional lightweight `memory_mutate`); import/export stay as scripts.
- `delete` archives (`status=archived`); never hard-delete rows.
- `update`/`delete` require `version`; stale versions are rejected.
- Writes and their vectors live in one row, so a single INSERT/UPDATE is atomic.
- Cosine similarity selects candidates. Without 2nd-pass LLM verification (the default), non-conflicting near-duplicates are skipped and numeric contradictions record conflicts; `tentative` entries (`review_note = 'tentative'`) never block recall of confirmed/protected memories.
- The database stores embedding model, dimensions, dtype and pooling. Mismatch must fail loudly; never re-embed or migrate silently. `embeddingOffline: true` disables remote HuggingFace fetches for air-gapped environments.
- No legacy schema, shard, DiskANN or opencode-mem migration code.
- Never log memory content, secret matches or full request bodies. Logs may include ids, counts, stage timings, similarity values, and redacted error summaries only. `debugCapture: true` (off by default) is the single sanctioned exception: it appends redacted raw model output to `<storagePath>/debug-capture.jsonl` with 0600 permissions and three-day retention.
- One database per project identity; do not add a global cross-project store.
- A lossless daily snapshot of each project database is written to `<storagePath>/backups` (at most one per day, seven retained per project). Encrypted databases keep their encryption in backups. Restore with `scripts/restore.ts`; backup failures are logged and never affect the host.
- Session system prompt snapshot is frozen for the session lifetime (`injectOn: "first"`) and titles are ordered by `created_at ASC` so writes never invalidate inference Prefix Cache; compaction clears the cache.
- Per-turn automatic recall (`autoRecall`) retrieves Top-K bodies via local ONNX embedding in `context` hook and attaches them deterministically by turn key to the current user message without mutating `system`.
- Auto extraction reads only the increment after `session_state.last_extracted_message_id`, debounces on `experimental.idle` (`debounceSeconds`, default 60s, canceled on new user prompt), skips sub-sessions (`parentID` set), and runs single-pass extraction by default (`verifyEnabled: false`).
- Bound increments by message count and text budget, resuming oversized messages at their saved offset. Commit accepted automatic memories and their extraction checkpoint together. On generation, parsing or storage failure, retain the batch and apply stepped `failureBackoffMinutes` (default `[1, 2, 5]`).
- Persist idle jobs before debounce. On restart recover pending jobs, drain backlogs and bound active retries by the configured schedule. Keep `cortex stats` read-only. Include queue and metrics tables in encrypted backups.
- Only adjacent explicit user adoption qualifies an assistant conclusion. AI-summarized + briefly confirmed conclusions are stored as `tentative` (`review_note = 'tentative'`), penalized on recall (`scorePenalty`, default `0.85`), and auto-archived after `ttlDays` (default 14) without recall.
- Dreaming is a separate daily idle pass over confirmed, conflict-free auto pairs. Never write model-generated prose. Check both versions and archive transactionally. Corrections require a newer explicit user source.
- Tool-derived procedures require a scoped write and independent matching readback in the same user turn. Keep raw tool output out of model prompts and logs. Strict verification remains user-only.
- Conversation text is redacted with the same rules as writes before it is sent to the model; never log matched content.
- `autoCaptureDryRun` appends candidates to `dry-run.jsonl` instead of writing memories.
- New memory ids are 8 hex characters; collision retries may lengthen them.
- Auto extraction may only add/update its own `auto` entries. It cannot delete, and it cannot modify `manual` / `import` entries.
- Automatic extraction can mark a possible conflict on a manual or imported entry without overwriting it. Store previous versions when modifying or archiving entries.
- Extraction model defaults to `"inherit"` (following the current session model, falling back to host default) and outputs Chinese JSON only.

## Commits

Conventional Commits only. One logical change per commit. Do not push.

## Security

Do not commit secrets, local databases, model caches or logs. New write paths (auto extraction, import, dreaming) must reuse the same validation and secret checks as `memory_mutate`.
