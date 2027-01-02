# qq-cortex

> **Agentic OneBot v11 QQ Assistant Daemon** — powered by Antigravity CLI (`agy`) / Codex CLI (`codex app-server`), a local `Qwen3.5-4B` attention gatekeeper, `PreInvocation` mid-turn steering, non-blocking background subagents, Markdown memory drawers, and an embedded localhost WebUI.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24.5.0%20LTS%20(Native%20TS%20%2B%20SQLite)-339933)](https://nodejs.org/)

---

## 核心特性 (Highlights)

1. **内心思考与开口动作彻底解耦（拥有沉默自由）**
   - 主模型直接输出的文本仅作为本地内心独白（可在本地 WebUI 实时旁观，群友完全不可见），唯有显式调用 `qq_send_message`、`qq_send_forward`（受控折叠合并转发长文/代码卡片，强制锁定自身节点防伪造并过全套凭据护栏）、`qq_send_music`（支持自定义音乐卡片及 VIP 锁死曲目的 Apple iTunes 官方 30 秒正版试听流自动兜底）、`qq_send_voice`（可选开启 TTS 原生语音条，离线自动无缝降级文字）、`qq_send_image`、`qq_send_sticker`（支持按群作用域隐私隔离、动态透出当前群可用高频情绪词、16 组同义词召回、近 3 次防连发重复选图，以及图库原图亲眼自查与问题表情包自主排雷删除/顺手撤回 `qq_delete_sticker`）或 `qq_poke` 时才会向 QQ 发出消息。
2. **三级注意力漏斗 + 本地 4B 小模型前置守门员（KV Cache 前缀稳定窗口 + 按群热更暗号与三段式未读蓄水池）**
   - **L1 确定性硬门控与本人发言来源隔离 (`HardGuard` + `authorText`)**：$O(1)$ 反抢话铁律（群友 `@` 他人或同群友商 Bot 时绝不插嘴）、**本人正文 `authorText` 与引用/合并转发/分享卡片文本严格剥离**（防卡片标题或转发记录夹带名字/暗号误触发抢话）、同群 Bot `300s` 防乒乓冷却、非主人高频刷屏熔断、按群分级参与策略与按群精细工具能力开关 (`ToolPolicy`)。
   - **P1 / P2 / P3 三档调度、温热池防假死快换自愈、重连 60s 漏接直呼自动补捞、三段式未读蓄水池与滑窗外被引用原消息回捞 (`TurnQueue` + `AgySessionPool` + `OneBotClient`)**：P1 直呼快响应（`1.2s` 合并；常驻温热进程内置 `240s` 空闲 TTL 换鲜与复用 `25s` 首步零响应透明换进程自愈，杜绝长闲置连接半开假死白等整轮超时；且守护进程启动或 WS 闪断重连时自动回捞最近 `60s` 空窗期内漏接的人类 `@`/引用呼叫与前置原图上下文）、P2 发言后 `240s` 热聊跟进窗口（支持 `defer` 顺延等待群友把半截话或截图发完，及单话题引用链衰减自然收尾）、P3 冷群 `15s` 聚合观察；门控判静默期间的群聊消息存入基于单调游标 `last_seen_msg_id` 的未读蓄水池，下次唤醒时自动按「已读历史背景（含**滑窗外 1~2 跳被引用远古原消息及 `img_xxx` 附件预算锚定回捞**）→ 静默期暂存未读前情（弹性扩容至 24 条 + 超长零模型溢出摘录）→ 本轮触发消息」三段式打包投递（轮次超时失败绝不误推进游标），省开销且上下文零断层。
   - **L2 本地 GPU 守门员与按群热更新注意力规则 (`Local4BGate` + `GroupAttentionRuleStore`)**：基于 `llama-server` (`Qwen3.5-4B-Q4_K_M`)，采用整块步进历史锚点与动态头置尾的 KV Cache 前缀稳定布局，结合冷群 `1-token top_logprobs` 毫秒级二元初筛、三态 JSON (`wake | defer | ignore`) 与混批 `focus` 目标消息定位；支持「只读全局防抢话底座 + 按群 `mtime` 0ms 热更新的专属自然语言注意力偏好与软唤醒暗号（`memory/public/groups/<gid>.attention.md`，主人可口头对话或通过 WebUI 热改，内置防注入/防通配词校验与暗号冷群快刷免盲筛）」。
3. **`PreInvocation` 主聊实时插话引导、引用链级联撤回急停与可选本机 WebUI 撤回留档双轨隔离**
   - 无需 PTY 伪终端，借助工作区 `PreInvocation` 钩子在主聊轮次每次模型推理步前拉取同会话新消息并以 `injectSteps` 动态注入当前轮（分身回调与闹钟轮次严格隔离不吞消息，未消费注入自动退回调度队列防丢）；遇原消息或**被引用父消息撤回时自动沿引用链级联擦除子孙消息内联引用快照并联动中止受影响在途主聊/后台分身**（仅当被撤回消息已进入主脑上下文 `id <= last_seen_msg_id` 时才轮换会话，群友撤回未读水群消息不误伤当前温热会话）；同时支持可选开启 `storage.webui_preserve_recalled_messages`（仅本机 WebUI 后台保留撤回前原文/图片并标 `已撤回 · 后台留档`，AI 模型视角、工具检索与记忆蒸馏依然 100% 物理屏蔽绝不外泄，关闭开关即刻全量擦除留档）。
4. **主聊零阻塞的后台重活分身与网页游戏子代理**
   - **重活分身 (`HeavyTaskManager`)**：遇到 GIF 逐帧拆解重绘合成、考据生图/连续精修改图（内置公网参考图防 SSRF 重编码洗图、子代理参考图传参铁证审计、图像尾魔数截断防残图护栏及连续改绘链旧废稿自动剔除）、高清长图细读、多轮搜 X + 搜网页深查、长时段漫游历史汇总或私聊文件修改时，`qq_dispatch_task(ack_text=...)` 一步报信派单，SQLite 账本持久化排队执行，主对话继续畅聊不卡顿；未确认送达的分身文本成果自动以本机 AES-256-GCM 密钥密封暂存 24 小时（确认送达即焚、源消息级联撤回即毁），支持原发起人在原会话通过 `qq_list_tasks(claim_task_id=...)` 零算力秒补领。
   - **网页交互与小游戏试玩分身 (`BrowserTaskManager` + `HeadlessBrowserSession`)**：内置零个人 Cookie 隔离无头 Chrome/Edge 沙箱（全请求级防内网 SSRF 与 DNS 重绑定拦截），支持群友发来的公网网页 Demo 上手点击/拖拽实机评测与合作指挥网页小游戏，后台标签页跨步保活并自动截取 `1280x800` 高清实况图引用回传。
5. **热聊零停顿双缓冲睡眠记忆蒸馏与两段式证据防幻觉 (`SleepRunner`)**
   - 长期记忆全部采用透明可读的 Markdown 文件（`memory/public/{groups,people,surfing,diary/<gid>}` 与 `memory/private/<qq>/notes.md`），群聊间按群分桶隔离、群聊与非主人私聊在代码层 100% 物理隔离；人物印象卡支持**本人逐字原话证据核验**、**两段式回复偏好晋升（明确要求即刻生效，隐式习惯需跨 2 条独立消息佐证才转正）**、**长期特征与 7 天自动衰减近期话题分层**以及**消息撤回联动记忆回滚/降级**。
6. **纯本机零隧道每日简略热讯与 X 官号额度重置分时盯梢 (`GrokFeedSync` + `grokCheckQuotaResets`)**
   - 无需公网入站隧道或外部桥接，直接复用本机代理环境下的 Grok CLI 定时生成每日早报（私聊与配置群统一投递单屏凝练简略快讯，完整正文归档本地 `memory/public/surfing/` 供追问深读），并采用「三源 HTTPS 结构化雷达并发直连（`airesetalert.com` + `didcodexreset.com` + `agyreset.com`）+ FxTwitter 原帖交叉核验 + Grok CLI 搜索兜底」分时变频巡检反重力 / Codex 一手官号额度重置与排期预告（早高峰 `05:00-10:30` 自动加密巡检、其余时段降频省流；严格区分 `【AI 额度重置排期预告】` 与 `【⚡ AI 额度已重置】` 标题徽章，内置 64-bit Snowflake 时间戳校验、同波次跨帖阶段去重与美西 `PST/PDT` / 预计生效窗口自动转北京时间，WebUI 支持按群独立勾选播报开关）。
7. **五层纵深安全防御、单进程单密钥隔离、本机凭据 DPAPI 密封与口令门禁 WebUI (Defense-in-Depth)**
   - Agent Schema 源头裁剪系统高危工具、`PreToolUse` 默认拒绝白名单 + `fs.realpathSync` 会话媒体目录牢笼、子进程最小环境变量白名单（`buildAllowlistedChildEnv`）+ 按 `proc_gen` 独立签发且退出即毁的 256-bit IPC 密钥（`IpcProcessSecretRegistry`）、混批/运行中插话最低权限锁定（`mixedNonOwner` 防插话提权）、常驻子进程 `4 MiB` 有界 JSONL 防炸帧流读取器 (`boundedJsonLines`)、外链直连 Socket `lookup` 单次公网 DNS 强绑定（零 TOCTOU DNS Rebinding 时间窗）、默认仅主人可用（`owner_only`）且带 1GB/64MB 资源配额与零特权栈帧隔离的无网 Python/Node 脚本沙箱、本机敏感密钥 Windows DPAPI / `0600` AES-256-GCM 落盘加密密封、双层凭据与 `U+FFFD` 乱码出站护栏、主聊优先的 `BackgroundResourceScheduler` 动态资源退让调度，以及带本地访问口令门禁（支持 `open-webui.ps1` 一次性票据免输直登）、`/health` 未鉴权脱敏与 Host/Origin/CSRF/CSP 防护的本机回环 WebUI。

---

## 核心工具与 WebUI 能力速查 (`v2.19.0`)

| 模块 | 代表工具 / 配置项 | 说明与安全机制 |
| :--- | :--- | :--- |
| **出站表达与防刷屏卡片** | `qq_send_message` / `qq_send_forward` / `qq_send_voice` / `qq_send_sticker` / `qq_delete_sticker` / `qq_poke` | 单气泡自然口语回复；超长代码/多章节考据报告可用 `qq_send_forward` 折叠为合并转发卡片（强制锁定自身节点防伪造并过全套凭据护栏）；可选 `[tts]` 原生语音条离线自动降级文字；表情包支持按会话动态透出可用情绪词、图库原图 `stk_<md5>` 亲眼自查及问题表情包删除+顺手撤回气泡（内置收藏保护、视觉门禁与防骗删限流） |
| **点歌与 VIP 试听兜底** | `qq_prepare_music_card` / `qq_send_music` / `[music].itunes_preview_fallback` | 发送聊天窗内可播的原生音乐卡片（支持群友头像自定义封面）；遇 QQ 音乐全版本 VIP 锁死无免费流曲目时，自动匹配 Apple iTunes 官方 30 秒 `.m4a` 正版试听流（严格校验官方 HTTPS 音频域名白名单） |
| **多模态看图听音与外链解析** | `qq_prepare_media` (`crop_region`) / `qq_read_forward` / `qq_inspect_card` | 支持静态图（含群文件原图，可选 `crop_region="x,y,w,h"` 高清局部放大并拦截 APNG/动态 WebP 误裁单帧）、中性灰底多帧 GIF `2×2` 动作拼图（黑白透明字均清晰）、本机离线 `Paraformer` 语音转写、普通短视频与**群文件视频（`.mp4`/`.mov`/`.webm`/`.mkv`，支持 `/get_group_file_url` 重签与超 20MB 自动 `360p` 压制）**、套娃合并转发，以及 **GitHub 专项深度解析（仓库目录树+完整 README、`/blob/` 源码 `#L` 锚点、`/commit/` `.patch` 逐行 Diff、Issue/PR/Release/Gist，遇匿名 API 限流自动回退 Raw+HTML）**、微信公众号（`mp.weixin.qq.com` 含 4MB+ 大页流式解析、`阅读原文` 提取、超长文 `.md` 完整落盘与纯图版多页 `2×2` 高清拼图）/ X (Twitter) 视频多图 / B 站 / 可选 `yt-dlp` 短视频 / 海内外技术社区解析（遇到纯前端 SPA 空壳页自动引导 `qq_browser_game` 无头浏览器实机渲染） |
| **AI 画师质检闭环与沙箱工坊** | `qq_draw_fallback` / `generate_image` / `qq_inspect_draft_image` / `sandbox_run_script` / `qq_resend_pending_image` | 简单图走 Grok 套餐省额度，多图融合/左右不对称/带字/返工自动升档内置 `generate_image`，配合 `2.5x` 局部放大并排质检板与尾魔数防残图校验；零外网 Python/Node 沙箱（默认 `access_mode = "owner_only"`，可按需开启 `"all"`）支持 `PyAV` 视频按秒抠帧画圈与 GIF 合成；OneBot 超时未发出的成品图支持 1 小时内零算力秒补发 |
| **后台分身与密封成果补领** | `qq_dispatch_task` / `qq_list_tasks(claim_task_id=...)` / `qq_browser_game` | 重活与无头浏览器实机评测后台异步排队不卡主聊；未确认送达的分身报告以本机 AES-256-GCM 密封暂存 24 小时（确认送达即焚、级联撤回即毁），原发起人可零算力一键补领 |
| **零隧道每日早报与额度重置盯梢** | `[grok_sync]` (`local_brief_fallback_*` / `quota_reset_*`) | 纯本机 Grok CLI 定时编译每日单气泡通顺简略早报（每条 `45~70` 字原生简讯、整篇约 `850~1,150` 字，完整长文归档 `memory/public/surfing/`）；早高峰 `05:00-10:30` `3m` / 常规 `10m` 双引擎分时变频盯梢反重力与 Codex 官号额度重置（`airesetalert.com` + `didcodexreset.com` + `agyreset.com` 三源结构化雷达 + FxTwitter 原帖交叉核验 + Snowflake 时间戳与同波次阶段去重，严格区分 `【AI 额度重置排期预告】` 与 `【⚡ AI 额度已重置】`，异常回退 Grok CLI 搜索时自动带 `10m` 防限流保护），WebUI 支持按群独立开关播报 |
| **主人私聊运维与记忆闹钟** | `qq_probe_mcp` / `qq_cross_group_digest` / `memory_*` / `life_*` | `qq_probe_mcp`（仅限主人私聊）支持 Streamable HTTP / SSE 远程 MCP 在线握手体检且临时 Bearer Token 自动落库掩码；支持 `once/daily/weekly/interval` 零漂移闹钟与按群物理隔离的 Markdown 记忆抽屉 |
| **可选鲸鲸小镇沙盒专线** | `whaletown_status` / `whaletown_action` / `[whaletown]` | 默认关闭零开销；开启后锁定 `https://whaletown.gerdor.top` 官方专线，群友与主人均可调只读 `whaletown_status` 听机器人分享小镇生活与论坛八卦（内置玩家 UGC 反注入围栏与外部钓鱼链接屏蔽），经营操作与 `0 Token` Python 脚本后台自动值守严格限主人调用（`wt_live_*` 永久凭据落盘隔离并纳入出站防泄漏护栏） |

---

## 系统架构概览

```mermaid
flowchart LR
    OB["OneBot v11 客户端<br/>(SnowLuma / NapCat / LLOneBot)"] <-->|WS 事件 / HTTP 动作| D["qq-cortex 守护进程<br/>(Node.js 24 Native TS · :18790)"]
    D <-->|L2 top_logprobs + 三态 JSON| G["本地 4B 门控<br/>(llama-server :18791)"]
    D <-->|stream-json 温热池 / JSON-RPC| A["Agent CLI 驱动层<br/>(Antigravity CLI / Codex CLI)"]
    A -->|PreInvocation / PreToolUse / MCP| D
    D <--> M[("runtime.sqlite +<br/>memory/*.md")]
    UI["本地可视化 WebUI<br/>(http://127.0.0.1:18790/)"] <-->|REST + SSE| D
```

---

## 快速开始 (Quick Start)

### 1. 环境准备
- **Node.js `>= 24.5.0`**（推荐 `24.24.0 LTS`，利用原生 TypeScript 直跑、内置 `node:sqlite` 与 `--use-env-proxy` 环境代理解析，无需额外构建编译步骤；也可将便携版 Node 放入 `runtime/node/node.exe`）
- **OneBot v11 协议端**（如 SnowLuma / LLOneBot / NapCat，开启正向 WebSocket `:3002` 与 HTTP `:3003`）
- **对话后端 CLI（二选一）**：
  - [Antigravity CLI (`agy`)](https://antigravity.google/)（默认 `backend = "agy"`，已完成本机账号登录）
  - 或 Codex CLI（`backend = "codex"`，通过 `node scripts/codex-account.ts --login` 在隔离 `data/codex-home` 下登录）
   - **可选组件**：
     - 本地注意力门控：`llama-server` + `Qwen3.5-4B-Q4_K_M.gguf`（监听 `127.0.0.1:18791`）
     - Python 3（带 `Pillow`、可选 `av` [`PyAV`] 等库，供 `sandbox_run_script` 图像处理、视频精准抠帧截图画圈标注与 GIF 合成使用）
     - 本机离线中文语音识别（可选执行 `powershell -ExecutionPolicy Bypass -File .\scripts\setup-voice.ps1` 安装至 `data/voice/`，基于 `silk-wasm` + `sherpa-onnx-node` `Paraformer-zh-small`，内置 SILK 帧边界防炸预检与 `PCM16 <= 3/32768` 近静音防幻听标注，为 `agy` 提供离线转写参考并为 `codex` 后端解锁 QQ 语音条理解）与可选本机/OpenAI 兼容 TTS 语音回复（在 `[tts]` 中开启后自动挂载 `qq_send_voice`）
     - 外链视频二级兜底组件 `yt-dlp`（可选执行 `powershell -ExecutionPolicy Bypass -File .\scripts\setup-ytdlp.ps1` 或在 Python 环境中 `pip install yt-dlp`；X/Twitter 视频与多图默认无需此组件即可免登录直连解析，安装后可额外作为 X 二级保底并解锁 YouTube / Shorts / TikTok 短视频观看）

### 2. 安装依赖与初始化本地配置

```powershell
# 1. 安装轻量运行时依赖 (@modelcontextprotocol/sdk, playwright-core, smol-toml, ws, zod；复用宿主机 Chrome/Edge，零浏览器二进制下载)
npm install

# 2. 复制配置模板与通用人设模板（本地真实配置已被 .gitignore 自动忽略，不会上传）
Copy-Item config\config.example.toml config\config.toml
Copy-Item config\persona\agent.example.md config\persona\agent.md
Copy-Item config\persona\attention_rules.example.md config\persona\attention_rules.md
```

编辑 `config/config.toml`：
- 修改 `[bot]` 下的 `self_qq`（机器人 QQ 号）、`owner_qq`（你的主人 QQ 号）、`primary_name`（机器人名字）与 `aliases`（唤醒别称）。
- 按需调整 `[network]` 中的 OneBot 地址（`snowluma_ws` / `snowluma_http`）与代理 `proxy_url`（直连环境留空 `""`）。
- 按需在 `[models]` 中指定 `agy_bin` 路径或切换 `backend = "codex"`。

### 3. 启动前环境自检、启动守护进程与打开 WebUI

```powershell
# 可选：一键只读全栈环境体检（不写文件、不调付费模型，自动脱敏检查 Node/配置/SQLite/端口/CLI/ffmpeg/Python 工具链）
npm run doctor

# 直接前台启动守护进程（启动时会自动在 agent-home/ 下生成受控钩子与 MCP 桥接配置）
npm start

# 或在 Windows 下通过后台服务脚本一键启动 Gate4B + Daemon 并使用一次性登录票据免输打开控制台
powershell -ExecutionPolicy Bypass -File .\scripts\start-bot-agy.ps1
powershell -ExecutionPolicy Bypass -File .\scripts\open-webui.ps1
```

通过 `scripts\open-webui.ps1` 一键免输登录（或在浏览器打开 **`http://127.0.0.1:18790/`** 输入本机 `data/state/webui_access.key` / 自定义 `network.webui_password` 访问口令），即可实时查看消息分档与内心独白流、拖拽滑块调整各群积极度、在线编辑人设与 Markdown 记忆抽屉、管理表情包图库及配置备用生图通道。

---

## 详细文档导航

- [自定义扩展插件开发指南](./extensions/README.md)
- [版本变更日志 (CHANGELOG)](./CHANGELOG.md)

---

## 致谢 (Acknowledgments)

- 特别感谢 **缇娅**、**龙型战斗獭獭**、**sora**、**Kizurin**、**风之影**、**(´・ω・｀) ꟼ:小小** 在本框架的设计、构建与打磨过程中提供的大力帮助、思路碰撞与宝贵建议。
- 感谢 **Bluefissure** 提供的优质交流与实践环境。

---

## 开源协议 (License)

本项目基于 [MIT License](./LICENSE) 开源。你可以自由地使用、修改、分发或基于本项目构建属于你自己的个性化 QQ AI 伙伴。
