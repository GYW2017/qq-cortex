# Changelog

All notable changes to **qq-cortex** are documented in this file.

## [2.0.1] - 2026-12-22

### Security, Reliability & Data-Integrity Hardening
- **Daemon & Subprocess Crash Isolation (Fixes #2, #4, #5)**:
  - Fixed double `res.writeHead` (`ERR_HTTP_HEADERS_SENT`) in `POST /internal/mcp` when a tool throws an uncaught exception; tool exceptions are now caught, logged locally, and returned as sanitized JSON-RPC `isError: true` results.
  - Attached `error` listeners to all `agy` child processes and pipes (`AgySessionPool` warm workers, `runOneShotJson`, `pollQuota`, `HeavyTaskManager`, and `BrowserTaskManager`), with POSIX process-group (`-pid`) termination support.
  - Added error boundaries on `OneBotClient.handleRawEvent`, `TurnQueue.handleRecall`, `ipcServer`, and global `unhandledRejection` / `uncaughtException` handlers, atomic `wx` single-instance lock, loopback-only `daemon_ipc_host` validation, `crypto.timingSafeEqual` IPC Bearer verification, and resilient 10s-bounded shutdown.
- **Zero-Loss Sleep Distillation & Strict Memory Isolation (Fixes #3)**:
  - `SleepRunner` now loads undistilled messages oldest-first within character budget and marks strictly the exact processed primary keys (`WHERE id IN (...)`), eliminating head-truncation loss (>80 backlog / >12k chars) and out-of-order roaming backfill cursor jumps.
  - Memory rewrites must pass `validateMemoryRewrite` and optimistic revision CAS before advancing `distilled=1` or rotating sessions; 3 consecutive validation rejections archive the raw transcript into `memory/review_pending/` to prevent both data loss and pipeline deadlocks.
  - Restricted non-owner private sessions from reading/searching `public/groups/*` and group diaries; sharded group diaries per group (`public/diary/<gid>/<date>.md`, group `append`-only with pre-write backup); fixed person card `append` section parsing for legacy `## 群 <gid>` headings.
- **Outbound Idempotency, Mid-Turn Steering Whitelist, Alarms & Anti-Injection (Fixes #1)**:
  - Separated definitive protocol rejections (`failed`, advancing attempt index) from ambiguous transport/receipt timeouts (`unknown`, locking duplicate send), added same-scope `quote_msg_id` check + plain-text fallback on rejected quotes, added real `{ type: "at" }` support via `mention_user_ids`, and isolated `qq_poke` membership & negative segment IDs.
  - Whitelisted `PreInvocation` mid-turn steering strictly to main chat turns (`runChat`) so callback (`hvcb_*` / `bgcb_*`) and alarm (`almturn_*`) turns never swallow queued messages.
  - Upgraded alarms to a `pending -> firing -> fired` state machine with startup recovery and up to 2 retries when 0 outbound bubbles were sent.
  - Added OneBot WS heartbeat half-open watchdog, deduplicated inbound messages in SQLite before charging `HardGuard` burst counters, hardened `Local4BGate` parse-error accounting & `logprobs` `>= 0.5` probability-mass floor, and sanitized `sender_name` brackets/newlines + multiline transcript indentation to defeat `[主人]` line spoofing.
- **Sandbox Quotas, Streaming Secret Scan & CI**:
  - Added cross-platform Python `nt`/`posix` bootstrap, `PATH` executable lookup, POSIX `RLIMIT_AS`/`RLIMIT_FSIZE` + parent 64MB live disk quota enforcement, concurrency semaphore, `sys._getframe` introspection block, `script_sandbox.access_mode` (`"all" | "owner_only"`), >2MB streaming chunked PEM key scanning, `direct_*` upload GC, 20MB heavy-task staged image cap, and dual-OS GitHub Actions CI workflow template (`scripts/ci.workflow.example.yml`).

## [2.0.0] - 2026-12-22

### Highlights
- **Initial Open-Source Release (`qq-cortex` under MIT License)**:
  - Native Node.js 24 TypeScript (`node:sqlite` WAL) OneBot v11 agentic QQ daemon with hot-reloadable TOML configuration and zero build step.
  - **Dual Agent Backends**:
    - **Antigravity CLI (`agy`) Warm Session Pool**: Persistent `stream-json` subprocess pool with LRU warm slots, seamless `--conversation` resume, real per-step context token metering, and 5h/weekly quota hysteresis state machine.
    - **Codex CLI (`codex app-server`) Structured Driver**: Isolated `CODEX_HOME`, structured JSON action schema, automatic length-trimming & malformed JSON single-turn self-repair, and asynchronous background search/image/drawing tasks.
  - **Three-Tier Attention & Local 4B GPU Gatekeeper**:
    - L1 `HardGuard` ($O(1)$ anti-interruption, peer-bot ping-pong cooldown, non-owner burst fuse, `@`-only & silent group policies).
    - P1 direct fast-merge (`1.2s`), P2 `240s` hot-chat follow-up window with `defer` incomplete-thought hold, and P3 cold-group aggregation with `1-token top_logprobs` binary prefilter + `wake | defer | ignore` JSON evaluation via local `llama-server` (`Qwen3.5-4B`).
  - **`PreInvocation` Mid-Turn Steering & Double-Buffered Memory Distillation**:
    - Live message injection and immediate message-recall turn cancellation before every model step via `PreInvocation` hook (`injectSteps`).
    - Non-blocking background `SleepRunner` distillation into human-readable Markdown drawers (`memory/public/` & `memory/private/`) with zero-gap transitional message bridging across session rotation.
  - **Background Subagents & Sandboxed Multimodal Tools**:
    - Non-blocking `HeavyTaskManager` (SQLite task ledger, per-scope FIFO queue, multi-image/GIF synthesis, roaming history analysis, private file editing, task resume & recall cancellation) and `BrowserTaskManager` (co-op web mini-games with live screenshot callbacks).
    - Two-stage `MediaResolver` (MD5 sticker instant match, local NTQQ cache zero-network read, SILK-to-MP3 voice decoding, nested forward & video rkey revival), SSRF-hardened `CardInspector`, isolated Python `ScriptSandboxRunner`, and multi-provider AI drawing fallback chain.
  - **5-Layer Defense-in-Depth & Embedded WebUI**:
    - Agent schema tool pruning, fail-closed `PreToolUse` whitelist + `realpath` media cage, unforgeable per-process generation tokens (`proc_gen`), strict group/private memory bucketing, and localhost-only CSRF/CSP-protected WebUI (`127.0.0.1:18790`).
