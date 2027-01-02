# Changelog

All notable changes to **qq-cortex** are documented in this file.

## [2.19.0] - 2027-01-03

### Added & Hardened
- **Windows `.cmd` Shim Direct-Node CLI Launcher & Guaranteed Process-Tree Reaping (`src/utils/cli-launch.ts` / `src/drivers/*` / `src/drawing/image-provider.ts`)**:
  - Added `extractNpmNodeTargetFromCmd`, `buildSafeCliLaunchSpec`, `runBoundedCliCommand`, and `killProcessTreeAndWait`: automatically resolves Windows npm/pnpm/corepack `.cmd` shims straight to their underlying Node `.js/.mjs/.cjs` entrypoint (`process.execPath` with `shell: false`), eliminating `cmd.exe` quote/`%VAR%`/newline argument mangling and Node 24 `spawn EINVAL` errors across Grok CLI and Agy CLI invocations, while reaping full parent+grandchild process trees (`taskkill /T /F` on Windows / `-pid` on POSIX) and awaiting OS exit confirmation on timeouts or aborts.
- **Crash-Proof `.last-good.json` Dual-Snapshot State Persistence (`src/utils/resilient-json-state.ts` / `src/scheduler/grok-feed-sync.ts` / `src/drivers/agy-session-pool.ts` / `src/whaletown/whaletown-service.ts`)**:
  - Added `readResilientJsonStateSync` and `writeResilientJsonStateSync` with Windows `EPERM`/`EBUSY` atomic rename retry backoff: every validated state save (`grok_sync_state.json`, `quota_state.json`, `autopilot.json`) maintains a companion `.last-good.json` snapshot; if power loss or an abrupt crash leaves a state file empty or half-written, the corrupted file is preserved as `.corrupt-<ts>.bak` (capped at 3) and the daemon seamlessly self-heals from `.last-good.json` without losing broadcast deduplication watermarks or autopilot state.
- **Zero-Side-Effect Read-Only Full-Stack Health Doctor (`scripts/doctor.ts` / `npm run doctor` / `src/qq/gif-motion-sheet.ts`)**:
  - Added `npm run doctor` (`--json` supported): performs a fast, strictly read-only 10-point diagnostic across Node 24+ runtime, config/persona schemas, read-only SQLite `PRAGMA quick_check`, Daemon/OneBot/4B-Gate/outbound-proxy connectivity, active backend & Grok CLI binaries, and `ffmpeg`/Python (`PIL`, `av`, `pypdf`)/`yt-dlp`/ASR toolchains with automatic masking of QQ IDs and proxy endpoints, and enhanced `resolveFfmpegBinary` to discover `imageio_ffmpeg` inside custom configured Python virtual environments.

## [2.18.9] - 2027-01-03

### Added & Improved
- **Overseas Tech/Community Proxy Allowlist, Structured GitHub Deep Inspector & Proactive SPA Headless-Browser Guidance (`src/qq/card-inspector.ts` / `src/mcp/router.ts`)**:
  - Expanded `PINNED_FOREIGN_PROXY_DOMAINS` in `CardInspector` to cover mainstream overseas developer, AI, research, package-registry, and community domains (`github.com`, `githubusercontent.com`, `gitlab.com`, `huggingface.co`, `arxiv.org`, `reddit.com`, `wikipedia.org`, `stackoverflow.com`, `npmjs.com`, `pypi.org`, `crates.io`, `medium.com`, `substack.com`, `news.ycombinator.com`, etc.) when `network.proxy_url` is configured, while keeping unlisted domains strictly on socket `lookup`-pinned direct connections and sanitizing proxy socket error strings so proxy host/port details are never echoed.
  - Added `parseGitHubTarget` and `inspectGitHubUrl`: natively parses GitHub repository/tree pages (metadata, stars/language/license, directory listing, and full `README.md` with automatic `raw.githubusercontent.com` + HTML `<article>` fallback on anonymous `403/429` API rate limits and `.md` persistence for long READMEs), single source files (`/blob/` & `raw.githubusercontent.com` with `#Lstart-Lend` line-anchor extraction), commit `.patch` unified diffs, Issues/PRs, Releases, and Gists, plus CJK fullwidth punctuation boundary trimming in `normalizeCardTargetUrl`.
  - Added automatic SPA empty-shell detection and updated `qq_inspect_card` / `qq_browser_game` tool prompts so pure client-rendered SPA pages without static HTML text proactively guide the agent to render and read via `qq_browser_game`.
  - Sanitized `config/config.example.toml` (`network.proxy_url = ""`) and extended `scripts/check-privacy.ts` to dynamically scan for local `config.network.proxy_url` endpoints/ports.

## [2.18.8] - 2027-01-02

### Added & Improved
- **Dual-Track Recall Physical Isolation (`storage.webui_preserve_recalled_messages`) & Smart Warm-Session Preservation on Unrelated Recalls (`src/db.ts` / `src/scheduler/turn-queue.ts` / `src/qq/media-resolver.ts` / `src/webui/*`)**:
  - Added optional `storage.webui_preserve_recalled_messages` (default `false` in open-source template to preserve zero-disk-trace `PRAGMA secure_delete = ON` wiping; toggleable in WebUI Settings): when enabled, recalled messages freeze their pre-recall text, inline quote snippets, and media tokens (`is_recalled = 1` with eager pre-revocation image/sticker caching) into dedicated Owner-WebUI-only SQLite columns (`webui_rendered_text`, `webui_media_json`) rendered with a `已撤回 · 后台留档` badge in WebUI chat history and `【已撤回】` in Turn Reviews, while **all AI-visible columns, history/search tools, quote lookups, media resolvers, subagents, and memory distillers remain 100% physically scrubbed and isolated**; disabling the switch immediately purges all retained WebUI recall snapshots.
  - Refined `TurnQueue.handleRecall` warm-conversation invalidation using `activeTurnSourceIds`, `lastBuiltPromptMaxRowId`, and `scope_sessions.last_seen_msg_id`: recalling unread ambient messages (`id > last_seen_msg_id`) or debounce-queued messages that never entered the LLM context no longer resets the group's warm session, while recalling any message (or cascaded quote ancestor) already delivered to an active or saved conversation continues to interrupt and rotate the session immediately.

## [2.18.7] - 2027-01-02

### Added
- **Multimodal Group-File Video (`.mp4`/`.mov`/`.m4v`/`.webm`/`.mkv`) & Original-Image Viewing (`src/qq/onebot-client.ts` / `src/qq/media-resolver.ts` / `src/mcp/router.ts`)**:
  - Enabled `OneBotClient` (across direct group messages, merged forwards, and quote lookups) to register group-file video and original-image uploads (`type: "file"`) as watchable scoped `vid_*` / `img_*` media items via `qq_prepare_media`, while keeping arbitrary non-media group files (`.zip`, `.exe`, documents) safely isolated.
  - Extended `MediaResolver` to recognize Tencent FTN (`*.ftn.qq.com`) download expirations and automatically refresh signed URLs via OneBot `/get_group_file_url`, validate MP4/QuickTime/Matroska/WebM container headers, pass `<= 20 MB` native `.mp4` files directly to `read_file` with zero transcoding overhead, and automatically transcode `> 20 MB` (up to `150 MB`) or `.mov`/`.webm`/`.mkv` group video files into `360p` H.264+AAC MP4s via `ffmpeg`.

## [2.18.6] - 2027-01-02

### Fixed & Improved
- **Focused Morning Brief Search Budget, Activity-Aware Streaming Watchdog & Partial-Stream Salvage (`src/drivers/grok-search.ts`)**:
  - Added an explicit `6–9` query `SEARCH BUDGET & SPEED RULE` (batching broad topic queries and avoiding slow `open_page` deep crawls when search snippets already confirm facts and primary URLs) to `buildMorningDigestInstructions`, preventing `grok-4.7-build-fast` from running 30+ sequential `web_search`/`open_page` calls that stretched generation past 3 minutes.
  - Replaced the fixed `180s` `execFile` wall-clock timeout in `grokGenerateMorningDigest` with an activity-aware streaming subprocess runner (`runStreamingGrokCliProcess`: `180s` per-event idle watchdog + `360s` total ceiling + `8 MiB` stream buffer + completed `assistant` digest salvage + granular `429` / auth / proxy / timeout diagnostics), and normalized all Grok CLI `--cwd` paths via `path.resolve`.

## [2.18.5] - 2027-01-01

### Added & Improved
- **WeChat Official Account (`mp.weixin.qq.com`) Deep Extraction, `8 MiB` Streaming HTML Prefix Reader & Multi-Page Image-Post `2×2` Stitching (`src/qq/card-inspector.ts` / `src/mcp/qq-mcp.ts`)**:
  - Upgraded `CardInspector` webpage reading from a `512 KiB` hard cutoff to an `8 MiB` streaming UTF-8 prefix reader (`readBoundedTextPrefix`), eliminating `"卡片网页体积过大或读取超时"` failures on modern WeChat Official Account pages that inline `4.2–5.5 MiB` of `__INLINE_SCRIPT__` bundles before/after `#js_content`.
  - Added `extractWeChatArticleData` for `mp.weixin.qq.com` articles: extracts exact `#activity-name` title, `#js_name` account name, Beijing publish timestamp, `msg_source_url` ("阅读原文" original link), balanced `#js_content` / `#js_image_desc` Markdown (stripping inline JS/QR-code footer noise), and explicit environment-verification / deleted-article diagnostics.
  - Added automatic full-article Markdown persistence (`article_<hash>.md` under scoped `media_cache` for articles exceeding `3,800` chars) so long articles and legal texts can be read in full via `read_file` without truncation.
  - Added native support for pure-image / scanned-document WeChat posts (including `data-src` lazy-loaded `mmbiz.qpic.cn` pages and `picture_page_info_list` carousels, filtering out thin decorative divider banners): downloads up to `24` content pages concurrently, stitches `2×2` high-resolution labeled reading sheets (`PAGE 1`..`PAGE N`) via Pillow, and registers scoped `img_card_*` `media_id`s for fast full-document `qq_dispatch_task` subagent review.

## [2.18.4] - 2026-12-31

### Fixed & Improved
- **Multi-Radar Quota-Reset Ensemble (`airesetalert.com`), Wave-Level Schedule Deduplication & Distinct Broadcast Titles (`src/drivers/grok-search.ts` / `src/scheduler/grok-feed-sync.ts`)**:
  - Integrated `https://airesetalert.com/api/events` alongside `didcodexreset.com` and `agyreset.com` as a zero-SPOF 3-radar structured ensemble (covering both `codex` and `antigravity` including co-founder `@_anshulr` in a single JSON stream with per-post `stage` tags and `forecast` windows, filtering out `type: "policy"` items, and still cross-verifying every tweet via 64-bit X Snowflake timestamps + `api.fxtwitter.com` / `api.vxtwitter.com`).
  - Fixed a misclassification bug where follow-up schedule-clarification replies (such as `"@Cowsep Tomorrow = Reset"` attached to `confirmationSources` of an unfulfilled `kind: "reset_scheduled"` event) were falsely tagged as immediate resets (`reset_now`), and unified badge vs. summary semantics under a single classifier (`classifyQuotaResetTweetKind`).
  - Added wave-level `(platform, kind, waveId)` deduplication (`seenQuotaResetWaveKeys` + automatic migration from `seenQuotaResetStatusIds`): each reset wave broadcasts at most one schedule preview (`announce`) and one live rollout (`complete`), suppressing follow-up clarification replies in the same wave while guaranteeing immediate delivery when the actual reset rolls out.
  - Separated broadcast headers and badges into `【AI 额度重置排期预告】` (`📢 排期预告（尚未重置）`) vs. `【⚡ AI 额度已重置】` (`⚡ 额度已重置`), added Beijing Time forecast hints, and upgraded quote extraction to surface the concluding reset/schedule sentence of multi-paragraph tweets.

## [2.18.3] - 2026-12-30

### Improved & Hardened
- **Warm `agy` Worker Idle TTL Reaping & Fast First-Step Zombie Self-Healing (`src/drivers/agy-session-pool.ts` / `src/config.ts`)**:
  - Added proactive background reaping and pre-turn idle expiration for warm `agy` subprocesses (`models.warm_worker_idle_ttl_sec = 240`, `0` to disable): idle workers exceeding 4 minutes are cleanly recycled (immediately revoking their per-process IPC bearer token) and seamlessly resumed via `--conversation <id>` on the next wake, preventing half-open upstream stream stalls after long idle periods.
  - Added a fast first-step responsiveness guard when reusing an existing warm worker (`models.warm_reuse_first_step_timeout_ms = 25000`, `0` to disable): if a reused warm subprocess emits zero `step_update` / tool events within 25 seconds with zero side effects and no cancellation, `AgySessionPool` immediately terminates the unresponsive process and transparently respawns a fresh worker resuming the same conversation instead of waiting out the full 90-second `turn_timeout_ms` watchdog.

## [2.18.2] - 2026-12-30

### Added
- **Startup & WebSocket Reconnect 60s Missed Direct-Call Catch-Up (`src/qq/onebot-client.ts` / `src/index.ts` / `src/config.ts`)**:
  - Added `OneBotClient.catchUpMissedRecentDirectMessages` (configurable via `network.reconnect_catchup_sec = 60`, `0` to disable): automatically scans active groups and owner private chat upon daemon startup or OneBot WebSocket reconnect to recover human `@` mentions, replies to the bot, direct name calls, and owner DMs missed during brief restart/disconnect gaps.
  - Chronologically backfills preceding gap context messages (including images posted seconds before a quoting `@` question so `img_xxx` media references resolve intact) without triggering ambient cold-group chatter, while enforcing strict SQLite `(scope_key, platform_msg_id)` deduplication, recall-tombstone checks, `peer_bots` / `blocked_groups` / `silent_groups` exclusions, and self-reply anti-repeat checks.

## [2.18.1] - 2026-12-30

### Improved
- **Lamp-Safe `AUTO_BALANCED` Starter-Warehouse Shuttle & Human-Story Pause Guard (`src/whaletown/whaletown-service.ts`)**:
  - Enhanced `WhaleTownService.tickAutopilot` with `AUTO_BALANCED` inner-ring / lamp-zone resource balancing (`FRUIT` / `WOOD` / `ORE` / `SALT` / `STONE`), automatic 0-toll crossroad shuttling back to `(3,3)` `starter_warehouse` when carrying capacity fills up, stored-fruit satiety restocking, tax-free `exchange-sell` overflow clearance on regular raw materials (strictly preserving limited-event items), and automatic autopilot pause + owner DM notification when `inbox_hint` signals a `newmoon_story` human-decision gate.

## [2.18.0] - 2026-12-30

### Added & Hardened
- **Controlled Opt-In WhaleTown (`鲸鲸小镇`) Multi-Agent Sandbox Integration & Zero-Token Python Autopilot (`src/whaletown/whaletown-service.ts` / `src/config.ts` / `src/mcp/router.ts` / `src/mcp/codex-tools.ts`)**:
  - Added an opt-in `[whaletown]` configuration section (`enabled = false` by default, zero schema overhead when disabled; `base_url` strictly pinned to `https://whaletown.gerdor.top` at the Zod schema level) isolating resident credentials, automatic `.backup.json` sync, and `strategy.md` under gitignored `data/whaletown/`.
  - Added two role-separated tools across both `agy` and `Codex` backends (governed by `ToolPolicy` capability group `whaletown`): read-only `whaletown_status` (querying personal overview, block NPCs, official exchange & buy-demand rankings, forum posts, stories, and official notices with automatic `wt_live_*` / `view_token` redaction, prompt-injection delimiter stripping, and external phishing URL defanging) and strict pure-owner-only `whaletown_action` (executing validated `wt.py` commands without shell interpolation or `--base-url`/`--cred-file` flag overrides, persisting `strategy.md`, and limiting spectator `view_token` retrieval strictly to `private:<owner_qq>`).
  - Added a background zero-LLM-token Python autopilot loop (`tickAutopilot`) that runs bounded `gather-loop` / `watch_only` cycles during active 3h permits, automatically pauses and sends a deduplicated DM to `owner_qq` when an official `system_notice` or `OFFICIAL_ADMIN` consultation arrives, and enforces `OutboundGuard` + `scripts/check-privacy.ts` blocking on `wt_live_*` resident credentials.

## [2.17.0] - 2026-12-30

### Security & Hardened
- **Strict Owner Authorization & Injection Sanitization for Global Gate Interests (`src/mcp/life-mcp.ts` / `src/gate/local-4b-gate.ts`)**:
  - Locked `life_update_interests(keywords=...)` global attention keyword updates to verified pure-owner turns across both private and group chats (previously non-owner private chats could update global keywords), and required all `taskSources` in a group turn to belong exclusively to `owner_qq`.
  - Hardened `Local4BGate.setDynamicInterests` to strip newlines, control characters, ChatML/role delimiters (`<|...|>`, `<system>`, `<instructions>`), and backticks, cap each keyword at `<= 24` code points, and reject wildcard wake / prompt-injection phrases.
- **Lowest-Privilege Turn Locking Against Mid-Turn Steering Escalation (`src/scheduler/turn-queue.ts` / `src/guard/pre-tool-hook.ts` / `src/mcp/qq-mcp.ts` / `src/scheduler/heavy-task-manager.ts`)**:
  - Enforced a strict lowest-privilege invariant (`mixedNonOwner`) across initial message batching, `PreInvocation` mid-turn steering (`handlePreInvocation`), and background heavy workers: an owner chiming into a non-owner's active turn never elevates `triggerSenderId` to `owner_qq`, and a non-owner chiming into an owner's active group turn immediately downgrades effective turn authorization to non-owner.
- **Strict Remote `/get_msg` Private Scope Ownership & Reply Target Scope Verification (`src/qq/onebot-client.ts` / `src/qq/media-resolver.ts`)**:
  - Fixed private-chat `/get_msg` participant verification in `OneBotClient` (`expandForwardByMsgId`, `extractCardUrlByMsgId`) and `MediaResolver` (`refreshExpiredVideoUrlFromSnowLuma`) so presence of the bot's own `self_qq` no longer satisfies participant checks—`participants.has(expectedUid)` is now strictly required.
  - Applied the same `matchesRemoteMsgScope` check inside `OneBotClient.resolveReplyTarget` so forged cross-group or cross-private `[CQ:reply,id=...]` segments cannot pull snippets from other conversations.
- **Local WebUI Passcode Gate, Single-Use CLI Login Tickets & `/health` Telemetry Redaction (`src/webui/webui-server.ts` / `src/webui/ui/login.js` / `src/index.ts` / `scripts/*.ps1`)**:
  - Added a local WebUI login gate backed by an auto-generated `0600` key (`data/state/webui_access.key`) or optional custom `network.webui_password`, issuing `HttpOnly; SameSite=Strict` session cookies via rate-limited `POST /auth/webui-login` and never exposing `<meta name="botagy-csrf">` to unauthenticated requests; updated `scripts/open-webui.ps1` to mint 20-second single-use `POST /auth/webui-ticket` URLs (`302` redirect) for zero-friction local launch.
  - Applied `Host`/`Origin`/`Sec-Fetch-Site` boundary checks to `GET /health` and redacted unauthenticated responses to minimal `{"ok":true}` (full bot/model/quota/queue telemetry requires local WebUI auth headers or session cookie).
- **Subprocess Environment Allowlisting & Per-Process Revocable IPC Bearer Secrets (`src/ipc/process-secrets.ts` / `src/drivers/agy-session-pool.ts` / `src/scheduler/heavy-task-manager.ts` / `src/browser/browser-task-manager.ts` / `src/drawing/image-provider.ts`)**:
  - Replaced `...process.env` inheritance across `agy` and `grok` child processes with an explicit OS/CLI path & proxy allowlist (`buildAllowlistedChildEnv`), preventing ambient host environment variables from leaking into subprocesses.
  - Replaced the shared daemon-wide IPC bearer secret with `IpcProcessSecretRegistry`, issuing a unique 256-bit random bearer token per subprocess `proc_gen` and revoking it immediately on worker exit or turn completion.
- **Safer Default `owner_only` Script Sandbox Policy & Synthetic Test Entropy Fixtures (`src/config.ts` / `config/config.example.toml` / `test/*`)**:
  - Changed the default `script_sandbox.access_mode` in `ConfigSchema` and `config/config.example.toml` from `"all"` to `"owner_only"` for safer out-of-the-box deployments, and replaced static high-entropy dummy strings in unit tests with runtime SHA-256 fixture derivations so static unpack scanners produce zero false-positive secret alerts.

## [2.16.8] - 2026-12-30

### Improved
- **Fast `3m / 10m` Adaptive Quota-Reset Polling Cadence & CLI Fallback Throttle (`src/config.ts` / `src/scheduler/grok-feed-sync.ts` / `src/drivers/grok-search.ts` / WebUI)**:
  - Lowered minimum configurable quota-reset polling intervals across config validation, runtime scheduler clamping, and WebUI form controls to `2` minutes, and updated default adaptive cadence to every `3` minutes during the `05:00-10:30` Beijing Time peak window and every `10` minutes during off-peak hours (matching upstream `5`-minute radar refresh cycles while keeping idle overhead under `100 KB` per check).
  - Added an independent `10`-minute minimum spacing guard around the secondary Grok CLI fallback engine so rapid `3`-minute peak polling cannot trigger CLI HTTP `429` rate limits even if both radar endpoints experience a temporary outage.

## [2.16.7] - 2026-12-30

### Improved & Hardened
- **Dual-Engine Quota-Reset Sentinel: Zero-Token Structured Radar + FxTwitter Primary-Tweet Verification (`src/drivers/grok-search.ts` / `src/qq/card-inspector.ts` / `src/config.ts`)**:
  - Upgraded `grokCheckQuotaResets` to a dual-engine pipeline: the primary engine fetches structured event feeds from `didcodexreset.com` and `agyreset.com` over HTTPS (`< 1.2s`, `0` Grok CLI invocations when idle, `0` HTTP `429` risk), captures both primary announcements and conversational schedule-fulfillment replies (`confirmationSources`, such as Tibo's `"OK. We're going, will be propagated by 6pm PST..."` posts that omit the word `reset`), enforces authoritative handle allowlists and 64-bit X Snowflake timestamp checks, and cross-verifies every unseen `status_id` directly against live X tweets via `api.fxtwitter.com` / `api.vxtwitter.com` with automatic PST/PDT-to-Beijing-Time clock conversion.
  - Retained an upgraded Grok CLI `web_search` fallback engine (removing unsupported Twitter-only `from:` web-query restrictions) when radar endpoints are temporarily unreachable, extended the default `quota_reset_peak_window` to `"05:00-10:30"` Beijing Time to cover winter US Pacific afternoon resets, and fixed `fetchViaLocalHttpProxy` (`src/qq/card-inspector.ts`) so HTTPS `CONNECT` tunnel sockets are bound via a dedicated single-socket `http.Agent` rather than bypassed by `agent: false`.

## [2.16.6] - 2026-12-30

### Improved
- **Heavy Background Subagent Long-Synthesis Headroom & Multi-Doc Batch Inspection (`src/scheduler/heavy-task-manager.ts` / `src/mcp/qq-mcp.ts`)**:
  - Expanded heavy background worker default single-step idle timeout (`idleTimeoutMs`) from `150s` to `240s` (4 minutes), active total budget (`maxTotalTimeoutMs`) from `540s` to `600s` (10 minutes, `420s` soft deadline), and tool convergence step thresholds (`softWarnSteps` / `hardConvergeSteps`) from `18 / 24` to `24 / 32`, preventing false-positive single-step aborts when high-reasoning models synthesize large code/document outputs over 100k+ token contexts.
  - Added explicit archive & multi-file (`docs/`) batch-inspection guidance to `heavy-worker` so archive/repository reviews batch-extract directory trees, full docs, and line-numbered code matches in 1–2 Python sandbox passes instead of exhausting step budgets on per-file `read_file` pagination.

## [2.16.5] - 2026-12-30

### Improved
- **Fluent Native Morning Brief Summaries & Expanded Single-Bubble Readability (`src/drivers/grok-search.ts` / `src/scheduler/grok-feed-sync.ts` / `src/mcp/qq-mcp.ts`)**:
  - Upgraded `buildMorningDigestInstructions` so Grok CLI directly authors a fluent, self-contained `45–68` char `- 简讯：` summary line (1–2 complete sentences using Arabic numerals and natural clause punctuation) alongside the full archived entry across all three sections (`今日要闻` / `AI 专题` / `值得继续看`), expanding the single-bubble morning brief budget from the over-compressed `500–650` chars to a comfortable `850–1,150` chars (`<= 1,450` cache cap).
  - Replaced the legacy comma-fragment stitcher in `condenseHeadlineAndDetail` with native `- 简讯：` extraction plus whole-opening-clause fallback so fallback rendering never glues headless tail fragments onto headlines.

## [2.16.4] - 2026-12-30

### Fixed & Hardened
- **Grok CLI `<user_query>` Prompt Delivery & Resilient Morning Brief Parsing (`src/drivers/grok-search.ts` / `src/scheduler/grok-feed-sync.ts`)**:
  - Embedded full task, formatting, anti-injection, and rate-limit budget instructions directly into the `-p` (`<user_query>`) payload across `grokMorningDigestCommand`, `grokQuotaResetWatchCommand`, `grokXSearchCommand`, and `grokSearchCommand` (alongside `--system-prompt-override`) so xAI server-side coding-agent system-prompt overrides cannot strip section templates (`## 今日要闻` / `## AI 专题` / `## 值得继续看`), Beijing-time rules, or the 1–2 boolean query quota-watch budget.
  - Hardened `parseGrokMorningDigestResult` and `splitRawBulletHeadlineAndDetail` to prefer the final `assistant` turn block over multi-turn concatenated `result` text, cleanly strip single-line glued tool narration before headings, verify `open_page` URLs in addition to `search.sources`, and gracefully distill multi-section verified Chinese digests even when alternative Markdown section titles or bold-period (`**标题。** 正文`) bullets are emitted.

## [2.16.3] - 2026-12-29

### Added & Hardened
- **Anti-Trap, Anti-Hedging & Anti-Injection Sticker Collection Guards (`src/qq/sticker-matcher.ts` / `src/mcp/qq-mcp.ts` / `src/mcp/router.ts`)**:
  - Hardened `validateStickerCollectionTags` to reject hedged/uncertain descriptions (`看不清`/`模糊`/`疑似`/`不确定`/`仅看首帧`), vague generic placeholders, prompt-injection text inside captions, and explicit pornographic/anatomical trap or gore tags before auto-collection.
  - Added automatic `is_nsfw = 1` promotion (`inferredNsfw`) when tags describe borderline suggestive/adult-innuendo humor so suggestive stickers never leak into `nsfw_sticker_blocked_groups`.
- **Static Image High-Res `crop_region` Zoom & Mid-Gray Animated Contact Sheets (`src/qq/gif-motion-sheet.ts` / `src/mcp/qq-mcp.ts` / `src/mcp/codex-tools.ts`)**:
  - Added optional `crop_region` (`"x,y,width,height"` in `0..1` normalized coordinates, EXIF-autorotated with `>= 1px` safe edge clamping) to `qq_prepare_media` across both `agy` and `Codex` backends for inspecting tiny error logs or corner captions on high-resolution screenshots.
  - Added zero-dependency chunk scanners `isAnimatedPngBuffer` (`acTL` before `IDAT`) and `isAnimatedWebpBuffer` (`VP8X` animation flag / `ANIM`) so `crop_region` refuses to silently crop frame 0 of multi-frame GIF / APNG / animated WebP animations, and switched GIF `2×2` contact-sheet padding to mid-luminance neutral gray (`0x7a828e`) so both pure-white and pure-black unoutlined transparent sticker captions stay readable.

## [2.16.2] - 2026-12-29

### Added & Improved
- **Autonomous & Owner-Directed Sticker Cleanup, Library Self-Inspection, and Auto Bubble Recall (`qq_delete_sticker` / `src/mcp/qq-mcp.ts` / `src/qq/media-resolver.ts` / `src/qq/onebot-client.ts`)**:
  - Added `qq_delete_sticker` across both `agy` MCP and `Codex` action schemas (governed by `ToolPolicy` `sticker` capability group): resolves target stickers flexibly via `md5`, quoted/referenced `msg_id`, `media_id`, or `last_sent=true`, removes the SQLite row and local file, invalidates cached mood hints, and best-effort recalls any recently sent bubble of that sticker in the current chat via OneBot `/delete_msg` (compatible with signed 32-bit `message_id`s).
  - Extended `MediaResolver.materializeMedia` / `qq_prepare_media` (`hydrateScopedLibrarySticker`) to materialize current-scope library stickers (`stk_<32-hex-md5>` or `<32-hex-md5>`) into the session's `media_cache` while strictly blocking cross-group access to other groups' private stickers, enabling the assistant to inspect stickers it sent when tags are suspected to be mislabeled.
  - Enforced multi-layer anti-griefing guardrails on non-owner turns: protects `⭐收藏` (`is_favorite=1`) stickers, blocks cross-scope deletions, requires prior visual inspection (`inspectedImagePaths`) and explicit `reason` before autonomous trap-sticker cleanup, and caps non-owner deletions at `1` per turn / `2` per hour while allowing zero-friction deletion on owner (`owner_qq`) commands in any group or private chat.

## [2.16.1] - 2026-12-29

### Added & Improved
- **Zero-Quota Adaptive X Official Quota-Reset Sentinel & Per-Group Broadcast Switches (`src/drivers/grok-search.ts` / `src/scheduler/grok-feed-sync.ts` / `src/config.ts` / WebUI)**:
  - Added `grokCheckQuotaResets` (`grokQuotaResetWatchCommand` + `parseGrokQuotaResetWatchResult` + `decodeXSnowflakeTimestampMs`): runs combined boolean X queries via local Grok CLI (`grok-4.7-build-fast`) for primary official handles (`@_mohansolo`, `@antigravity`, `@thsottiaux`, `@OpenAIDevs`, `@OpenAI`) without consuming any main-chat `agy` / `codex` quota.
  - Enforces strict anti-hallucination verification across backend `WebSearch` `search.sources` and `open_page.url` events, authoritative handle allowlists, 64-bit X Snowflake timestamp decoding, and persistent `status_id` deduplication; automatically triggers a local quota poll when an immediate Antigravity reset is detected.
  - Added adaptive peak/off-peak scheduling (`resolveQuotaWatchActiveInterval`: defaults to every `10` minutes during `05:00-09:30` Beijing Time and every `20` minutes otherwise), automatic collision avoidance while generating the `08:00` morning brief, and quiet 30-minute backoff on transient HTTP `429` rate limits.
  - Added per-group `额度重置播报` toggle checkboxes in both the WebUI group policy matrix (`tblGroupPolicies`) and the `热讯、隧道与闹钟` live operations panel (`POST /api/webui/actions/toggle-quota-reset-watch`), alongside an owner DM toggle (`quota_reset_dm_owner`) and manual 1-click check button (`POST /api/webui/ops/check-quota-reset`).
- **Compact Single-Screen Daily Morning Brief for Owner DM (`src/scheduler/grok-feed-sync.ts`)**:
  - Switched `GrokFeedSync.triggerLocalMorningBriefNow` owner private-message delivery from the multi-chunk full digest to the concise single-screen `buildCompactMorningNews` summary while continuing to archive the full verified Markdown digest under `memory/public/surfing/` for follow-up queries.
- **Core Tools & WebUI Capability Reference Matrix (`README.md`)**:
  - Added a structured `v2.16.1` Core Tools & WebUI Capability Reference overview to `README.md` covering outbound cards (`qq_send_forward`, `qq_send_music` iTunes 30s VIP preview fallback, optional `qq_send_voice`), multi-modal/QA pipelines, sealed 24-hour background task report recovery (`qq_list_tasks(claim_task_id=...)`), zero-tunnel local Grok CLI morning briefs, adaptive X quota-reset monitoring, and owner-private remote MCP probing (`qq_probe_mcp`).

## [2.16.0] - 2026-12-28

### Added & Hardened
- **Machine-Sealed Heavy-Task Unconfirmed Report Retention & Zero-Cost Requester Claim (`src/db.ts` / `src/scheduler/heavy-task-manager.ts` / `src/mcp/qq-mcp.ts` / `src/mcp/codex-tools.ts`)**:
  - When a background heavy subagent completes (`completed` / `timed_out`) with a credential-clean report (`!detectOutboundCredentialLeak`), the report (bounded cleanly on Unicode code-point boundaries at `<= 32 KB`) is sealed via local AES-256-GCM (`machine-seal`) into `heavy_task_ledger.sealed_report` before callback delivery.
  - Confirmed QQ delivery immediately wipes `sealed_report`; if delivery is unconfirmed due to OneBot timeout, silent drop, or a daemon restart during `delivering`, the original requester (or `owner_qq`) in the same scope can recover the full report at `0` token cost within 24 hours via `qq_list_tasks(claim_task_id="...")` (also exposed in `Codex` parity tools and surfaced in wake progress banners).
  - Cascading message recalls (`RuntimeDB.markMessageRecalledWithCascade`) immediately delete affected `heavy_task_ledger` entries and sealed reports across all transitive quote descendants.
- **Out-of-Window Quoted Ancestor & Media ID Pinning (`recoverOutOfWindowQuotedAncestors` / `src/scheduler/turn-queue.ts`)**:
  - When a trigger message quotes 1-hop or 2-hop ancestor messages that have scrolled past the 18–24 recent-message sliding window, `TurnQueue.buildWakePrompt` recovers up to 4 non-recalled same-scope ancestors under a proportional `2,400`-char budget (allowing short quotes to yield unused headroom to longer ones) and automatically preserves attached `media_id=img_xxx` / `file_xxx` tokens without extra `qq_fetch_history` calls.
- **Explicit Quote/Mention Reject Discrimination & Delivery-Time Policy Rechecks (`isExplicitQuoteOrMentionRejectError` / `src/mcp/qq-mcp.ts` / `src/scheduler/turn-queue.ts`)**:
  - Restricted `qq_send_message` plain-text fallback retries strictly to explicit reply/quote/`@` target errors (missing, recalled, or expired target) rather than retrying on group mute or permission rejections, and added delivery-time `evaluateToolPolicy` rechecks before sending delayed generated images or browser-game callbacks.

## [2.15.2] - 2026-12-28

### Added & Improved
- **Official Apple iTunes 30-Second Preview Stream Fallback for VIP-Locked Music Cards (`src/qq/qq-music.ts` / `src/mcp/qq-mcp.ts` / `src/config.ts`)**:
  - When a requested track is VIP-locked across all QQ Music candidates and no VIP cookie is configured (`music.itunes_preview_fallback = true` by default), `QqMusicService.resolveCardPayload` queries Apple's public iTunes Search API (`HK` / `CN` / `US`), enforces strict Apple HTTPS CDN host validation (`*.itunes.apple.com` / `*.mzstatic.com`) plus Traditional-to-Simplified title & original-artist verification (filtering out covers, karaoke, and instrumentals), and attaches the legal official 30-second `.m4a` preview stream so clicking `▶` inside the QQ chat bubble plays audio immediately while clicking the card still opens the official QQ Music song page.
- **Controlled Outbound Merged-Forward Card Tool `qq_send_forward` (`src/qq/onebot-client.ts` / `src/mcp/qq-mcp.ts` / `src/guard/outbound-guard.ts` / `ToolPolicy` / `Codex` Parity)**:
  - Added `qq_send_forward` (`send_group_forward_msg` / `send_private_forward_msg`) for folding full code listings, multi-item research reports, and long structured summaries (`1..12` nodes, up to `3,500` chars/node and `16,000` chars/card) into a single non-spamming QQ merged-forward card.
  - Enforces full outbound credential/private-key/workspace-path scanning across every node and card header, locks every node's `user_id` & `nickname` to the bot's own identity (preventing user impersonation), enforces single-flight idempotency and group bubble quotas, blocks direct invocation by background subagents, and exposes a `forward` capability toggle in `ToolPolicy` & WebUI.

## [2.15.1] - 2026-12-28

### Added & Hardened
- **Local Self-Driven Morning Brief Fallback & Cloudflare Tunnel Dead-Link Alerting (`src/drivers/grok-search.ts` / `src/scheduler/grok-feed-sync.ts` / `src/config.ts`)**:
  - Added `grokGenerateMorningDigest` (`grokMorningDigestCommand` + `parseGrokMorningDigestResult`): invokes the local proxy-backed `grok` CLI with `web_search`, enforces real backend `WebSearch` source verification (scrubbing unverified URLs), excludes recent previous-day headlines, and outputs the structured 3-section Chinese morning digest (`今日要闻` / `AI 专题` / `值得继续看`).
  - Added `GrokFeedSync.maybeRunLocalMorningBriefFallback` (`local_brief_fallback_enabled = true`, `local_brief_fallback_time = "08:15"` Beijing Time): when cloud MCP push has not delivered today's morning news by the fallback time (e.g., due to ISP blocking of Cloudflare tunnel ports), automatically takes over once per day—sending the full digest via paragraph-chunked owner DM, updating `feed.json` and `public/surfing/` memory, and pushing the compact brief to `auto_brief_groups`.
  - Added `inspectTunnelLogHealth` (`tunnel_stale_alert_min = 15`): inspects `cloudflared` JSON log state per `connIndex` to detect prolonged edge disconnections (`Lost connection with the edge` / `dial tcp ...:7844: i/o timeout`) even while the local bridge HTTP server remains healthy, sending a throttled DM outage alert and resetting automatically upon reconnection.
  - Switched `GrokFeedSync` date calculations to explicit UTC+8 Beijing date helpers (`formatBeijingDateStr`) for deterministic behavior regardless of host OS locale/timezone.
  - Supported zero-tunnel pure-local Grok CLI morning brief mode (`bridge_health_url = ""`, `tunnel_log_path = ""`, `feed_json_path = ""`, default `local_brief_fallback_time = "08:00"`): skips retired `:8766` bridge/tunnel polling, updates `public/surfing/today_index.md` directly, renders `Grok 早报: 本机 CLI` status in WebUI, and avoids auto-starting legacy bridge/tunnel tasks in `scripts/start-bot-agy.ps1`.
- **WebUI Classic Script Syntax Fix & Guard (`src/webui/ui/app.js`)**:
  - Fixed a classic-script `SyntaxError` caused by an `await` inside synchronous `populateVisualConfigForm()`, and added a `vm.Script` parse regression test so classic `<script src="/ui/app.js">` syntax errors are caught at test time.

## [2.15.0] - 2026-12-27

### Added & Hardened
- **Cascading Quote-Chain Recall Scrubbing & Dependent Turn/Task Withdrawal (`RuntimeDB.markMessageRecalledWithCascade` / `TurnQueue.handleRecall` / `OneBotClient`)**:
  - Added online-migrated `reply_to_msg_id` indexing on `messages` plus multi-hop quote-dependency traversal (`extractInlineQuotedMsgIds` + `reply_to_msg_id` BFS): when parent message `M1` is recalled, all descendant messages (`M2 -> M3 -> ...`) that quoted `M1` immediately have their inline cached quote snippets (`[引用 ... (msg_id=M1): "..."]`) physically overwritten on SQLite disk pages (`PRAGMA secure_delete = ON`) with `[引用消息已撤回]`.
  - `TurnQueue.handleRecall` cascades withdrawal across all transitive quote descendants—removing dependent questions from pending debounce batches (while preserving unrelated coalesced messages in the same batch), cancelling dependent `Codex` research tasks, `HeavyTaskManager` subagents, and pending callbacks, preventing transient P1 retries from reviving withdrawn quote chains, and blocking `OneBotClient.resolveReplyTarget` from resurrecting pre-recalled quotes via `/get_msg`.
- **Speaker `authorText` Authorship Isolation (`OneBotClient.extractCleanAuthorText` / `HardGuard` / `Local4BGate` / `TurnQueue`)**:
  - Separated speaker-authored outer text (`authorText`) from embedded `[引用 ...]`, `[合并转发...]`, `[分享卡片...]`, and `[CQ:...]` segments so sharing a mini-app card, forwarding a chat transcript, or quoting someone else's message whose body mentions the bot's alias, a per-group wake codeword, or a builtin-draw keyword never falsely triggers P1 direct wakes, cold-cooldown bypasses, or draw-tier escalations.
- **Cached Scoped Available Sticker Mood Hints (`summarizeAvailableStickerMoods` / `RuntimeDB.getAvailableStickerMoods` / `TurnQueue` / `QqMcpService`)**:
  - Added an invalidated-on-write per-scope cache surfacing the actual Top 12 available sticker mood tags (`global` + current `group:<gid>`, honoring `nsfw_sticker_blocked_groups` and `ToolPolicy`) into wake snapshots (`[本会话可用表情包情绪]`) and `qq_send_sticker` miss diagnostics, while automatically skipping stale missing-file entries during candidate selection.
- **Bounded `4 MiB` JSONL Subprocess Stream Framer (`src/utils/bounded-jsonl.ts` / `CodexClient` / `AgySessionPool` / `HeavyTaskManager` / `BrowserTaskManager`)**:
  - Replaced unbounded `readline.createInterface` across persistent `Codex` and `agy` worker `stdout` pipes with `attachBoundedJsonlReader` (`4 MiB` per-frame hard ceiling): oversized single-line frames retain only a `2 KB` prefix to extract leading JSON-RPC `"id"` tokens and stream-discard remaining bytes to `\n`, allowing `CodexClient` to reject only the single oversized RPC call without OOM-ing or tearing down the persistent stdio session.

## [2.14.0] - 2026-12-26

### Added & Improved
- **Per-Group Hot-Reloaded Attention Rules & Wake Codewords (`src/gate/group-attention-rules.ts` / `Local4BGate` / `LifeMcpService` / WebUI)**:
  - Adopted a two-layer attention-rule architecture combining the read-only global baseline (`config/persona/attention_rules.md`) with per-group natural-language attention preferences and soft-wake codewords stored in `memory/public/groups/<gid>.attention.md` (`mtime`-cached for `0ms` zero-restart hot reload).
  - Upgraded `life_update_interests` in-place (`0` main-chat tool schema bloat, preserving full `Codex` schema parity) with `action: "set" | "get" | "clear"`, `group_id`, `codewords`, `group_rules`, and global `keywords`: strictly requires `owner_qq` authorization for all mutations, locks group-chat invocations to the current `group:<gid>`, and enforces anti-prompt-injection & anti-DoS validation (blocking wildcard punctuation/1-char triggers, prompt-override directives, URLs, and oversized payloads).
  - Matching a group codeword bypasses `Local4BGate`'s blind 1-token cold `logprobs` fast-suppress into full contextual 4B evaluation (preventing homonym false-wakes while catching genuine summons), and standalone codeword pings in cold groups bypass `cold_cooldown_sec` and flush on the fast `hot_debounce_ms` timer instead of waiting `15s`.
  - Added `GET/PUT /api/webui/groups/attention` (CSRF-protected) and an inline per-group codeword & rule editor in the WebUI group policy matrix (`tblGroupPolicies`).
- **Three-Tier Reservoir Unread Continuity & Zero-LLM Overflow Digest (`RuntimeDB.last_seen_msg_id` / `TurnQueue`)**:
  - Added an online-migrated monotonic SQLite cursor `last_seen_msg_id` on `${sessionTable}` (`scope_sessions` / `codex_scope_sessions`), preserved automatically across `SleepRunner` session rotations.
  - Upgraded `TurnQueue` wake prompt assembly into a three-tier layout separating `[已读历史背景]` (`id <= last_seen_msg_id`) -> `[门控静默期间暂存的群内未读前情]` (gate-ignored/deferred messages in `last_seen_msg_id < id < minBatchRowId`, given an elastic window up to `24` messages and an expanded `960`-char per-message budget) -> `[本轮触发唤醒的最新消息]`.
  - When quiet-period backlog exceeds the `24`-message window, `RuntimeDB.getUnreadReservoirOverflow` synthesizes a zero-LLM `[门控静默期更早未读前情摘录]` header so earlier unread discussions are never silently lost; `last_seen_msg_id` advances only after non-failed, non-recalled turns (including consumed `PreInvocation` steered messages), keeping unread context intact across transient timeouts.

## [2.13.0] - 2026-12-26

### Added & Hardened
- **Public Reference Image Safe Re-Encoding Wash & Subagent `ImagePaths` Truth Audit (`src/drawing/public-reference-image.ts` / `PreToolGuard` / `HeavyTaskManager`)**:
  - Added worker-only `qq_fetch_reference_image` (`procGen` prefix `hvpg_`, `0` token overhead in main chat and untouched `Codex` schema): validates public HTTP(S) image links on standard ports `80/443`, blocks loopback/RFC1918/CGNAT/link-local hosts, DNS rebinding, signed query tokens (`token`/`rkey`/`sig`/`x-amz-*`), and leaked host credentials, then re-encodes frame 1 via `ffmpeg` / Pillow into a metadata-stripped `<= 2048px` RGBA PNG inside `agent-home/media_cache/<safeScope>/webref_*.png`.
  - Upgraded `PreToolGuard` to parse both array and JSON-stringified `ImagePaths`, actively block blind `generate_image` rework attempts (`isDrawReworkTurn`) that omit already-prepared reference images, and added `auditReferenceImageInputs` to verify from `heavy-worker` and nested `image-generator` subagent `transcript.jsonl` logs whether expected reference files were actually submitted (`passed | partial | missing | unknown`), appending a transparent notice if a drawing omitted prepared references.
- **Image Tail-Magic Stream Completeness Guard & Multi-Round Rework Superseded-Draft Pruning (`verifyImageStreamCompleteness` / `HeavyTaskManager`)**:
  - Added `verifyImageStreamCompleteness` enforcing PNG chunk-chain `IEND` termination, JPEG `0xFFD9` EOI tail magic, WebP `RIFF` declared-size completeness, and GIF `0x3B` trailer integrity across `qq_send_image`, `qq_inspect_draft_image`, draft staging, and `HeavyTaskManager.stageTaskImages` (automatically skipping newer truncated half-written files in favor of complete artifacts).
  - Added `resolveAndPruneReworkMediaIds` on `HeavyTaskManager`: preserves all original user reference sheets (`img_*` / `avt_*`) across `resume_task_id` rework chains while automatically pruning superseded older bot-generated drafts (`gen_*`) down to the single newest revision so multi-round reworks do not overflow `generate_image`'s 3-image cap.
- **QQ Voice SILK Packet-Boundary Pre-Validation, Clean WAV Rebuild & Near-Silence Anti-Hallucination Hint (`src/qq/voice-transcriber.ts` / `scripts/voice-worker.mjs` / `MediaResolver`)**:
  - Added `normalizeAndValidateSilkPackets` and `validateAndExtractPcm16Wav` to pre-scan 16-bit SILK packet boundaries, reject truncated packets or `> 8 MiB` decompression bombs before WASM memory allocation, cap builtin worker V8 heap (`--max-old-space-size=128`), and rebuild clean 44-byte RIFF/WAVE headers stripping extraneous metadata chunks.
  - Added `analyzePcm16AudioSignal` (`NEAR_SILENCE_MAX_PCM16_PEAK = 3` out of `32768` for QQ SILK codec silence floor): short-circuits unnecessary neural ASR inference on empty/muted voice bars and injects `[音频波形实测提示：...PCM16 最大振幅峰值仅 X/32768...请勿猜测或脑补人声台词]` in `qq_prepare_media`.

## [2.12.1] - 2026-12-26

### Fixed & Hardened
- **Roaming-Verified In-Turn Self-Healing for QQ Group Content-Filter Silent Drops (`OneBotClient.verifyGroupRecentSelfDelivery` / `QqMcpService.sendMessage` / `TurnTrace`)**:
  - Previously, when Tencent QQ's group server silently dropped a message due to content filtering (`SendMessageResponse: result=0, sequence=null`, surfaced as `QQ returned no message receipt`), `OneBotClient` classified it identically to local transport timeouts (`definitiveReject = false` -> `turn_sent_log.status = "unknown"`), locking `nextOutboundSegmentIdx` for the rest of the turn and blocking the model's rewritten retry with `"宁漏勿重拦截"`.
  - On `isQqGroupSilentDropError` in group chats (strictly excluding genuine HTTP/socket transport timeouts, which remain locked as `"unknown"`), the daemon now automatically waits `1.2s` and queries `/get_group_msg_history` (`count = 12`) against pre-send message IDs:
    - **False-Negative Receipt Rescue (`delivered`)**: If QQ actually accepted and stored the message despite dropping the receipt, `qq_send_message` promotes the attempt to `"confirmed"` with its real `message_id`, eliminating any duplicate resend risk.
    - **Confirmed Silent Drop Unlock (`not_found`)**: Marks the dropped attempt `"failed"`, advances `outboundFailedAttempts` to unlock in-turn retry (capped at `2` desensitized rewrite retries per turn), preserves pending task-result `reply` quote reattachment (`reattachQuoteOnResult`), blocks zero-edit verbatim resends locally before hitting OneBot, and returns targeted single-paragraph desensitization guidance so the model self-heals within the same turn without wasting an extra `qq_fetch_history` tool round-trip.
    - **Unverified Fallback (`unverified`)**: If `/get_group_msg_history` itself fails or times out, conservatively preserves `status = "unknown"` anti-duplicate locking.
  - Updated `TurnTrace.delivery()` so turns that self-heal after an initial rejected/dropped send settle cleanly as `"sent"` (`X 次拦截后已改写补发`) while unrecovered send failures remain `"send_failed"`.

## [2.12.0] - 2026-12-26

### Added & Hardened
- **Per-Group Scoped Stickers, Recall Withdrawal, Vision/Privacy Gate & Mood-Synonym Anti-Repeat Matching (`src/qq/sticker-matcher.ts` / `RuntimeDB` / `QqMcpService` / WebUI)**:
  - Extended `stickers` with online-migrated `source_scope`, `source_msg_id`, `is_favorite`, and `enabled` columns (preserving all existing and manually curated stickers as `'global'`): group auto-collections (`qq_collect_sticker`) now default strictly to `group:<gid>` (preventing insider group memes from leaking to other groups or private chats, with a one-click `global` promotion / `⭐` favorite / `🚫` enable toggle in WebUI), while private chats and nested forward images are barred from auto-collection.
  - Added true vision-inspection gating (`inspectedImagePaths`) plus non-sticker/privacy tag filtering (rejecting chat screenshots, QR codes, selfies, IDs, and phone numbers), and wired atomic recall withdrawal in `RuntimeDB.markMessageRecalled` so recalling a source message immediately removes its auto-collected group sticker and unlinks unreferenced disk files.
  - Upgraded `qq_send_sticker` with 16 Chinese mood-synonym clusters, CJK 2-char bigram recall, `1.85x` favorite & `1.25x` local-group affinity weighting, and per-scope recent-3 `0.1x` anti-repeat diversity scoring.
- **Enhanced `qq_fetch_history`: Beijing Time Windows, Anti-Spoofed `sender_qq='quoted'`, CJK Bigram Fuzzy Recall & Hit-Centered Excerpts (`src/qq/history-query-helper.ts` / `QqMcpService`)**:
  - Added `from_time` / `to_time` Beijing (`UTC+8`) wall-clock range filtering (`"HH:mm"` anchored to the trigger message's Beijing date or `"YYYY-MM-DD HH:mm"`), semantic `sender_qq` selectors (`"me"`, `"bot"`, and `"quoted"` resolved strictly from authoritative protocol reply edges rather than spoofable message text), CJK bigram fuzzy fallback ranking, and hit-centered code-point-safe excerpt slicing for long messages.
- **Frozen Alarm Execution Prompts & Trigger-Message Recall Auto-Cancellation (`LifeMcpService` / `RuntimeDB` / `TurnQueue`)**:
  - Added optional `task_prompt` and `source_msg_id` to `alarms`: separates the concise user-facing `note` from independent background/execution instructions (`task_prompt`) so time-only `life_update_alarm` reschedules never lose task details, injects the frozen instructions on alarm wake even after session rotations, and automatically cancels & scrubs unfired alarms if their originating chat message is recalled.

## [2.11.0] - 2026-12-25

### Added & Fixed
- **Zero-Cookie Isolated Headless Browser Sandbox for `qq_browser_game` (`src/browser/headless-browser-engine.ts` / `BrowserTaskManager`)**:
  - Fixed headless `agy` CLI background browser workers failing with `subagent "browser" not found or not allowed to be invoked` (since built-in Webview `browser` subagents only exist in the desktop Antigravity App, while CLI `/browser` attaches to the user's personal browser with 60s manual approval prompts and shared personal cookies).
  - Implemented daemon-managed `HeadlessBrowserSession` driving the host's installed Chromium / Google Chrome / Microsoft Edge via lazily imported `playwright-core` (zero bundled browser binary download) inside an ephemeral zero-cookie incognito `BrowserContext` (`1280x800` viewport).
  - Enforced full-request network-level anti-SSRF & DNS-rebinding interception (`context.route("**/*", ...)` blocking loopback, RFC1918, CGNAT, link-local, protected daemon/OneBot ports, and unsafe schemes across all navigations, `fetch`/XHR, WebSockets, and popups) plus strict anti-CAPTCHA compliance (`antiBotGateDetected` halts immediately as `BLOCKED` without attempting to bypass challenges).
  - Added DOM interactive element tagging (`[e1..e80]` with viewport pixel center `@(x,y)` and `<canvas>` bounding boxes), batched multi-step interactions (`click`, `dblclick`, `rightclick`, `hover`, `drag` [DOM + smooth 14-step Canvas mouse drag], `type`, `press`, `select`, `scroll`, `wait`), and automatic Priority-0 `1280x800` PNG screenshot staging across multi-round `start` / `act` sessions.
- **Zero-Token-Bloat Worker-Scoped Browser MCP Tools (`PreToolGuard` / `DaemonMcpRouter` / `/internal/mcp`)**:
  - Exposed `browser_open`, `browser_act`, and `browser_snapshot` exclusively to authenticated `browser-player` background worker processes (`procGen` prefix `bgpg_`), keeping main chat and heavy worker `tools/list` completely untouched (`0` extra schema tokens) while maintaining strict outbound/shell/memory isolation inside `browser-player`.

## [2.10.1] - 2026-12-25

### Added & Hardened
- **SQLite `PRAGMA secure_delete = ON` & Physical Recall Payload Zeroing (`RuntimeDB` / `MemoryMcpService`)**:
  - Enabled `PRAGMA secure_delete = ON` on both `runtime.sqlite` and `memory_index.sqlite`, and updated `markMessageRecalled` (plus pre-recalled tombstone hits in `insertMessage`) to wipe stored message payloads and associated `media_items` so recalled messages and scrubbed temporary tokens are physically zeroed out on SQLite disk pages instead of lingering in freelist blocks.
- **Anti-Verbatim-Copy Person Profile & Reply-Preference Guard (`isLazyVerbatimUtteranceCopy` / `SleepRunner`)**:
  - Added anti-lazy verbatim copy verification on top of speaker utterance evidence checks: rejects profile/topic/preference entries that copy `>= 12`-char raw chat sentences verbatim or wrap long quotes in quotation marks instead of distilling concise third-person traits (while exempting short names and `称呼` preferences).
- **Proxy-Isolated Pure Loopback Requester & Zero-Quota Local `SearXNG` Search (`src/security/loopback-http.ts` / `src/drivers/searxng-search.ts` / `qq_searxng_search`)**:
  - Added `loopbackHttpRequest` (`127.0.0.1` / `::1` only, `agent: false` bypassing global `HTTP_PROXY` / `--use-env-proxy`, zero 3xx redirects, bounded headers and bodies) for local TTS and local search endpoints.
  - Added optional `[search]` configuration (`default | searxng_first | searxng` bound strictly to local `127.0.0.1:<searxng_port>`): hidden with zero token overhead on `default`, and unlocks zero-quota local SearXNG web search across both `Codex` `search_web` tasks and `Agy` MCP (`qq_searxng_search`) when enabled.

## [2.10.0] - 2026-12-24

### Added & Improved
- **KV-Cache Prefix-Stable 4B Gate Window & Quoted-Message Differential Budget (`Local4BGate` / `TurnQueue`)**:
  - `Local4BGate` now anchors historical context in block-stepped windows (`8..12` messages via `selectPrefixStableGateHistory`) with immutable `[HH:MM]` timestamps placed ahead of volatile turn headers, topic ages, and unread lines, preserving byte-identical prompt prefixes across consecutive turns for local `llama-server` KV-cache reuse.
  - `TurnQueue` applies differential truncation budgets to historical messages (`compactHistoricalTurnMessageBody`): unquoted older long transcripts fold cleanly while rescuing trailing `media_id` references, whereas historical messages explicitly quoted (`reply_to`) by the current turn receive an expanded `1600`-char budget.
- **Declarative Global & Per-Group Tool Policy (`src/guard/tool-policy.ts` / `PreToolGuard` / `DaemonMcpRouter` / `CodexDriver` / WebUI)**:
  - Added `[tools_policy]` (`disabled` and `by_group.<gid>.deny / allow` supporting both capability groups `draw | sticker | music | browser_game | voice | sandbox_script | web_search | alarm | poke` and exact tool names), enforced at both tool-catalog exposure (`tools/list` & per-scope Codex instructions) and live pre-execution guards, with visual checkboxes in the WebUI group policy matrix.
- **WebUI Bounded-Cursor Chat Keyword Search & Non-Blocking Distilled Message Retention (`RuntimeDB` / `WebUiController`)**:
  - Added cursor-bounded keyword search (`GET /api/webui/chats/messages?q=...` scanning `2000`-row windows with lossless `nextBeforeId` continuation and signed CDN URL scrubbing) to the WebUI chat history toolbar, plus optional `[storage] message_retention_days` (`0` = keep forever by default; when `> 0`, prunes only already-distilled or recalled expired rows in `LIMIT 256` non-blocking micro-batches).
- **Plug-in Native QQ Voice Bubble Replies with Seamless Text Fallback (`VoiceSynthesizer` / `qq_send_voice`)**:
  - Added optional `[tts]` integration (`openai_compatible` and `qwen3_tts` `/v1/audio/speech` endpoints with single-slot GPU serialization, magic-byte audio verification, and `8 MiB` stream bounds). `qq_send_voice` stays completely hidden when `tts.enabled = false`, guards against hallucinated "missing Sound/voice plugin" excuses when enabled, and automatically falls back to delivering the spoken line as a normal text bubble whenever TTS is offline or OneBot definitively rejects the audio upload.
- **Windows Scheduled Task In-Place WebUI Hot-Restart Hardening (`scripts/run-service.ps1` / `src/index.ts`)**:
  - Added exit-code `75` / `restart.requested` in-place supervisor respawning in `run-service.ps1` plus a WMI `Win32_Process.Create` job-object-escaped watchdog fallback for standalone console launches so `POST /api/webui/ops/restart` rotates `instanceId` reliably without Task Scheduler job teardown.

## [2.9.0] - 2026-12-24

### Added & Improved
- **Two-Stage Evidence-Promoted Reply Preferences (`src/memory/reply-preferences.ts` / `SleepRunner` / `TurnQueue`)**:
  - Added structured reply-preference tracking across 8 dimensions (`篇幅 | 语气 | 结构 | 举例 | 解释深度 | 互动 | 语言 | 称呼`) in `memory/public/people/<qq>.md` (`## 回复偏好`) backed by verbatim utterance evidence verification (`msg:<id>`).
  - Explicit user requests (`explicit`) activate immediately and resist automatic downgrade, whereas implicit preferences (`inferred`) stay staged as private `pending` candidates until confirmed by `>= 2` distinct message IDs (and smoothly downgrade back to `pending` if a supporting message is recalled).
- **Topic-Chain Interest Decay & Natural `windDown` Closure (`src/gate/topic-thread-tracker.ts` / `TurnQueue`)**:
  - Added per-group `TopicThreadTracker` anchored on confirmed outbound bot message IDs (coalescing an upfront task acknowledgment + final result bubble into a single conversational turn), applying deterministic multi-turn decay, injecting `[话题自然收尾提示]` (`windDown`) before exhaustion, and resting closed passive P2 continuation threads while honoring explicit `@` new questions.
- **Zero-Cost Undelivered Artwork Recovery Box (`PendingDrawDeliveryStore` / `qq_resend_pending_image`)**:
  - When an AI artwork or sandbox image renders cleanly (`gen_*`) but OneBot upload fails or times out, the rendered bytes are retained for 1 hour (`<= 32 MiB` / `32` items) bound to `(scopeKey, senderId)` and purged on recall; the original requester (or owner) can trigger instant 0-token, 0-cooldown re-delivery via `qq_resend_pending_image`.
- **Cancel-Isolated `SingleFlight` Concurrent Media & Avatar Deduplication (`src/qq/single-flight.ts` / `MediaResolver`)**:
  - Deduplicated concurrent `materializeMedia` and `materializeAvatar` downloads so simultaneous lookups share a single underlying transfer, while individual caller `AbortSignal` cancellations exit immediately without aborting other active waiters unless all waiters abort.
- **WebUI In-Flight Work Audit & Graceful Hot-Restart Panel (`WebUiController` / `/api/webui/ops/restart`)**:
  - Added process `instanceId` and live `inFlightWork` counts (`activeScopes`, `pendingScopes`, `pendingCallbacks`, `heavyTasks`, `browserGameActive`, `codexTasks`) to `/health` and `/api/webui/overview`, plus a CSRF-protected `POST /api/webui/ops/restart` (`HTTP 202`) modal in the WebUI that audits in-flight tasks, restarts the daemon while keeping `BotAgy_Gate4B` warm on VRAM, and auto-reloads once the new `instanceId` comes online.

## [2.8.0] - 2026-12-24

### Added & Improved
- **Owner-Private Remote MCP Online Probe & Protocol Inspector (`qq_probe_mcp` / `src/mcp/remote-mcp-probe.ts`)**:
  - Added `qq_probe_mcp` (strictly gated to `private:<owner_qq>` at both `PreToolGuard` and `QqMcpService`) to test remote MCP endpoints on demand without opening network access in `ScriptSandboxRunner` or bloating the permanent tool catalog.
  - Supports automatic protocol negotiation across modern **Streamable HTTP** (`StreamableHTTPClientTransport`, including clean `DELETE` session teardown) and **Legacy HTTP+SSE** (`SSEClientTransport`), running `initialize` handshake timing, `tools/list` schema compliance and prompt-injection description auditing, optional `resources/list` / `prompts/list` discovery, and optional live `tools/call` verification.
  - Enforces socket `lookup`-pinned single-pass public DNS validation (blocking loopback, LAN, CGNAT, link-local/cloud-metadata, and DNS Rebinding), strict same-origin locking across redirects and SSE `event: endpoint` callbacks (preventing cross-origin `Authorization: Bearer` leakage), `512 KiB` streaming response caps, automatic `runtime.sqlite` message masking (`[REDACTED_MCP_TOKEN]`) of temporary private-chat tokens, and `redactInternalCredentials` scrubbing in `SleepRunner.compactTranscriptForMemoryDistill`.

## [2.7.0] - 2026-12-24

### Fixed & Hardened
- **End-to-End Recall Concurrency Closure (`RuntimeDB` / `SleepRunner` / `TurnQueue` / `QqMcpService`)**:
  - Added `recall_tombstones(scope_key, platform_msg_id, recalled_ms)` so recall notices arriving while an inbound message is still awaiting slow remote quote resolution (`/get_msg`) prevent the message from ever entering active history or wake batches.
  - Added post-inference and in-lock `isMessageRecalled` re-verification in `SleepRunner.distillSingleScope` so summaries containing mid-distillation recalled messages are discarded before writing private or group Markdown notes.
  - Hardened `TurnQueue.handleRecall`, `drainHeavyCallbacks`, `drainBrowserCallbacks`, and `ensureBrowserCallbackDelivered` to purge recalled queued callbacks, avoid quoting recalled message IDs, and always invoke `scheduleNextPendingWork(scopeKey)` so subsequent callbacks in the same scope never stall.
- **Live Outbound Policy Enforcement & Delivery-vs-Execution Accounting (`QqMcpService` / `OneBotClient` / `HeavyTaskManager` / `TurnQueue` / `GrokFeedSync`)**:
  - Added unified `evaluateLiveOutboundPolicy` checks before batch execution, before every outbound tool action, and before/after each multi-bubble typing delay, as well as in `tickAlarms` and `GrokFeedSync.autoPushBriefToConfiguredGroups`, ensuring hot-reloaded `silent_groups`, `blocked_groups`, and `outbound_enabled = false` suppress outbound traffic immediately.
  - `OneBotClient.callApi` now suppresses outbound calls cleanly when `outbound_enabled = false` without fabricating `dryrun_*` `confirmed` receipts or fake `is_self = 1` chat rows; alarm turns verify actual `turn_sent_log` delivery before marking `fired`, and heavy-task callbacks distinguish confirmed delivery (`completed`) from ambiguous receipts (`delivering` / `[DELIVERY_UNCONFIRMED]`) and rejected sends (`failed` / `[DELIVERY_FAILED]`).
- **Zero-Drift Recurring Alarms, Crash-Recovery Receipt Correlation & Timeout Anti-Duplicate Guard (`RuntimeDB` / `GrokFeedSync`)**:
  - Added online-migrated `scheduled_at_ms` and `claimed_at_ms` columns to `alarms`: transient busy deferrals (`+15s`) and failure retries (`+60s`) only move the next attempt's `fire_at_ms` while preserving the recurring `scheduled_at_ms` anchor, and `recoverInterruptedAlarms` correlates `firing` rows with `turn_sent_log` (`confirmed` / `unknown`) to prevent duplicate post-crash re-firing while still resuming pre-send interruptions.
  - Restricted `GrokFeedSync` morning-brief retries to `definitiveReject === true` so `unknown` transport timeouts never double-push.
- **Template-Safe WebUI Persistence, Scoped Media Composite Key, Queue Capacity Bounds & Sandbox Compatibility (`ConfigManager` / `WebUiController` / `ScriptSandboxRunner` / `stop-bot-agy.ps1`)**:
  - `ConfigManager` and `WebUiController` now redirect saves on template-only workspaces (`*.example.*`) to git-ignored local config/persona files (`config/config.toml`, `config/persona/agent.md`, `config/persona/attention_rules.md`) with clean rollback on validation failure.
  - Online-migrated `media_items` to `PRIMARY KEY (scope_key, media_id)` so cross-group `avt_u_<qq>` avatar cache rows never overwrite each other, updated `findRecentSenderByNameInScope` to match each speaker's latest chronological `sender_name` (`ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY ts_ms DESC, id DESC)`), and fixed `TurnQueue.enqueueBatchItem` to enforce `max_pending_queue` with strict priority eviction (`b.tier > incomingTier`, preserving hot P2 batches over cold P3 arrivals).
  - Decoupled Python sandbox `platform` virtualization from `platform.system()` via `sys.platform` (fixing clean Python 3.12.16 / 3.13.1 + Pillow 13 initialization) and provided an inert, execution-blocked `subprocess` stub module compatible with `pypdf 6.x` PDF parsing/writing while keeping all process execution and `sys.modules` reload attempts blocked.
  - Updated `package.json` `engines.node` and `README.md` to `>=24.5.0`, added sanitized pre-ready CLI flag-mismatch diagnostics in `CodexClient`, and hardened `scripts/stop-bot-agy.ps1` with `pendingScopes` / Codex task idle checks and `Win32_Process` PID ownership verification.

## [2.6.1] - 2026-12-24

### Added & Improved
- **Host Hardware Privacy Policy & Sandbox Hardware Probe Virtualization (`ScriptSandboxRunner` / `DaemonMcpRouter` / Persona Templates)**:
  - Removed hardcoded hardware model mentions from `qq_draw_local` tool descriptions and added explicit host-hardware confidentiality rules to `agent.example.md` and `heavy-worker` so models never disclose, guess, or fabricate host CPU/GPU/RAM/VRAM specifications while still helping users evaluate external PC builds normally.
  - Virtualized host hardware and system-identity APIs inside `ScriptSandboxRunner` for both Node.js (`NODE_LOCKDOWN_CJS` + `Module.syncBuiltinESMExports()` covering both CJS and ESM `node:os`: `cpus()`, `availableParallelism()`, `totalmem()`, `freemem()`, `hostname()`, `networkInterfaces()`, `userInfo()`, `version()`, `release()`, and `process.constrainedMemory`/`availableMemory`) and Python (`PYTHON_BOOTSTRAP_PY`: `os.cpu_count()`, `os.sched_getaffinity()`, `platform.uname()`, `platform._Processor`, `platform.processor()`, `platform.node()`, `platform.version()`, `platform.release()`, `platform.win32_ver()`, plus import blocks for `psutil`, `pynvml`, `cpuinfo`, `GPUtil`, and `wmi`), returning fixed `2`-core `"Sandbox Virtual CPU"` / `1 GiB` virtual sandbox placeholders even under prompt-injection probe scripts.

## [2.6.0] - 2026-12-24

### Added & Improved
- **Difficulty-Tiered Smart Drawing Escalation & Subagent Channel Inheritance (`PreToolGuard` / `TurnQueue` / `HeavyTaskManager`)**:
  - Added `evaluateSmartDrawPolicy`, `isDrawReworkRequest`, `hasPrecisionDrawSignal`, and `drawing.smart_escalate_to_builtin` (`default = true`): simple single-subject generation and simple single-image style edits remain on `grok_first` to save built-in quota, while multi-reference heterogeneous fusions (`>= 2` reference images), asymmetric left/right feature isolation, exact in-image text/digits rendering, rework/correction turns, and 2nd-attempt retries after an initial Grok draft automatically escalate to built-in Nano Banana (`generate_image`).
  - Added `RuntimeDB.getLatestGeneratedImageInScope` and automatic `gen_*` provider inheritance across main turns and `qq_dispatch_task` heavy subagents so follow-up reworks of `agy_builtin` artworks never downgrade back to Grok, and updated `HeavyTaskManager.stageTaskImages` fallback scanning to pick only the newest refined output while ignoring intermediate `qa_board_*` / `visual_guide*` files.
- **Anti-Blind-Send Auto-Draft Guard & `qq_inspect_draft_image` 2.5x Zoom-Crop QA Board (`src/drawing/draft-qa-board.ts` / `QqMcpService`)**:
  - Added `drawing.auto_draft_on_complex_draw` (`default = true`): complex, multi-reference, asymmetric, text-bearing, or rework calls to `qq_draw_fallback` without explicit `save_only` are automatically staged as local `img_draft_*` drafts (preserving true provider attribution on final `qq_send_image` delivery) and blocked from blind outbound sending until visually inspected.
  - Added MCP tool `qq_inspect_draft_image` (`buildDraftInspectionBoard`): stitches a single compact side-by-side QA board (`qa_board_*.jpg`) combining the reference character sheet, full draft stamped with explicit `<- L 画面左 (Viewer's Left)` / `画面右 (Viewer's Right) R ->` orientation rulers, and 2.5x Lanczos magnified zoom-crop tiles (`head_crown`, `eyes`, `hands_prop`, `text_label`, `left_subject`, `right_subject`, or custom normalized boxes) readable in a single `read_file` step, while blocking accidental outbound sending of `qa_board_*` files.
- **Smart Artist 5-Step SOP: Pillow Visual Guide Spatial Lock & Anti-"Pink Elephant" Prompt Discipline**:
  - Upgraded `heavy-worker` and main-turn drawing workflows with 3D profile orientation rules (`viewer's left / right`, anchoring horns on `top-back skull crown` without `forehead`), positive-only per-subject feature anchoring (eliminating negative-keyword attribute contagion), and immediate 1-second Python Pillow **Visual Guide** compositing (`sandbox_run_script` -> `generate_image` polish) whenever spatial placement or short in-image text drifts on draft #1.

## [2.5.1] - 2026-12-24

### Fixed & Improved
- **Explicit Built-In Nano Banana (`generate_image`) Direct Unlock & 3-Reference Guard (`PreToolGuard` / `HeavyTaskManager`)**:
  - Added `prefersDirectBuiltinDraw` and optional `prefer_builtin_draw` on `qq_dispatch_task`: while preserving `grok_first` priority for ordinary drawing requests, turns or heavy subagent tasks where the user explicitly requests Nano Banana / built-in `generate_image` (or asks to skip Grok) now automatically unlock `generate_image` (inherited across `resume_task_id` continuations) and avoid silently overwriting surgical micro-edits back to Grok.
  - Added explicit `ImagePaths <= 3` pre-validation and worker prompt rules preventing 4-reference schema errors or slow fallback pixel-painting scripts.
- **Accurate Heavy-Subagent Timeout & Denied-Tool Diagnostics (`HeavyTaskManager`)**:
  - Raised single-step idle timeout from `120s` to `150s`, added `notePreToolDenial` tracking on `/internal/pre-tool` rejections, and separated single-step idle timeouts (`timeoutKind: "idle"`) from `9`-minute total-duration timeouts (`"max_total"`) in fallback reports so main turns receive exact failure causes.
- **JPEG Original-Image Comparison & `SleepRunner` `finish`-Tool Distillation Fixes**:
  - Wired configured `script_sandbox.python_bin` into `DrawingManager` / `detectUnmodifiedOriginalImage` (and worker-thread comparisons) and switched the Windows PowerShell `System.Drawing` fallback from positional `-Command` arguments to environment variables (`QQ_CORTEX_CMP_A` / `QQ_CORTEX_CMP_B`), eliminating PowerShell `ParserError` on JPEG reference comparisons.
  - Whitelisted the built-in `finish` tool for `sleep_distill` in `pre-tool-check.mjs` & `sleep-distiller/agent.md`, isolated per-step `agent_response` buffers in `runOneShotJson`, and added balanced top-level JSON object extraction in `parseStructuredJsonResponse` to prevent multi-turn retry loops and glued-JSON parse errors.

## [2.5.0] - 2026-12-24

### Added & Improved
- **Recurring Smart Alarms, Midnight `"明早"` Disambiguation & Creator Permission Isolation (`life_set_alarm` / `life_update_alarm`)**:
  - Added `src/scheduler/alarm-timing.ts` and upgraded `LifeMcpService` / `RuntimeDB` / `TurnQueue` to support recurring schedules alongside one-shot alarms: `daily` (`time_of_day`), `weekly` (`time_of_day` + `weekdays` `1..7`), and `interval` (`every_minutes` `15..10080`), with automatic missed-tick coalescing after offline downtime (advancing cleanly to the single upcoming occurrence without catch-up spam) and resilient `advanced_next_cycle` recovery on transient failures.
  - Added Beijing-time (`UTC+8`) `00:00~05:59` midnight `"明早 / 明天早上"` semantic disambiguation (`resolveMidnightMorningFireMs`): when night-owl users ask for a morning reminder after midnight without specifying an explicit calendar date/weekday, `+1 day` morning timestamps are automatically aligned to the upcoming morning a few hours away.
  - Added `life_update_alarm` (exposed to both `agy` and `codex` backends, with `integer[]` tool-parameter validation in `validateCodexTool`) for in-place schedule/note modification, plus group creator/owner permission checks (`creator_id`) on `life_update_alarm` and `life_cancel_alarm` and recurrence tags in the WebUI Operations panel.
- **Socket `lookup`-Pinned Single-Pass DNS Anti-Rebinding & Structured HTML-to-Markdown Card Extraction (`CardInspector`)**:
  - Hardened direct HTTP/HTTPS fetches in `CardInspector` (`fetchDirectWithPinnedLookup`): performs the sole `hostLookup` and `isBlockedIpAddress` validation inside `http.request` / `https.request`'s socket `lookup` hook (`agent: false`) and hands the validated public IP directly to the TCP socket, eliminating the TOCTOU DNS Rebinding time window between preflight validation and socket connection while removing duplicate webpage GETs.
  - Upgraded `extractHtmlReadableSummary` to prioritize semantic `<main>` / `<article>` blocks, strip layout chrome (`<nav>`, `<footer>`, `<aside>`), and preserve structured Markdown headings (`#`..`###`), fenced `<pre><code>` blocks, inline code, bullet lists, and blockquotes.

## [2.4.0] - 2026-12-23

### Added & Improved
- **Sandboxed `PyAV` (`import av`) Video Frame Decoder & Annotation Pipeline (`sandbox_run_script`)**:
  - Added read-only file-stream `PyAV` (`av`) wrapping in `ScriptSandboxRunner` (`PYTHON_BOOTSTRAP_PY`): completely isolates `libavformat` C-level network/device protocols (`http://`, `tcp://`, `pipe:`, `av.datasets`, `av.device`, write modes) behind Python's audited session-directory read cage without opening `subprocess`, and enforces a per-run decoded frame budget (`48` frames in foreground turns, `240` frames in heavy subagents; `1 GiB` POSIX `RLIMIT_AS`).
  - Added one-line `av.extract_frame(video_path, time_sec)` and `av.extract_frames(video_path, times_sec)` helpers with accurate GOP keyframe-plus-forward seeking and automatic mobile portrait `displaymatrix` rotation correction (`PIL.Image`).
  - `qq_inspect_card` now automatically registers downloaded Bilibili / X / YouTube videos as scoped `vid_card_<hash>` media IDs so models can immediately extract frames, draw annotations/circles with Pillow, and send still screenshots via `qq_send_image` in foreground turns while keeping multi-frame video-to-GIF synthesis delegated to `qq_dispatch_task`.

## [2.3.0] - 2026-12-23

### Added & Improved
- **X (Twitter) Native Video, GIF & Multi-Photo Multimodal Inspection (`qq_inspect_card`)**:
  - Added zero-auth dual-source X media extraction (`api.fxtwitter.com` primary -> `api.vxtwitter.com` hot failover, plus `t.co` shortlink unwrapping and Quote-Tweet media inheritance) with selective per-domain HTTP `CONNECT` proxy tunneling (`config.network.proxy_url`) and `*.twimg.com` CDN whitelisting.
  - Added smart H.264 MP4 bitrate selection (`pickBestXVideoVariant`) and automatic `ffmpeg` `360p` slimming for oversized videos (`> 20 MiB`), enabling native full-frame + real-audio video comprehension via `read_file` in `agy` mode and automatic `2×2` 4-frame video contact sheets + multi-photo delivery in `codex` mode.
- **Hardened `yt-dlp` Subprocess Tier-2 Fallback & External Short-Video Support (`scripts/setup-ytdlp.ps1`)**:
  - Integrated environment-scrubbed, `--ignore-config` / `--no-playlist` / domain-allowlisted `yt-dlp` fallback in `CardInspector` — serving both as a Tier-2 rescue path for X videos and enabling multimodal inspection of YouTube / YouTube Shorts / `youtu.be` / TikTok video links.
  - Added cross-tool multimedia guidance between `qq_search_x` and `qq_inspect_card` so models inspect actual tweet videos/images rather than guessing from text replies.

## [2.2.0] - 2026-12-23

### Added & Improved
- **4B Gate `focus` Target Pinpointing & Inbound Signed CDN Link Sanitization**:
  - `Local4BGate` now numbers multi-message unread batches (`[#1]..[#N]`) and supports `"focus": <index>` so `TurnQueue` binds the wake target, speaker profile card, and `[门控焦点消息定位]` quote guidance to the actual question rather than trailing `"哈哈哈 / +1"` water-chat messages.
  - Added `stripSignedAttachmentUrls` in `OneBotClient` to scrub temporary signed Tencent CDN URLs (`rkey=`, `auth_token=`, `access_token=`, `skey=`) from inbound text and merged forwards while preserving normal public URLs and structured media attachments.
- **Zero-Temp-File GIF `2×2` Motion Contact Sheet & Outbound Oversized Image Auto-Fit**:
  - Added `buildGifMotionContactSheet` (`src/qq/gif-motion-sheet.ts`): extracts 4 evenly-spaced keyframes (including frame `0` and final punchline frame `N-1`) via `ffmpeg -protocol_whitelist pipe,fd` into a `2×2` contact sheet for `< 2 MiB` animated GIFs in both `agy` and `codex` modes.
  - Added `fitImageBufferForQqUpload`: automatically downscales `>= 5 MiB` static images via Lanczos RGBA PNG / high-quality JPEG memory pipes before OneBot upload to prevent oversized image rejections.
- **OS-Level Machine Credential Sealing (Windows DPAPI & POSIX `0600` AES-256-GCM)**:
  - Added `src/security/machine-seal.ts` and upgraded `DrawingManager` (`drawing_fallbacks.secret.json`) and `QqMusicService` (`qqmusic_cookie.secret`) to seal secrets at rest using Windows `ProtectedData` (`CurrentUser` DPAPI via anonymous pipes) or repository-external `0600` `AES-256-GCM` keys on POSIX, with automatic zero-downtime migration of legacy plaintext files.
- **Anti-Hallucination Person Profiles: Verbatim Utterance Evidence, 7-Day Topic Decay & Recall Memory Rollback**:
  - `SleepRunner` now enforces speaker presence and `verifySpeakerUtteranceEvidence` (`evidence_excerpt` substring check against the speaker's own messages in the batch), blocking third-party gossip and misattributed quotes from polluting `public/people/*.md`.
  - Separated permanent traits from 7-day auto-decaying dated recent topics (`- [近期 YYYY-MM-DD | msg:<id>] ...`, filtered automatically via `pruneExpiredRecentTopicsInText`).
  - `TurnQueue.handleRecall` now invokes `rollbackRecalledMessageFromMemory` to strip recalled `msg:<id>` entries and verbatim quotes from Markdown memory drawers and trigger immediate SQLite FTS5 re-indexing.

## [2.1.0] - 2026-12-23

### Added & Improved
- **Dual-Track QQ Voice Understanding & Local NTQQ `Ptt/` Cache Revival**:
  - Added `probeNtqqLocalVoice` in `MediaResolver` to recover raw `SILK_V3` / `.amr` voice files directly from `<ntqq_data_dir>/Ptt/<YYYY-MM>/Ori/` (verifying path containment, MD5, `<= 8 MiB`, and audio magic headers) even after OneBot `/get_record` expires.
  - Added optional zero-cloud offline Chinese ASR support (`scripts/setup-voice.ps1`, `scripts/voice-worker.mjs`, `src/qq/voice-transcriber.ts` powered by `silk-wasm` + `sherpa-onnx-node` `Paraformer-zh-small` int8, or custom `QQ_VOICE_COMMAND`), featuring 160ms silence-valley windowing (`speechRanges`), overlap suffix-prefix deduplication (`joinTranscript`), and 16kHz PCM `.wav` decoding — providing `[本机离线语音转写辅助参考]` alongside native audio in `agy` mode and unlocking full QQ voice message comprehension in `codex` mode.
- **Foreground-Aware Dynamic Background Resource Scheduler (`BackgroundResourceScheduler`)**:
  - Unified concurrency admission across `HeavyTaskManager` and `SleepRunner` based on host CPU cores and live free RAM (`os.availableParallelism()` & `os.freemem()`).
  - Automatically halves background admission and yields `sleep_distill` jobs while foreground `TurnQueue` is actively serving user turns, draining immediately on `TurnDone`, with live telemetry in `/health` (`backgroundResources`).
- **Per-Person Distillation Fault Isolation & Zero-Token Memory Hygiene Inspector**:
  - `SleepRunner` now validates each `people_updates` entry independently via `validateMemoryRewrite`: an oversized, shrunken, or lazy single-person update is isolated into `memory/review_pending/person_rejected_*.md` while preserving that person's existing card and still committing valid group notes, diaries, and sibling person updates in the same batch.
  - Added `src/memory/memory-hygiene.ts` and WebUI Memory Center `巡检流水` (`GET/POST /api/webui/memory/hygiene` + `群日记` category filter) to scan and strip accidental operational task chatter (`#task_*`, tool names, quota logs) with SHA-256 `revision` CAS and automatic pre-clean backups at zero LLM token cost.
- **Outbound `U+FFFD` Garbled-Text Guard, Dual-Tier Credential Shield & Partial Multi-Bubble Progress**:
  - Blocked `U+FFFD` replacement characters and high-entropy credentials (`sk-*`, `sk-ant-*`, `xai-*`, `AIzaSy*`, `ghp_*`/`github_pat_*`, 3-part JWTs, `p_skey=`, PEM keys, and Basic-Auth URLs) on QQ outbound text while exempting tutorial placeholders (`sk-xxxx`, `your-api-key`) and Git SHAs / MD5 hashes.
  - Added in-place `[REDACTED]` credential scrubbing (`redactInternalCredentials`) on internal `HeavyTaskManager` reports and `ScriptSandboxRunner` `stdout`/`stderr` outputs.
  - Multi-bubble `qq_send_message` partial failures now explicitly report already-delivered bubble count and `msg_id`s so models do not re-send earlier bubbles on retry.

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
