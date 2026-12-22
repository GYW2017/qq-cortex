# Changelog

All notable changes to **qq-cortex** are documented in this file.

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
