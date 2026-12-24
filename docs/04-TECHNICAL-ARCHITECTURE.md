# `qq-cortex`（v2.8.0）技术架构深度解析与安全白皮书

> **核心技术栈**：Node.js `>= 24.5.0` LTS 原生 TypeScript (`node:sqlite` WAL) + `llama.cpp` (`Qwen3.5-4B-Q4_K_M`) + Antigravity CLI (`agy` `stream-json` 温热进程池) / Codex CLI (`codex app-server`) + 内嵌零构建依赖 WebUI (REST + SSE)

---

## 一、架构设计哲学

**`qq-cortex`** 采用「**内心思考与外部动作解耦 + Markdown 透明记忆抽屉 + 本地小模型前置注意力门控 + 独立后台重活分身**」架构，构建为一套 **高内聚、零冗余编译依赖、默认拒绝（Default-Deny）纵深防御** 的现代 Agentic QQ 守护系统：

1. **算力分层（本地小模型挡水群噪音，云端旗舰模型出精品回答）**：90% 以上的群聊日常碎片水群由本机 GPU 上的 `Qwen3.5-4B` 通过 `1-token top_logprobs` 初筛与三态 JSON 门控零成本过滤，只有直达呼叫或高价值答疑/互动切口才唤醒旗舰主脑。
2. **专属配额硬锁（0 AI Credits 意外溢出）**：在 `agy` 模式下从配置 Schema、进程池启动参数到 WebUI 写盘校验三层校验 `allowed_model_prefix`，并强制注入会话级 `--settings '{"useG1Credits":false}'`。
3. **同进程内存态强鉴权（消除跨进程文件竞态与越权漏洞）**：所有 QQ 收发、记忆读写、沙箱脚本与闹钟工具均通过极薄 stdio 垫片回调守护主进程内存空间执行，绑定父进程不可伪造的 `scope_key` 与世代令牌 `proc_gen`。
4. **单语言无编译链原生运行**：利用 Node.js 24 LTS 原生 TypeScript 直跑与内置 `node:sqlite`，无 `node-gyp` C++ 编译负担、无前端打包黑盒，启动时自动由 `ensureAgentHomeWorkspace` 生成 `agent-home/` 钩子与 MCP 桥接配置，全部运行配置与提示词支持免重启原子热更新。

---

## 二、系统全局拓扑图

```mermaid
flowchart TB
    subgraph QQLayer["QQ 接入与本地缓存层"]
        NTQQ["NTQQ 客户端 (self_qq)<br/>可选本地缓存: nt_data/Pic & Emoji"]
        SL["OneBot v11 协议端 (SnowLuma / NapCat)<br/>WS :3002 / HTTP :3003"]
        NTQQ <--> SL
    end

    subgraph DaemonLayer["qq-cortex 核心守护进程 (Node.js 24 TS · 127.0.0.1:18790)"]
        OB["OneBotClient<br/>数组消息段解析 / 撤回监听 / 自动重连"]
        HG["L1 HardGuard 硬门控<br/>反抢话 / 同群Bot 300s冷却 / 防刷屏熔断"]
        TQ["TurnQueue P1/P2/P3 三档调度器<br/>PreInvocation 实时插话 / 撤回急停"]
        MR["MediaResolver 两阶段媒体物化<br/>Stage0 MD5秒查 / Stage1 缓存直读+语音解码"]
        POOL["AgentDriver (AgySessionPool / CodexDriver)<br/>stream-json 温热进程池 / JSON-RPC"]
        HTM["HeavyTaskManager & BrowserTaskManager<br/>SQLite 任务账本 / 后台重活与网页游戏分身"]
        PTG["PreToolGuard 硬护栏<br/>Default-Deny 白名单 + realpath 媒体牢笼"]
        MCPR["DaemonMcpRouter 同进程工具路由<br/>qq-mcp / memory-mcp / life-mcp / extensions"]
        OG["L3 OutboundGuard & turn_sent_log<br/>篇幅护栏 + 宁漏勿重幂等 + @自动挂引用"]
        SR["SleepRunner 双缓冲睡眠记忆蒸馏器<br/>热聊无锁后台提炼 + 轮转过渡对话桥接"]
        WUI["WebUiController (:18790/)<br/>多板块控制台 + SSE 思考流 + CSRF防护"]
        DB[("runtime.sqlite (WAL)<br/>messages / recall_tombstones / scope_sessions<br/>media_items(scope,id) / alarms / heavy_task_ledger")]
        MEM[("memory/ Markdown 记忆库<br/>public/{groups,people,surfing,diary}<br/>private/<uid>/ | review_pending/")]
    end

    subgraph LocalGPU["BotAgy_Gate4B 本地显卡门控 (:18791)"]
        LLAMA["llama-server (Qwen3.5-4B-Q4_K_M)<br/>1-token top_logprobs 初筛 + wake/defer/ignore"]
    end

    subgraph AgySub["Antigravity CLI 受控子进程池 (cwd: agent-home/)"]
        AGY["agy --input-format stream-json<br/>--agent <agent_name> --model gemini-4-*"]
        STEER["pre-invocation-steer.mjs<br/>(.agents/hooks.json PreInvocation)"]
        HOOK["pre-tool-check.mjs<br/>(.agents/hooks.json PreToolUse)"]
        BRIDGE["daemon-mcp-bridge.mjs<br/>(.agents/plugins/bot-agy-core/mcp_config.json)"]
    end

    SL <-->|WS 事件 / HTTP 动作| OB
    NTQQ -.->|可选零网络直读原图| MR
    OB --> HG --> TQ
    TQ <-->|L2 logprobs + 三态 JSON| LLAMA
    TQ --> POOL
    TQ <--> HTM
    POOL <-->|NDJSON stdin/stdout| AGY
    AGY --> STEER -->|POST /internal/pre-invocation| TQ
    AGY --> HOOK -->|Bearer IPC_SECRET + procGen| PTG
    AGY --> BRIDGE -->|Bearer IPC_SECRET + procGen| MCPR
    MCPR --> MR
    MCPR --> HTM
    MCPR --> OG -->|HTTP :3003| SL
    MCPR <--> MEM
    MCPR <--> DB
    SR --> POOL
    SR <--> MEM
    WUI <--> DB
    WUI <--> MEM
```

---

## 三、端到端消息处理与三级门控流水线

### 3.1 入站解析、心跳看门狗与 Stage 0 零延迟媒体登记（`OneBotClient` + `MediaResolver`）
1. `OneBotClient` 通过持久化 WebSocket (`ws://127.0.0.1:3002`，内置 `30s` `ping/pong` 心跳与 `95s` 半开假死看门狗主动重连) 接收 OneBot v11 `array` 消息段事件：
   - 解析 `text`、`at`（区分 `@<self_qq>` 与 `@其他成员/其他Bot`）、`reply`（优先查本地 SQLite 最近消息秒级还原被引用人 ID 与摘要，未命中回退 `/get_msg`）、`face`、`forward`（递归展开合并转发与内嵌卡片）、`json`（提取小程序/B 站/链接卡片标题与干净 URL）。
   - **防身份伪造与临时签名长链脱敏**：入站自动剥离发送者昵称/群名片中的换行控制符并将半角 `[` `]` 归一化为全角 `［` `］`，唤醒提示词对多行消息正文添加 `│` 续行缩进，杜绝伪造 `[主人]` 标记行；同时自动将文本与合并转发中夹带的 `rkey/auth_token` 腾讯 CDN 临时签名链接替换为脱敏占位。
   - 将双击头像 `notify.poke`（目标为本机 QQ）自动转换为虚拟直达互动消息。
2. **媒体两阶段解耦（Stage 0）**：
   - 收到图片、动画表情、商城表情 (`mface`)、语音 (`record`)、短视频 (`video`) 时，**入站阶段绝不阻塞下载大文件**，仅将文件引用登记至 `media_items` 表（严格绑定 `scope_key`）。
   - **表情包 MD5 零成本秒杀**：若入站图片/表情的 MD5 命中本地 `stickers` 表，直接内联渲染为 `[表情包(id=stk_xxx，情绪:...；画面:...)]`，无需下载、无需消耗多模态识图 Token。
   - 未命中标签的真实图片/语音则渲染为诚实占位符 `[图片(id=img_xxx，需看清具体内容时先调 qq_prepare_media 再调 read_file)]`。

### 3.2 L1 确定性硬门控（`HardGuard`）
在进入任何防抖或模型推理前，按严格优先级做 $O(1)$ 内存态过滤：
1. **自身消息与黑名单群（`gate.blocked_groups`，如示例 `200000009`）**：直接 `drop`。
2. **纯静默旁听群（`gate.silent_groups`）**：仅落库归档（`record_only`），永不触发。
3. **直达呼叫判定（`isDirect`）**：私聊、群内显式 `@<self_qq>`、引用回复本机器人消息，或文本包含唤醒词（`bot.primary_name` 及 `bot.aliases`）。
4. **反抢话铁律**：群消息非直达呼叫本机，但 `@` 了其他群友或引用/呼叫了同群其他 Bot（配置于 `gate.peer_bots`，如 `300000001`）时，强制 `record_only`。
5. **同群 Bot 防乒乓熔断**：发送者属于 `peer_bots` 时，若未点名本机则一律忽略；即使点名本机，每个 `(scopeKey, peerBotId)` 在 `300 秒` 冷却窗口内最多放行 `1` 次，并标记 `targetIsPeerBot = true`。
6. **非主人高频刷屏熔断（前置落库去重）**：先经 SQLite `platform_msg_id` 唯一约束过滤 WS 重连重放事件，再在防抖合并**之前**对真实新直达触发计数——同一非主人用户在 `60 秒` 内直达呼叫超过 `8 次`，自动对该用户静默 `300 秒`（限流窗口表周期性自动清理防内存滞留）；主人 `bot.owner_qq`（如示例 `100000001`）永久豁免。
7. **仅 `@` 唤醒群（`gate.at_only_groups`，如示例 `200000003`）与紧急配额保护态（`< 5%`）**：非直达消息一律 `record_only`。

### 3.3 P1 / P2 / P3 三档注意力调度与 `PreInvocation` 运行中插话（`TurnQueue`）
- **三档分流与优先级抢占**：
  1. **P1 强召唤直通（`p1_merge_ms = 1200ms`，私聊 `800ms`）**：私聊、`@`、引用回复、喊名字/别名或戳一戳直接绕过 4B 门控；若同群此时有挂起的 P2/P3 批次，立即提级为 P1 抢占合并。
  2. **P2 热群跟进窗口（`hot_window_sec = 240s`）**：机器人在某群发言后的 **4 分钟内**自动将该群置为 `hot` 热聊态（首条 `4.5s` 防抖，追发延长 `2.5s`，上限 `10s`）。支持 4B 返回 `defer` 时顺延 `3.5s`（最多 1 次）等群友把半截话或截图发完。
  3. **P3 冷群固定窗口聚合与冷却（`cold_aggregate_ms = 15000ms`、`cold_cooldown_sec = 600s`）**：超过 4 分钟未发言退回冷群观察态，固定聚合 15 秒内的新消息一次性送审。
- **`PreInvocation` 主聊白名单插话与未消费回退**：仅当某会话正在跑**主聊轮次**（`isMainChatTurn === true`，排除闹钟与分身回调轮次）时，新到达的同会话消息可在下一步模型调用前由 `PreInvocation` 钩子实时拉取并通过 `injectSteps` 注入当前轮；若模型恰好处在收尾阶段未消费该注入消息，轮次结束时自动退回 `pendingBatches` 重新调度，确保 0 丢消息。
- **两阶段单次/周期定时闹钟状态机与零漂移锚点（`pending -> firing -> fired/pending`）**：支持 `once | daily | weekly | interval` 调度、离线错过周期单次合并防刷屏、北京时间凌晨 `00:00~05:59`“明早”自动对齐当天早晨、`life_update_alarm` 原地改期及群 `creator_id` 创建人权限隔离；内置 `scheduled_at_ms` 原定锚点（会话忙顺延 `+15s` 与失败重试 `+60s` 仅移动尝试时刻不漂移长周期）与 `claimed_at_ms` + `turn_sent_log` 崩溃重启出站对账（仅真实出站送达才结算 `fired`，未出站中断自动恢复重试，已送达崩溃绝不重复响铃）。

### 3.4 L2 本地显卡 4B 门控：冷群 `1-token top_logprobs` 初筛 + 三态 JSON（`Local4BGate`）
对 P2 / P3 被动群聊批次，调用常驻本机 `127.0.0.1:18791` 的 `llama-server`（`Qwen3.5-4B-Q4_K_M.gguf`）：
- **冷群单表情 0ms 快筛（`ignore_idle_lone_sticker`）**：冷群未读若仅为孤立单张表情包（`stk_*`）且无文本，0ms 直接拦截。
- **冷群 `1-token top_logprobs` 毫秒级二元初筛（`cold_logprobs_prefilter`）**：对 P3 冷群批次先请求 `n_predict: 1, logprobs: 5`，校验 `P(wake) + P(ignore) >= 0.5` 概率质量门槛后计算归一化唤醒概率；低于冷群初筛线时 ~15ms 直接静默拦截，越过初筛线或概率质量不足时升级到完整三态 JSON 提取理由。
- **三态 JSON 输出、反向拦截极性与混批 `focus` 目标定位（`wake | defer | ignore`）**：在均衡/活跃群或 P2 热群态下，仅当 `action === "ignore"` 且置信度达标时才拦截（解析异常显式计入 `stats.errors` 并在热群保持 Fail-Open 不漏接话）；多条未读混批唤醒时通过 `focus` 精准锁定核心提问消息 ID 与说话人画像，避免被末尾陪跑水群消息抢走焦点。

### 3.5 L3 出站护栏与三态防重幂等（`OutboundGuard` + `turn_sent_log`）
- **内容、乱码与双层凭据防泄密校验**：拦截 `U+FFFD` 乱码替换字符、本地工作目录绝对路径与内部工具堆栈报错；对外 QQ 文本硬拦截高熵密钥/令牌/敏感 Cookie/内嵌口令连接串（自动豁免 `sk-xxxx` 等教程占位符且不误伤 Git SHA / MD5），对后台重活分身与沙箱脚本内部回传摘要执行原地 `[REDACTED]` 脱敏；私聊发文件前对高达 24MB 文件执行 `256KB` 流式分块 PEM 私钥与高危凭据扫描。
- **三态幂等账本（`turn_sent_log`）、部分成功续发提示与引用/`@` 容错**：在发起 HTTP `/send_group_msg` 或 `/send_private_msg` **之前**，以 `(turn_id, segment_idx)` 唯一主键写入 `in_flight` 记录——若遇超时或回执未明（`unknown`），保持该序号锁定宁漏勿重；若遇 OneBot 明确协议拒绝（`definitiveReject -> failed`），记录失败并递增尝试序号以免锁死同轮后续正常气泡（多气泡中途失败时明确告知已成功送达的前序气泡数防重发；附带 `quote_msg_id` 失效被拒则自动剥离引用头纯文本重发一次；`qq_poke` 使用独立负序号空间互不干扰）。

---

## 四、五层纵深安全与物理隔离设计（Defense-in-Depth）

由于群聊消息属于完全不可信的外部输入（存在 Prompt Injection 诱导执行命令、套取私聊隐私或刷爆工具配额的风险），系统构建了不依赖“模型自觉听话”的 **5 层代码级硬隔离**：

| 防御层级 | 执行位置 | 硬约束机制 |
| :--- | :--- | :--- |
| **Layer 1：Agent Schema 源头裁剪** | `agent-home/.agents/agents/<agent_name>/agent.md` | YAML Frontmatter 仅声明受控工具集；`run_command`、`write_file`、`edit_file`、`schedule` 等高危宿主机工具从源头不进入主聊模型可见列表 |
| **Layer 2：`PreToolUse` 默认拒绝白名单** | `agent-home/.agents/hooks.json` -> `pre-tool-check.mjs` -> `PreToolGuard` | 1. **Fail-Closed**：守护进程未响应、密钥不匹配或轮次已结束一律返回 `deny`<br>2. **Default-Deny 白名单**：除显式放行的工具与 `bot-agy` MCP 命名空间外一律拒绝<br>3. **`read_file` / `view_file` 真实路径牢笼**：经 `fs.realpathSync` 解析软硬链接后，严格限制仅可读取当前会话专属目录 `agent-home/media_cache/<safeScope>/*`<br>4. **子代理与重工具配额锁**：内存原子执行单轮搜索上限、任务前置报信锁与群聊冷却 |
| **Layer 3：同进程不可伪造世代鉴权** | `daemon-mcp-bridge.mjs` -> `POST /internal/mcp` | 子进程启动时由父进程注入随机 32 字节 `BOT_AGY_IPC_SECRET`、固定 `BOT_AGY_SCOPE_KEY` 与唯一进程世代号 `BOT_AGY_PROC_GEN`；模型参数中**不存在 `scope_key` 字段**，无法伪造跨群或跨私聊调用 |
| **Layer 4：记忆读写与双缓冲蒸馏物理分桶** | `MemoryMcpService` + `SleepRunner` | 1. 群聊请求访问 `memory/private/**`、`memory/review_pending/**` 或其他群 `public/groups/<other>.md`、`public/diary/<other>/**` 时直接拒绝；非主人私聊禁止访问任何 `public/groups/**`、`public/diary/**` 及他人印象卡<br>2. 睡眠蒸馏按 `scope_key` 独立执行且校验通过+乐观并发锁匹配后才按精确 `batchIds` 推进游标：私聊仅写 `private/<uid>/notes.md`，群聊按群分桶写 `public/groups/<gid>.md` 与 `public/diary/<gid>/<date>.md`，实现 **0% 跨群串台与 0% 私聊隐私外溢** |
| **Layer 5：外链单次 DNS 绑定、受控脚本沙箱与本地 WebUI 防护** | `CardInspector` + `ScriptSandboxRunner` + `WebUiController` (`127.0.0.1:18790`) | 1. **外链直连防 DNS Rebinding**：`CardInspector` 直连在 `http.request`/`https.request` 的 Socket `lookup` 钩子内执行唯一一次公网 IP 校验并将校验后的 IP 直接绑定到 TCP Socket，彻底消除预检与建连间的 TOCTOU 重绑定窗口<br>2. **脚本沙箱**：零外网（含 `PyAV` 只读文件流包装锁死 `libavformat` 原生网络协议与单次解码帧数上限）、环境变量脱敏、POSIX `RLIMIT_AS` (1GB) / `RLIMIT_FSIZE` (64MB) + 父进程 64MB 实时磁盘配额巡检、并发信号量、弹出式 `_main()` 零特权栈帧 + `sys._getframe` 调用源白名单、可选 `owner_only` 门禁<br>3. **WebUI & IPC**：强制仅绑定本机回环网卡，`crypto.timingSafeEqual` 校验 IPC Bearer，WebUI 强制校验 `Host`、`Origin`、`Sec-Fetch-Site`、持久化于 `data/state/webui_csrf.token` 的 `X-BotAgy-Token`（防 CSRF）及严格 CSP 响应头 |

---

## 五、工程目录全览

```text
qq-cortex/
├── config/
│   ├── config.example.toml               # 通用配置模板（本地复制为 config.toml，已加入 .gitignore）
│   └── persona/
│       ├── agent.example.md              # 通用 AI 群聊助手人设模板
│       └── attention_rules.example.md    # 本地 Qwen3.5-4B 注意力门控提示词模板
├── agent-home/                           # 启动时由 bootstrap-agent-home.ts 自动生成的受控子进程工作区（已忽略）
├── src/
│   ├── index.ts                          # 单实例锁、守护主入口与本地 IPC/WebUI HTTP 服务 (:18790)
│   ├── bootstrap-agent-home.ts           # 自动生成 agent-home 钩子、MCP 桥接脚本与 .git 发现边界
│   ├── config.ts                         # 配置加载、模型前缀硬锁、防抖热重载与示例配置回退
│   ├── db.ts                             # node:sqlite WAL 存储封装（含 heavy_task_ledger 等账本）
│   ├── browser/browser-task-manager.ts   # 后台非阻塞网页小游戏分身与跨步标签页保活管理器
│   ├── drawing/                          # image-provider 多通道生图链/原图退回检测 + draft-qa-board 2.5x 局部放大并排质检板
│   ├── drivers/                          # AgentDriver 抽象、AgySessionPool 温热进程池与 CodexDriver
│   ├── extensions/registry.ts            # 本地声明式自定义工具扩展加载器
│   ├── gate/                             # L1 HardGuard 硬门控、L2 Local4BGate (logprobs+JSON) 与群话题追踪
│   ├── guard/                            # PreToolGuard 路径牢笼与 OutboundGuard 出站护栏
│   ├── mcp/                              # router / qq-mcp / remote-mcp-probe / memory-mcp / life-mcp 同进程工具实现
│   ├── memory/                           # person-doc 原话核验/话题衰减/撤回回滚与 memory-hygiene 流水巡检
│   ├── qq/                               # OneBotClient / MediaResolver / GifMotionSheet / VoiceTranscriber / CardInspector / QqMusicService
│   ├── sandbox/script-runner.ts          # 零外网、资源配额与零特权栈帧隔离的 Python/Node 沙箱执行器
│   ├── scheduler/                        # TurnQueue / AlarmTiming / BackgroundResources / HeavyTaskManager / SleepRunner / GrokFeedSync
│   ├── security/machine-seal.ts          # 本机落盘敏感凭据 Windows DPAPI / 0600 AES-256-GCM 加密密封器
│   └── webui/                            # ActivityBus / TurnReviewStore / WebUiController / 单页前端 UI
├── extensions/                           # 自定义扩展工具插件目录
├── scripts/                              # 服务启停、离线语音/yt-dlp 安装、零明文隐私门禁与双平台 CI 模板
└── test/                                 # 43 个核心安全边界、门控、分身、撤回与投递回执对账、远程MCP探针、沙箱硬件虚拟化与智能画师质检测试套件 (242+ 用例)
```
