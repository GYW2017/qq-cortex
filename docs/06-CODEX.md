# `qq-cortex` 双后端（`agy` / `codex`）配置与运维手册

守护进程每次运行一个主对话后端。默认使用 `agy`（Antigravity CLI 温热进程池）。选择 `codex` 后，主对话、记忆蒸馏与分身回传使用机器人独立登录的 ChatGPT / Codex 账号。本地 4B 注意力门控、OneBot v11 接入和群聊策略继续共用。

## 1. 首次登录与验证（Codex 后端）

使用**运行守护进程的操作系统用户**打开 PowerShell，确认已安装 Codex（或 PATH 中有 `codex.exe`）。在项目根目录执行以下命令完成独立账号 OAuth 授权：

```powershell
node scripts\codex-account.ts --login
```

机器人使用项目下物理隔离的 `CODEX_HOME`（`data/codex-home`，已被 `.gitignore` 忽略）和工作目录 `data/codex-work`。桌面应用已登录也需要单独授权。请勿复制个人凭据、分享授权链接或将 `data/` 下的登录文件纳入源码备份。WebUI 不接收 Codex 密钥。

后续查询账号和额度时省略 `--login`。退出码 `0` 表示可用，`2` 表示额度不足或无法确认，`1` 表示启动或登录检查失败：

```powershell
node scripts\codex-account.ts
```

**可选的真实订阅测试会消耗额度**（使用合成消息和内存数据库，不连接 QQ）：

```powershell
node scripts\verify-codex.ts
```

## 2. 配置与切换

在 [本地 WebUI](http://127.0.0.1:18790/) 的「群聊策略与配置」中选择「对话后端」。两套模型设置分别保留。

守护进程使用 Codex 时，可以为主对话、记忆蒸馏和分身回传分别选择模型和推理力度。主对话可选「跟随 Codex 默认」；记忆蒸馏和分身回传默认跟随主对话，也可单独指定（例如将「分身回传推理力度」设为 `low`）。点击「保存配置」后，下轮对话、下次记忆蒸馏和下次分身回传各自热生效。

直接编辑 `config/config.toml` 时，在 `[models]` 中设置 `backend = "codex"`，并按需配置 `[codex]` 段：

```toml
[codex]
bin = "codex"
model = ""
reasoning_effort = "medium"
sleep_model = ""
sleep_reasoning_effort = ""
followup_model = ""
followup_reasoning_effort = ""
```

- `model` 留空使用 CLI 默认模型；`sleep_model` 和 `followup_model` 分别指定记忆蒸馏、分身回传的模型，留空则沿用主对话模型。
- 推理力度可选 `low`、`medium`、`high`、`xhigh`。
- `bin` 仅接受 `codex` 或 `codex.exe`，程序自动定位安装路径。**切换后端或更改启动命令后需重启守护进程**。

完成账号检查后，可用脚本一键切换到 Codex（建议在会话空闲时执行）：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\switch-model-backend.ps1 -Backend codex
Invoke-RestMethod http://127.0.0.1:18790/health | ConvertTo-Json -Depth 5
```

检查 `backend`（运行中）和 `configuredBackend`（已保存）是否均为 `codex`，并核对 `snowlumaWsConnected`、`codex.login` 和 `codex.available`。

## 3. 额度、权限与异步分身

Codex 的 `app-server` 使用 `environments: []`，禁用动态工具和内置工具。模型只返回结构化 JSON 动作，由本地守护进程验证当前会话、动作白名单和参数后交给受控路由执行。

- **可选本机离线语音条理解**：Codex 模型不直接接收原始音频文件；若在项目目录执行 `powershell -ExecutionPolicy Bypass -File .\scripts\setup-voice.ps1` 安装离线中文 `Paraformer-zh-small` 组件（存放在已忽略的 `data/voice/` 目录，音频全程不出本机），Codex 模式下调用 `qq_prepare_media` 即可按需获取 QQ 语音条的离线转写文本。

### 异步分身
Codex 模式下，群友说「小助手，帮我搜几张小熊猫的照片」时，小助手先引用原消息说「我派分身去找图啦，好了就回你～」，群友可以继续正常聊天；分身完成后，在同一个群里自动引用原消息回图。

| 任务 | 执行方式 | 单次处理上限 |
| --- | --- | --- |
| 联网搜索 | Grok CLI 的 `web_search`（子进程超时 55 秒），保留实际检索到的来源 | 60 秒 |
| 搜图 | Openverse 公开图库，最多 3 张预览，附作者、许可和作品页 | 90 秒 |
| 生图 | Grok CLI 套餐优先（失败顺延已启用备用通道）或已启用的本机绘图引擎 | 180 秒 |
| 改图 | Grok CLI 优先（失败顺延支持改图的备用通道）或本机 SD WebUI，引用当前会话的媒体 ID | 180 秒 |

### 手动切回 `agy` 后端

两套后端的会话 ID 分表保存，消息归档和长期记忆共用：

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\switch-model-backend.ps1 -Backend agy
Invoke-RestMethod http://127.0.0.1:18790/health
```
