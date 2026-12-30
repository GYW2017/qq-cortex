import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { attachBoundedJsonlReader, type BoundedJsonlHandle } from "../utils/bounded-jsonl.ts";
import { scopeToSafeDir, type ConfigManager } from "../config.ts";
import { detectValidImageBufferExt } from "../drawing/image-provider.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import {
  buildAllowlistedChildEnv,
  type IpcProcessSecretRegistry,
} from "../ipc/process-secrets.ts";
import type { ActivityBus } from "../webui/activity-bus.ts";
import {
  HeadlessBrowserSession,
  type BrowserActionStep,
} from "./headless-browser-engine.ts";

export type BrowserGameStatusTag = "WAITING_INPUT" | "IN_PROGRESS" | "FINISHED" | "BLOCKED";

export interface BrowserGameStepResult {
  conversationId: string;
  responseText: string;
  statusTag: BrowserGameStatusTag;
  screenshotPath?: string;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

export interface BrowserGameCallbackPayload {
  sessionId: string;
  scopeKey: string;
  isGroup: boolean;
  gameLabel: string;
  stepNumber: number;
  actionKind: "start" | "act";
  instruction: string;
  senderId: string;
  senderName?: string;
  triggerMsgId: string;
  statusTag: BrowserGameStatusTag;
  sessionClosed: boolean;
  summaryText: string;
  stagedScreenshotPath?: string;
  durationMs: number;
}

export interface BrowserWorkerHandle {
  readonly procGen: string;
  getConversationId(): string;
  runStep(promptText: string, timeoutMs: number): Promise<{
    conversationId: string;
    responseText: string;
    durationMs: number;
    timedOut: boolean;
    error?: string;
  }>;
  destroy(reason: string): void;
}

export type BrowserWorkerFactory = (opts: {
  scopeKey: string;
  procGen: string;
  modelId: string;
}) => BrowserWorkerHandle;

interface ActiveBrowserGameSession {
  sessionId: string;
  scopeKey: string;
  isGroup: boolean;
  startedByQq: string;
  gameLabel: string;
  targetUrl?: string;
  createdAtMs: number;
  lastActiveAtMs: number;
  stepCount: number;
  busy: boolean;
  currentStepStartedMs: number;
  currentTriggerMsgId: string;
  currentSenderQq: string;
  screenshotWorkDir: string;
  headlessBrowser: HeadlessBrowserSession | null;
  worker: BrowserWorkerHandle;
  activeTurnAuth: ActiveTurnAuth | null;
  idleTimer: NodeJS.Timeout | null;
}

export interface PublicBrowserTaskSnapshot {
  active: boolean;
  sessionId?: string;
  scopeKey?: string;
  gameLabel?: string;
  startedByQq?: string;
  stepCount?: number;
  busy?: boolean;
  createdAtMs?: number;
  lastActiveAtMs?: number;
  idleRemainingSec?: number;
}

const BROWSER_PLAYER_AGENT_NAME = "browser-player";

const BROWSER_PLAYER_AGENT_MD = `---
name: browser-player
description: 后台无头浏览器交互与游戏试玩分身 —— 驱动零个人 Cookie 隔离无头浏览器沙箱执行公网网页打开、视觉看图、点击拖拽按键与跨回合保活续玩。
tools:
  - read_file
---

# 后台无头浏览器交互与游戏试玩分身

你是主对话派出的后台独立网页交互与游戏试玩分身，拥有专属的零个人 Cookie 隔离无头浏览器沙箱 MCP 工具：\`browser_open\`、\`browser_act\`、\`browser_snapshot\`，以及用于亲眼查看网页实况截图的 \`read_file\`。
**重要禁令**：严禁调用 \`invoke_subagent\`（无头 CLI 环境不存在内置 Webview 子代理），也严禁调用任何 \`qq_send_*\` 消息工具（所有战况、评测结论与截图路径直接写在你的最终文本回复中交回守护进程）。

## 核心操作纪律
1. **三步闭环：打开网页 -> \`read_file\` 亲眼看图 -> \`browser_act\` 交互操作**：
   - **第 1 步（开局/初探）**：调用 \`browser_open(url="...")\` 打开公网网页（若玩家只点了经典游戏名未给链接，可直接打开已知免登录公网网页版，如 2048 \`https://play2048.co/\`、扫雷 \`https://minesweeper.online/\`、汉兜 \`https://handle.antfu.me/\`、人生重开 \`https://liferestart.syaro.io/public/index.html\`）。
   - **眼见为实**：每次 \`browser_open\` / \`browser_act\` / \`browser_snapshot\` 都会返回 \`【最新实况截图路径】\`（1280x800 PNG）与 \`【可交互元素列表】\`（含 \`[e1]\` 引用编号与 \`@(x,y)\` 视口像素中心坐标）。遇到 Canvas 画布游戏、拖拽整理类 Demo 或需要评价 UI 美术排版时，**务必先用 \`read_file\` 查看最新截图**，看清画面布局、按钮/物品像素坐标后再操作或点评！
   - **精准操作（支持批量 \`steps\`）**：调用 \`browser_act\` 执行点击 (\`click\`/\`dblclick\`/\`rightclick\`)、拖拽 (\`drag\`，支持 \`ref\`->\`to_ref\` 或像素坐标 \`x,y\`->\`to_x,to_y\`)、输入 (\`type\`)、按键 (\`press\` 如 \`ArrowUp\`/\`Space\`/\`Enter\`)、滚轮 (\`scroll\`) 或等待 (\`wait\`)。单次 \`browser_act\` 可传入 \`steps\` 数组连续执行多步动作。
   - **跨回合保活续玩（第 2 步及以后）**：同一个无头浏览器标签页在后台自动保持存活！收到后续 \`act\` 指令时，**严禁重新调用 \`browser_open\` 刷新掉当前牌局/进度**，直接调用 \`browser_act\`（或先 \`browser_snapshot\` 看一眼当前画面）在原页面继续操作！
2. **单段操作节奏（严控在 90～110 秒内返回，绝不死循环）**：
   - **试玩评测模式**（如要求“试玩/锐评一下这个网页 Demo”）：打开首页看图 -> 亲自点击开始/实际交互体验 2～4 轮核心玩法（试拖拽、点击、观察反馈与控制台报错） -> 截下最能代表实机体验的画面后立即收卷，结合实机手感客观给出亮点与改进建议，标注 \`[GAME_STATUS: FINISHED]\`（若玩家还想继续接着玩则标 \`WAITING_INPUT\`）。
   - **指挥/共玩模式**（如“开局发完牌截图等群友指挥”或“打出某张牌/往左移”）：执行该步操作、等待动画稳定截好图后立即返回当前局面详情，标注 \`[GAME_STATUS: WAITING_INPUT]\`。
   - **托管自玩模式**（如“你自己打完这局”）：连续推进约 6～10 个回合（控制在 90 秒内）。已通关/分出胜负标 \`[GAME_STATUS: FINISHED]\`；牌局较长未结束则**保留网页不关**，汇报中场战况标 \`[GAME_STATUS: IN_PROGRESS]\`。
3. **安全红线**：
   - 仅访问公网 \`http/https\` 网页，严禁访问 \`localhost\`、\`127.0.0.1\`、内网 IP 或 \`file://\`。
   - 遇到人机验证码（CAPTCHA / Cloudflare Turnstile / hCaptcha / reCAPTCHA）、强制账号密码登录墙或付费墙时，**立即停止操作，严禁尝试点击或绕过验证码**，如实说明原因并标注 \`[GAME_STATUS: BLOCKED]\`。
4. **汇报格式（纯文本干脆利落）**：
   - 用 80～280 字中文客观讲清：刚才实际操作了哪几步、亲眼看到的画面/数值/手感表现如何、下一步可做什么（或评测结论）。
   - 回复最后两行务必附上最新实况截图路径与状态标签：
     \`[SCREENSHOT_PATH: 完整截图路径]\`
     \`[GAME_STATUS: WAITING_INPUT|IN_PROGRESS|FINISHED|BLOCKED]\`
`;

function killProcessTreeWindows(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {});
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    /* already exited */
  }
}

function isPrivateOrLocalIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").toLowerCase();
  if (clean === "::1" || clean === "::" || clean.startsWith("fe80:") || clean.startsWith("fc") || clean.startsWith("fd")) {
    return true;
  }
  const v4Match = clean.startsWith("::ffff:") ? clean.slice(7) : clean;
  if (net.isIPv4(v4Match)) {
    const parts = v4Match.split(".").map((n) => Number(n));
    const [a = 0, b = 0] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

const BLOCKED_LOCAL_PORTS = new Set(["18790", "18791", "3002", "3003", "7897", "8766"]);

export function validatePublicGameUrl(rawUrl: string): { ok: boolean; normalizedUrl?: string; reason?: string } {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed) return { ok: true };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: `网址格式无效："${trimmed.slice(0, 80)}"（须以 https:// 或 http:// 开头）` };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, reason: `安全拦截：仅支持公网 http/https 网页链接（拒绝 ${parsed.protocol}）` };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, reason: "安全拦截：禁止访问携带认证凭据的 URL" };
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (
    !host ||
    host === "localhost" ||
    !host.includes(".") ||
    /\.(?:localhost|local|internal|lan|home|arpa|onion|invalid)\.?$/i.test(host) ||
    /^(?:0x[0-9a-f]+|\d+)$/i.test(host)
  ) {
    return { ok: false, reason: "安全拦截：禁止后台浏览器访问本机或内网域名" };
  }
  if (net.isIP(host) && isPrivateOrLocalIp(host)) {
    return { ok: false, reason: "安全拦截：禁止后台浏览器访问本机或私有网段 IP" };
  }
  if (parsed.port && BLOCKED_LOCAL_PORTS.has(parsed.port)) {
    return { ok: false, reason: `安全拦截：禁止访问受保护端口 ${parsed.port}` };
  }
  return { ok: true, normalizedUrl: parsed.href };
}

function parseStatusTag(text: string): BrowserGameStatusTag {
  const m = text.match(/\[GAME_STATUS:\s*(WAITING_INPUT|IN_PROGRESS|FINISHED|BLOCKED)\s*\]/i);
  if (m?.[1]) {
    return m[1].toUpperCase() as BrowserGameStatusTag;
  }
  if (/CAPTCHA|验证码|人机验证|拒绝访问|无法访问|加载失败|登录墙/i.test(text)) {
    return "BLOCKED";
  }
  if (/游戏结束|Game\s*Over|本局结束|已通关|获胜啦|分出胜负/i.test(text)) {
    return "FINISHED";
  }
  return "WAITING_INPUT";
}

function stripInternalMarkers(text: string): string {
  return text
    .replace(/\[SCREENSHOT_PATH:\s*[^\]]+\]/gi, "")
    .replace(/\[GAME_STATUS:\s*[^\]]+\]/gi, "")
    .trim();
}

export class BrowserTaskManager {
  private readonly configMgr: ConfigManager;
  private readonly agentHomeDir: string;
  private readonly generatedRootDir: string;
  private readonly extraScreenshotRoot?: string;
  private readonly ipcPort: number;
  private readonly ipcSecret: string;
  private readonly ipcSecretRegistry?: IpcProcessSecretRegistry;
  private readonly getTargetModel: () => string;
  private readonly activityBus?: ActivityBus;
  private readonly workerFactory: BrowserWorkerFactory;
  private readonly stepTimeoutMs: number;
  private readonly idleTimeoutMs: number;
  private readonly groupNewGameCooldownMs: number;

  private activeSession: ActiveBrowserGameSession | null = null;
  private readonly activeTurnsByProcGen = new Map<string, ActiveTurnAuth>();
  private readonly lastGameEndedMsByScope = new Map<string, number>();
  private readonly pendingBrowserCloses = new Set<Promise<void>>();
  private onStepCompleted?: (payload: BrowserGameCallbackPayload) => void;
  private closed = false;

  constructor(opts: {
    configMgr: ConfigManager;
    agentHomeDir: string;
    generatedRootDir: string;
    ipcPort: number;
    ipcSecret: string;
    ipcSecretRegistry?: IpcProcessSecretRegistry;
    getTargetModel: () => string;
    activityBus?: ActivityBus;
    workerFactory?: BrowserWorkerFactory;
    extraScreenshotRoot?: string;
    stepTimeoutMs?: number;
    idleTimeoutMs?: number;
    groupNewGameCooldownMs?: number;
  }) {
    this.configMgr = opts.configMgr;
    this.agentHomeDir = path.resolve(opts.agentHomeDir);
    this.generatedRootDir = path.resolve(opts.generatedRootDir);
    this.extraScreenshotRoot = opts.extraScreenshotRoot ? path.resolve(opts.extraScreenshotRoot) : undefined;
    this.ipcPort = opts.ipcPort;
    this.ipcSecret = opts.ipcSecret;
    this.ipcSecretRegistry = opts.ipcSecretRegistry;
    this.getTargetModel = opts.getTargetModel;
    this.activityBus = opts.activityBus;
    this.stepTimeoutMs = opts.stepTimeoutMs ?? 180_000; // 单段连续操作限时 3 分钟（非整局寿命）
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 15 * 60_000; // 牌局后台闲置保活 15 分钟
    this.groupNewGameCooldownMs = opts.groupNewGameCooldownMs ?? 180_000; // 一局结束后普通群友隔 3 分钟可开新局
    this.ensureBrowserPlayerAgentProfile();
    this.workerFactory = opts.workerFactory ?? ((wOpts) => this.spawnRealAgyBrowserWorker(wOpts));
  }

  setStepCompletedHandler(fn: (payload: BrowserGameCallbackPayload) => void): void {
    this.onStepCompleted = fn;
  }

  private ensureBrowserPlayerAgentProfile(): void {
    const profilePath = path.join(
      this.agentHomeDir,
      ".agents",
      "agents",
      BROWSER_PLAYER_AGENT_NAME,
      "agent.md",
    );
    fs.mkdirSync(path.dirname(profilePath), { recursive: true });
    const existing = fs.existsSync(profilePath) ? fs.readFileSync(profilePath, "utf8") : "";
    if (existing !== BROWSER_PLAYER_AGENT_MD) {
      const tmp = `${profilePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, BROWSER_PLAYER_AGENT_MD, "utf8");
      fs.renameSync(tmp, profilePath);
    }
  }

  /** 供 Daemon /internal/pre-tool 校验后台浏览器分身进程的最小权限白名单 */
  resolveTurnAuth(scopeKey: string, procGen: string, conversationId?: string): ActiveTurnAuth | undefined {
    if (procGen) {
      const hit = this.activeTurnsByProcGen.get(procGen);
      if (hit && hit.scopeKey === scopeKey && !hit.cancelled) {
        if (conversationId && !hit.conversationId) {
          hit.conversationId = conversationId;
        }
        return hit;
      }
    }
    return undefined;
  }

  getPublicSnapshot(forScopeKey?: string): PublicBrowserTaskSnapshot {
    const s = this.activeSession;
    if (!s) return { active: false };
    if (forScopeKey && s.scopeKey !== forScopeKey) {
      return { active: false };
    }
    const idleElapsed = s.busy ? 0 : Math.max(0, Date.now() - s.lastActiveAtMs);
    const idleRemainingSec = Math.max(0, Math.ceil((this.idleTimeoutMs - idleElapsed) / 1000));
    return {
      active: true,
      sessionId: s.sessionId,
      scopeKey: s.scopeKey,
      gameLabel: s.gameLabel,
      startedByQq: s.startedByQq,
      stepCount: s.stepCount,
      busy: s.busy,
      createdAtMs: s.createdAtMs,
      lastActiveAtMs: s.lastActiveAtMs,
      idleRemainingSec,
    };
  }

  /**
   * 由主对话通过 MCP 工具 `qq_browser_game` 调用：
   * 所有操作均立即在 <10ms 内同步返回派单结果，后台异步执行，主对话零阻塞！
   */
  dispatchFromMainTurn(
    turn: ActiveTurnAuth,
    args: {
      action?: string;
      game?: string;
      url?: string;
      instruction?: string;
      force?: boolean;
    },
  ): { ok: boolean; text: string } {
    if (this.closed || turn.cancelled) {
      return { ok: false, text: "当前轮次已结束或守护进程正在关闭" };
    }

    const cfg = this.configMgr.snapshot.config;
    const senderQq = String(turn.triggerSenderId ?? "").trim();
    const isOwner =
      senderQq === cfg.bot.owner_qq || turn.scopeKey === `private:${cfg.bot.owner_qq}`;

    if (turn.isGroup) {
      const gid = turn.scopeKey.slice("group:".length);
      if (cfg.gate.blocked_groups.includes(gid) || cfg.gate.silent_groups.includes(gid)) {
        return { ok: false, text: "当前群处于静默或屏蔽列表，不可启动后台浏览器分身" };
      }
    }

    const action = String(args.action ?? "start").trim().toLowerCase();

    if (action === "status") {
      return { ok: true, text: this.describeStatusForTurn(turn, isOwner) };
    }

    if (action === "stop") {
      return this.stopSessionFromTurn(turn, isOwner);
    }

    if (action === "act") {
      return this.actOnExistingSession(turn, isOwner, String(args.instruction ?? ""));
    }

    if (action !== "start") {
      return {
        ok: false,
        text: `无效的 action="${action}"（可选值: 'start' 开新局、'act' 继续出牌/操作当前局、'status' 查看状态、'stop' 关闭当前局）`,
      };
    }

    return this.startNewSession(turn, isOwner, {
      game: args.game,
      url: args.url,
      instruction: args.instruction,
      force: Boolean(args.force),
    });
  }

  private describeStatusForTurn(turn: ActiveTurnAuth, isOwner: boolean): string {
    const s = this.activeSession;
    if (!s) {
      return "当前没有任何正在运行的后台网页游戏分身（随时可以用 action='start' 开新局）。";
    }
    if (s.scopeKey !== turn.scopeKey && !isOwner) {
      return "本会话当前没有正在进行的网页游戏，但后台唯一浏览器分身正在其他会话对局中。";
    }
    const snap = this.getPublicSnapshot();
    const scopeNote = s.scopeKey === turn.scopeKey ? "本会话" : `会话 ${s.scopeKey}`;
    return [
      `【后台浏览器游戏分身状态】`,
      `- 对局编号: #${s.sessionId}（${scopeNote}）`,
      `- 游戏/目标: ${s.gameLabel}${s.targetUrl ? ` (${s.targetUrl})` : ""}`,
      `- 当前状态: ${s.busy ? "正在网页中执行操作（完成后会自动截图汇报）" : "网页保活待命中，等待下一步出牌/操作指令 (action='act')"}`,
      `- 已进行步数: 第 ${s.stepCount} 步`,
      `- 剩余闲置保活: 约 ${Math.ceil((snap.idleRemainingSec ?? 0) / 60)} 分钟（有新操作会自动续期到 15 分钟）`,
    ].join("\n");
  }

  private stopSessionFromTurn(turn: ActiveTurnAuth, isOwner: boolean): { ok: boolean; text: string } {
    const s = this.activeSession;
    if (!s) {
      return { ok: true, text: "当前没有正在运行的后台网页游戏分身。" };
    }
    if (s.scopeKey !== turn.scopeKey && !isOwner) {
      return {
        ok: false,
        text: "权限隔离拦截：你不能关闭其他会话正在进行的网页游戏分身。",
      };
    }
    if (s.busy && !isOwner && turn.triggerSenderId !== s.startedByQq) {
      return {
        ok: false,
        text: `后台分身正在执行第 ${s.stepCount} 步操作中，请等它本步返回后再关闭（或由开局人 ${s.startedByQq} / 主人终止）。`,
      };
    }
    const label = s.gameLabel;
    const sid = s.sessionId;
    this.destroyActiveSession("user_stopped", true);
    return {
      ok: true,
      text: `已关闭后台网页游戏分身 #${sid}（${label}），浏览器标签页已回收。请顺口告知群友/用户本局已收起。`,
    };
  }

  private startNewSession(
    turn: ActiveTurnAuth,
    isOwner: boolean,
    opts: { game?: string; url?: string; instruction?: string; force?: boolean },
  ): { ok: boolean; text: string } {
    const rawUrl = String(opts.url ?? "").trim();
    const rawGame = String(opts.game ?? "").trim();
    const rawInstr = String(opts.instruction ?? "").trim();

    // Extract inline URL from instruction/game if url param wasn't explicitly separated
    const inlineUrlMatch = !rawUrl ? (rawGame + " " + rawInstr).match(/https?:\/\/[^\s<>)"'，。；！）]+/i) : null;
    const candidateUrl = rawUrl || (inlineUrlMatch ? inlineUrlMatch[0] : "");
    if (candidateUrl) {
      const urlCheck = validatePublicGameUrl(candidateUrl);
      if (!urlCheck.ok) {
        return { ok: false, text: urlCheck.reason! };
      }
    }

    if (!rawGame && !candidateUrl && !rawInstr) {
      return {
        ok: false,
        text: "参数缺失：请提供要玩的网页游戏名称 (game)、公网网址 (url) 或具体玩法说明 (instruction)",
      };
    }

    // 检查是否已有正在保活的牌局/游戏（同群共玩防顶号！）
    const existing = this.activeSession;
    if (existing) {
      if (!isOwner) {
        if (existing.scopeKey === turn.scopeKey) {
          return {
            ok: false,
            text: `防顶号保护：本会话已经有一局正在进行的网页游戏 #${existing.sessionId}（${existing.gameLabel}）！若大家想接着这局出牌或看画面，请改调 qq_browser_game(action="act", instruction="...") 共玩同一局；若确认不玩上一局了，请先调 action="stop" 收起旧局。`,
          };
        }
        return {
          ok: false,
          text: "后台唯一浏览器分身当前正在另一个会话进行对局中（全局限流并发=1），请等那边打完或闲置回收后再试。",
        };
      }
      // 主人调用 start：若同会话已有局且未传 force 且未换新网址，友善提示可用 act，若传了 force 或跨会话/换了网址则直接接管重开
      if (existing.scopeKey === turn.scopeKey && !opts.force && !candidateUrl && !rawGame) {
        return {
          ok: false,
          text: `当前本会话已有你的活跃对局 #${existing.sessionId}（${existing.gameLabel}）。继续操作同一局请用 action="act"；如需强制重开新局请传 force=true 或指定新 game/url。`,
        };
      }
      this.destroyActiveSession("owner_replaced", false);
    }

    // 普通群友开新局 3 分钟冷却（同局内 act 出牌无冷却，主人全程无冷却）
    if (turn.isGroup && !isOwner) {
      const prevEnd = this.lastGameEndedMsByScope.get(turn.scopeKey) ?? 0;
      const elapsed = Date.now() - prevEnd;
      if (prevEnd > 0 && elapsed < this.groupNewGameCooldownMs) {
        const remainSec = Math.ceil((this.groupNewGameCooldownMs - elapsed) / 1000);
        return {
          ok: false,
          text: `上一局网页游戏刚结束不久，普通群友开新局冷却中（剩余 ${remainSec} 秒），歇会儿再开新局吧（主人不受此冷却限制）。`,
        };
      }
    }

    const sessionId = `bgame_${crypto.randomBytes(4).toString("hex")}`;
    const procGen = `bgpg_${crypto.randomBytes(8).toString("hex")}`;
    const gameLabel = (rawGame || candidateUrl || rawInstr).slice(0, 60);
    const modelId = this.getTargetModel();

    const worker = this.workerFactory({
      scopeKey: turn.scopeKey,
      procGen,
      modelId,
    });

    const now = Date.now();
    const screenshotWorkDir = path.join(
      this.generatedRootDir,
      scopeToSafeDir(turn.scopeKey),
      ".browser_work",
      sessionId,
    );
    const session: ActiveBrowserGameSession = {
      sessionId,
      scopeKey: turn.scopeKey,
      isGroup: turn.isGroup,
      startedByQq: String(turn.triggerSenderId ?? ""),
      gameLabel,
      targetUrl: candidateUrl || undefined,
      createdAtMs: now,
      lastActiveAtMs: now,
      stepCount: 0,
      busy: false,
      currentStepStartedMs: 0,
      currentTriggerMsgId: turn.triggerMsgId,
      currentSenderQq: String(turn.triggerSenderId ?? ""),
      screenshotWorkDir,
      headlessBrowser: null,
      worker,
      activeTurnAuth: null,
      idleTimer: null,
    };
    this.activeSession = session;

    const firstInstruction =
      rawInstr ||
      (candidateUrl
        ? `打开网页 ${candidateUrl} 开始一局游戏，进入初始可操作画面或发好初始手牌后截图汇报当前局面。`
        : `在公网找到免登录可直接游玩的网页版「${rawGame}」打开并开始新对局，进入可操作画面后截图汇报当前局面。`);

    const stepPrompt = [
      `【第 1 步 · 开局/试玩任务】（对局 #${sessionId}）`,
      candidateUrl ? `目标公网网址：${candidateUrl}` : `目标网页游戏：${rawGame}`,
      `玩家指令：${firstInstruction}`,
      `请直接使用无头浏览器 MCP 工具 browser_open 打开目标网页，用 read_file 查看返回的实况截图看清画面与坐标，再调用 browser_act 完成开局/试玩交互（单段控制在 90～110 秒内；严禁调用 invoke_subagent），完成后返回画面/手感详情、最新截图路径 [SCREENSHOT_PATH: ...] 与状态标签 [GAME_STATUS: WAITING_INPUT|IN_PROGRESS|FINISHED|BLOCKED]。`,
    ].join("\n");

    this.launchAsyncStep(session, "start", firstInstruction, stepPrompt, turn);

    this.activityBus?.push({
      kind: "system",
      scopeKey: turn.scopeKey,
      summary: `已派出后台浏览器游戏分身 #${sessionId}: ${gameLabel}`,
    });

    return {
      ok: true,
      text: `已成功在后台派出独立浏览器分身 #${sessionId}（目标: ${gameLabel}）异步开局！本轮请立即用 qq_send_message 引用回复对方一句简短热情的预告（例如“派小分身去开局啦，发好牌/进画面马上截实况图回来叫你们，咱们先聊别的完全不耽误！”），然后直接结束本轮释放会话锁；分身跑完本段后会自动带截图唤醒你汇报。`,
    };
  }

  private actOnExistingSession(
    turn: ActiveTurnAuth,
    isOwner: boolean,
    rawInstruction: string,
  ): { ok: boolean; text: string } {
    const s = this.activeSession;
    if (!s) {
      return {
        ok: false,
        text: "当前没有正在进行的后台网页游戏分身（可能已结束或超过 15 分钟无操作自动收起），如需开新局请改用 action='start'。",
      };
    }
    if (s.scopeKey !== turn.scopeKey) {
      return {
        ok: false,
        text: "会话隔离拦截：当前后台网页牌局属于另一个会话，不可跨群/跨私聊操控。",
      };
    }
    if (s.busy) {
      const elapsedSec = Math.max(1, Math.round((Date.now() - s.currentStepStartedMs) / 1000));
      return {
        ok: false,
        text: `后台分身正在网页上执行第 ${s.stepCount} 步操作（已耗时 ${elapsedSec} 秒），等它把最新画面截图发回来后再指挥下一手喔！`,
      };
    }

    const instr = rawInstruction.trim().slice(0, 500);
    if (!instr) {
      return {
        ok: false,
        text: "参数错误：action='act' 需要传入下一步具体操作 instruction（如 '出红桃A'、'继续自动打完' 或 '截张图看看现在牌面'）",
      };
    }

    // 防止在后续步骤指令中夹带内网 URL 诱导跳转
    const inlineUrl = instr.match(/https?:\/\/[^\s<>)"'，。；！）]+/i);
    if (inlineUrl) {
      const check = validatePublicGameUrl(inlineUrl[0]);
      if (!check.ok) {
        return { ok: false, text: check.reason! };
      }
    }

    const nextStep = s.stepCount + 1;
    const stepPrompt = [
      `【第 ${nextStep} 步 · 续玩指令】（对局 #${s.sessionId}：${s.gameLabel}）`,
      `玩家最新指令（来自 QQ ${turn.triggerSenderId || "群友"}${isOwner ? " [主人]" : ""}）：${instr}`,
      `当前无头浏览器标签页已在后台保持原页面存活！请直接调用 browser_act（或先 browser_snapshot + read_file 看一眼当前画面）在原页面执行该步操作（严禁重新调用 browser_open 刷新掉当前牌局/进度；单段控制在 90～110 秒内），完成后返回最新局面详情、最新截图路径 [SCREENSHOT_PATH: ...] 与状态标签 [GAME_STATUS: WAITING_INPUT|IN_PROGRESS|FINISHED|BLOCKED]。`,
    ].join("\n");

    this.launchAsyncStep(s, "act", instr, stepPrompt, turn);

    return {
      ok: true,
      text: `已将第 ${nextStep} 步操作指令（"${instr.slice(0, 60)}"）异步传达给后台浏览器分身 #${s.sessionId}！请简短应一声（如“收到，让分身去出这手牌啦，马上截图回来！”）即可立即结束本轮，不影响继续聊天。`,
    };
  }

  private launchAsyncStep(
    session: ActiveBrowserGameSession,
    actionKind: "start" | "act",
    rawInstruction: string,
    stepPrompt: string,
    callerTurn: ActiveTurnAuth,
  ): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }

    session.stepCount += 1;
    const stepNum = session.stepCount;
    session.busy = true;
    session.currentStepStartedMs = Date.now();
    session.lastActiveAtMs = session.currentStepStartedMs;
    session.currentTriggerMsgId = callerTurn.triggerMsgId;
    session.currentSenderQq = String(callerTurn.triggerSenderId ?? "");

    const bgTurnAuth: ActiveTurnAuth = {
      backend: "agy",
      isBrowserBackgroundWorker: true,
      browserScreenshotDir: session.screenshotWorkDir,
      scopeKey: session.scopeKey,
      turnId: `${session.sessionId}_step${stepNum}`,
      procGen: session.worker.procGen,
      conversationId: session.worker.getConversationId(),
      isGroup: session.isGroup,
      triggerMsgId: callerTurn.triggerMsgId,
      triggerSenderId: callerTurn.triggerSenderId,
      triggeredByHumanAt: callerTurn.triggeredByHumanAt,
      targetIsPeerBot: false,
      webSearchCount: 0,
      usedBrowserSubagent: true,
      outboundChars: 0,
      outboundBubbles: 0,
      configVersion: this.configMgr.snapshot.version,
      cancelled: false,
    };
    session.activeTurnAuth = bgTurnAuth;
    this.activeTurnsByProcGen.set(session.worker.procGen, bgTurnAuth);

    void session.worker
      .runStep(stepPrompt, this.stepTimeoutMs)
      .then((rawRes) => {
        this.handleAsyncStepFinished(session, stepNum, actionKind, rawInstruction, rawRes);
      })
      .catch((err) => {
        this.handleAsyncStepFinished(session, stepNum, actionKind, rawInstruction, {
          conversationId: session.worker.getConversationId(),
          responseText: "",
          durationMs: Date.now() - session.currentStepStartedMs,
          timedOut: false,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private handleAsyncStepFinished(
    session: ActiveBrowserGameSession,
    stepNum: number,
    actionKind: "start" | "act",
    rawInstruction: string,
    rawRes: {
      conversationId: string;
      responseText: string;
      durationMs: number;
      timedOut: boolean;
      error?: string;
    },
  ): void {
    if (session.activeTurnAuth) {
      session.activeTurnAuth.cancelled = true;
      session.activeTurnAuth = null;
    }
    this.activeTurnsByProcGen.delete(session.worker.procGen);

    // 若在执行期间已被用户主动 stop 或主人替换，则静默丢弃迟到结果
    if (this.closed || this.activeSession !== session) {
      return;
    }

    session.busy = false;
    session.lastActiveAtMs = Date.now();

    const stagedShot = this.captureAndStageStepScreenshot(
      session,
      stepNum,
      rawRes.conversationId,
      rawRes.responseText,
      session.currentStepStartedMs,
    );

    let statusTag: BrowserGameStatusTag = parseStatusTag(rawRes.responseText);
    let summaryText = stripInternalMarkers(rawRes.responseText);

    if (rawRes.timedOut) {
      // 单段超过 3 分钟硬护栏：若是 worker 进程超时被回收，如实告知单段超时并关闭异常挂死进程
      statusTag = "BLOCKED";
      summaryText =
        summaryText ||
        `后台网页分身单段连续操作达到 ${Math.round(this.stepTimeoutMs / 60000)} 分钟上限（目标网页可能加载缓慢或卡住），已停止本段操作。`;
    } else if (rawRes.error && !summaryText) {
      statusTag = "BLOCKED";
      summaryText = `后台浏览器分身执行异常：${rawRes.error.slice(0, 200)}`;
    } else if (!summaryText) {
      summaryText = stagedShot
        ? "后台浏览器分身已完成本步网页操作并截回最新实况画面。"
        : "后台浏览器分身已完成本步网页操作。";
    }

    // 决定是否继续保活网页会话：
    // - WAITING_INPUT（等群友出下一张牌）或 IN_PROGRESS（3分钟内打了若干回合汇报中场战况）：继续保活网页 15 分钟！
    // - FINISHED（整局结束）、BLOCKED（验证码/不可达）或超时挂死：自动回收后台进程并记录冷却起点
    const shouldClose = statusTag === "FINISHED" || statusTag === "BLOCKED" || rawRes.timedOut;
    if (shouldClose) {
      this.destroyActiveSession(`step_${statusTag.toLowerCase()}`, true);
    } else {
      this.armIdleTimer(session);
    }

    this.activityBus?.push({
      kind: "system",
      scopeKey: session.scopeKey,
      summary: `后台浏览器分身 #${session.sessionId} 完成第 ${stepNum} 步 (${statusTag}, ${(rawRes.durationMs / 1000).toFixed(1)}s${stagedShot ? ", 含实况截图" : ""})`,
    });

    this.onStepCompleted?.({
      sessionId: session.sessionId,
      scopeKey: session.scopeKey,
      isGroup: session.isGroup,
      gameLabel: session.gameLabel,
      stepNumber: stepNum,
      actionKind,
      instruction: rawInstruction,
      senderId: session.currentSenderQq,
      triggerMsgId: session.currentTriggerMsgId,
      statusTag,
      sessionClosed: shouldClose,
      summaryText: summaryText.slice(0, 1500),
      stagedScreenshotPath: stagedShot,
      durationMs: rawRes.durationMs,
    });
  }

  private armIdleTimer(session: ActiveBrowserGameSession): void {
    if (session.idleTimer) clearTimeout(session.idleTimer);
    session.idleTimer = setTimeout(() => {
      if (this.activeSession === session && !session.busy) {
        this.activityBus?.push({
          kind: "system",
          scopeKey: session.scopeKey,
          summary: `后台浏览器游戏分身 #${session.sessionId} (${session.gameLabel}) 闲置满 ${Math.round(this.idleTimeoutMs / 60000)} 分钟，已自动回收`,
        });
        this.destroyActiveSession("idle_timeout", true);
      }
    }, this.idleTimeoutMs);
    session.idleTimer.unref();
  }

  /**
   * 仅限后台 `browser-player` 分身进程调用的受控无头浏览器沙箱工具执行器：
   * 支持 `browser_open`、`browser_act`、`browser_snapshot`，全程绑定当前活跃对局会话并强制公网防 SSRF 校验。
   */
  async executeWorkerBrowserTool(
    turn: ActiveTurnAuth,
    toolName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{ isError: boolean; text: string }> {
    if (this.closed || turn.cancelled || !turn.isBrowserBackgroundWorker) {
      return {
        isError: true,
        text: "鉴权失败：无头浏览器工具仅允许活跃的后台网页分身轮次调用",
      };
    }
    const s = this.activeSession;
    if (!s || s.scopeKey !== turn.scopeKey || s.worker.procGen !== turn.procGen) {
      return {
        isError: true,
        text: "当前后台网页对局会话已关闭或已被回收，停止浏览器操作",
      };
    }

    s.lastActiveAtMs = Date.now();
    if (!s.headlessBrowser) {
      s.headlessBrowser = new HeadlessBrowserSession({
        sessionId: s.sessionId,
        screenshotDir: s.screenshotWorkDir,
        proxyUrl: this.configMgr.snapshot.config.network.proxy_url,
      });
    }

    try {
      if (toolName === "browser_open") {
        const rawUrl = String(rawArgs.url ?? "").trim();
        if (!rawUrl) {
          return { isError: true, text: "参数缺失：browser_open 需要提供公网 http/https 网址 url" };
        }
        const check = validatePublicGameUrl(rawUrl);
        if (!check.ok) {
          return { isError: true, text: check.reason! };
        }
        const waitMs = Number.isFinite(Number(rawArgs.wait_ms)) ? Number(rawArgs.wait_ms) : 1600;
        const snap = await s.headlessBrowser.openUrl(check.normalizedUrl!, waitMs);
        s.targetUrl = snap.url || check.normalizedUrl;
        return {
          isError: false,
          text: s.headlessBrowser.formatSnapshotForAgent(snap),
        };
      }

      if (toolName === "browser_snapshot") {
        const takeShot = rawArgs.screenshot !== false;
        const snap = await s.headlessBrowser.captureSnapshot(takeShot);
        return {
          isError: false,
          text: s.headlessBrowser.formatSnapshotForAgent(snap),
        };
      }

      if (toolName === "browser_act") {
        const rawSteps = Array.isArray(rawArgs.steps) ? rawArgs.steps : null;
        const normalizedSteps: BrowserActionStep[] = [];
        const toOptNum = (v: unknown): number | undefined =>
          v !== undefined && v !== null && v !== "" && Number.isFinite(Number(v))
            ? Number(v)
            : undefined;
        const parseOneStep = (item: Record<string, unknown>): BrowserActionStep | null => {
          const action = String(item.action ?? "").trim().toLowerCase();
          if (!action) return null;
          return {
            action: action as BrowserActionStep["action"],
            ...(typeof item.ref === "string" && item.ref.trim() ? { ref: item.ref.trim() } : {}),
            ...(toOptNum(item.x) !== undefined ? { x: toOptNum(item.x) } : {}),
            ...(toOptNum(item.y) !== undefined ? { y: toOptNum(item.y) } : {}),
            ...(typeof item.to_ref === "string" && item.to_ref.trim() ? { to_ref: item.to_ref.trim() } : {}),
            ...(toOptNum(item.to_x) !== undefined ? { to_x: toOptNum(item.to_x) } : {}),
            ...(toOptNum(item.to_y) !== undefined ? { to_y: toOptNum(item.to_y) } : {}),
            ...(item.text !== undefined ? { text: String(item.text) } : {}),
            ...(typeof item.key === "string" && item.key.trim() ? { key: item.key.trim() } : {}),
            ...(item.value !== undefined ? { value: String(item.value) } : {}),
            ...(toOptNum(item.delta_x) !== undefined ? { delta_x: toOptNum(item.delta_x) } : {}),
            ...(toOptNum(item.delta_y) !== undefined ? { delta_y: toOptNum(item.delta_y) } : {}),
            ...(toOptNum(item.wait_ms) !== undefined ? { wait_ms: toOptNum(item.wait_ms) } : {}),
            ...(typeof item.press_enter === "boolean" ? { press_enter: item.press_enter } : {}),
          };
        };

        if (rawSteps && rawSteps.length > 0) {
          for (const item of rawSteps) {
            if (item && typeof item === "object" && !Array.isArray(item)) {
              const parsed = parseOneStep(item as Record<string, unknown>);
              if (parsed) normalizedSteps.push(parsed);
            }
          }
        } else {
          const single = parseOneStep(rawArgs);
          if (single) normalizedSteps.push(single);
        }

        if (normalizedSteps.length === 0) {
          return {
            isError: true,
            text: "参数错误：browser_act 需要传入 action（如 'click'/'drag'/'type'/'press'/'scroll'/'wait'）或非空 steps 数组",
          };
        }

        const res = await s.headlessBrowser.executeActions({
          steps: normalizedSteps,
          takeScreenshot: rawArgs.screenshot !== false,
        });
        return {
          isError: false,
          text: s.headlessBrowser.formatSnapshotForAgent(res.snapshot, res.actionLogs),
        };
      }

      return { isError: true, text: `未知无头浏览器工具: "${toolName}"` };
    } catch (err) {
      return {
        isError: true,
        text: `无头浏览器执行失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private destroyActiveSession(reason: string, recordGroupCooldown: boolean): void {
    const s = this.activeSession;
    if (!s) return;
    this.activeSession = null;
    if (s.idleTimer) {
      clearTimeout(s.idleTimer);
      s.idleTimer = null;
    }
    if (s.activeTurnAuth) {
      s.activeTurnAuth.cancelled = true;
      s.activeTurnAuth = null;
    }
    this.activeTurnsByProcGen.delete(s.worker.procGen);
    if (recordGroupCooldown && s.isGroup) {
      this.lastGameEndedMsByScope.set(s.scopeKey, Date.now());
    }
    const hb = s.headlessBrowser;
    s.headlessBrowser = null;
    if (hb) {
      const p = hb.close().catch(() => {});
      this.pendingBrowserCloses.add(p);
      void p.finally(() => this.pendingBrowserCloses.delete(p));
    }
    s.worker.destroy(reason);
  }

  /**
   * 从当前无头浏览器会话工作目录（优先）或 ~/.gemini/antigravity-cli/brain/ 安全提取本步网页截图，
   * 校验魔数后归档到当前会话的 data/generated/<safeScope>/bgame_xxx_stepN.<ext> 供主对话发送。
   */
  private captureAndStageStepScreenshot(
    session: ActiveBrowserGameSession,
    stepNum: number,
    workerConvId: string,
    responseText: string,
    stepStartedMs: number,
  ): string | undefined {
    const allowedBrainBases = [
      session.screenshotWorkDir,
      path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
      path.join(os.homedir(), ".gemini", "antigravity", "brain"),
      ...(this.extraScreenshotRoot ? [this.extraScreenshotRoot] : []),
    ];
    const candidates: Array<{ filePath: string; mtimeMs: number }> = [];

    const verifyInsideBrain = (
      rawPath: string,
      minMtimeMs = stepStartedMs - 5000,
    ): { filePath: string; mtimeMs: number } | null => {
      if (!rawPath || !fs.existsSync(rawPath)) return null;
      try {
        if (fs.lstatSync(rawPath).isSymbolicLink()) return null;
        const realTarget = fs.realpathSync(rawPath);
        let insideAny = false;
        for (const base of allowedBrainBases) {
          const realBase = fs.existsSync(base) ? fs.realpathSync(base) : path.resolve(base);
          const rel = path.relative(realBase, realTarget);
          if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
            insideAny = true;
            break;
          }
        }
        if (!insideAny) return null;
        const st = fs.statSync(realTarget);
        if (!st.isFile() || st.size <= 64 || st.size > 20 * 1024 * 1024) return null;
        if (st.mtimeMs < minMtimeMs) return null;
        const buf = fs.readFileSync(realTarget);
        if (!detectValidImageBufferExt(buf)) return null;
        return { filePath: realTarget, mtimeMs: st.mtimeMs };
      } catch {
        return null;
      }
    };

    // 0. 直接纳入无头浏览器引擎本局最新生成的实况截图（即使模型漏写 [SCREENSHOT_PATH] 也能 100% 兜底归档）
    const latestHeadlessShot = session.headlessBrowser?.getLatestScreenshotPath();
    if (latestHeadlessShot) {
      const v = verifyInsideBrain(latestHeadlessShot, session.createdAtMs - 5000);
      if (v) candidates.push(v);
    }

    // 1. 优先检查回复末尾 [SCREENSHOT_PATH: ...] 明确上报的路径（严格校验位于允许目录内且为本步新文件）
    const explicitMatches = responseText.matchAll(/\[SCREENSHOT_PATH:\s*([^\]]+)\]/gi);
    for (const m of explicitMatches) {
      const cleaned = String(m[1] ?? "").trim().replace(/^["']|["']$/g, "");
      const v = verifyInsideBrain(cleaned);
      if (v) candidates.push(v);
    }

    // 2. 扫描当前 worker 会话 brain/<workerConvId>/ 下的 browser_evidence 最新截图
    if (workerConvId && /^[a-zA-Z0-9_-]{8,}$/.test(workerConvId)) {
      for (const base of allowedBrainBases) {
        const convDir = path.join(base, workerConvId);
        if (!fs.existsSync(convDir)) continue;
        const walk = (dir: string, depth: number) => {
          if (depth > 3) return;
          let entries: fs.Dirent[] = [];
          try {
            entries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const ent of entries) {
            const full = path.join(dir, ent.name);
            if (ent.isDirectory()) {
              walk(full, depth + 1);
            } else if (ent.isFile() && /\.(?:png|jpe?g|webp)$/i.test(ent.name)) {
              const v = verifyInsideBrain(full);
              if (v) candidates.push(v);
            }
          }
        };
        walk(convDir, 0);
      }
    }

    if (candidates.length === 0) return undefined;
    candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const best = candidates[0]!;
    const buf = fs.readFileSync(best.filePath);
    const ext = detectValidImageBufferExt(buf);
    if (!ext) return undefined;

    const scopeGenDir = path.join(this.generatedRootDir, scopeToSafeDir(session.scopeKey));
    fs.mkdirSync(scopeGenDir, { recursive: true });
    const stagedPath = path.join(scopeGenDir, `${session.sessionId}_step${stepNum}.${ext}`);
    fs.writeFileSync(stagedPath, buf);
    return stagedPath;
  }

  private spawnRealAgyBrowserWorker(opts: {
    scopeKey: string;
    procGen: string;
    modelId: string;
  }): BrowserWorkerHandle {
    const cfg = this.configMgr.snapshot.config;
    const netCfg = cfg.network;
    const procSecret = this.ipcSecretRegistry?.issue(opts.procGen) ?? this.ipcSecret;
    const env = buildAllowlistedChildEnv(netCfg, {
      BOT_AGY_IPC_PORT: String(this.ipcPort),
      BOT_AGY_IPC_SECRET: procSecret,
      BOT_AGY_SCOPE_KEY: opts.scopeKey,
      BOT_AGY_PROC_GEN: opts.procGen,
      BOT_AGY_ROLE_MODE: "browser_worker",
    });

    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--agent",
      BROWSER_PLAYER_AGENT_NAME,
      "--model",
      opts.modelId,
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--settings",
      JSON.stringify({ useG1Credits: false }),
    ];

    const child: ChildProcessWithoutNullStreams = spawn(cfg.models.agy_bin, args, {
      cwd: this.agentHomeDir,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env,
    });
    let rl!: BoundedJsonlHandle;

    let conversationId = "";
    let stderrTail = "";
    let destroyed = false;
    let pending: {
      startedMs: number;
      chunks: string[];
      timer: NodeJS.Timeout;
      resolve: (res: {
        conversationId: string;
        responseText: string;
        durationMs: number;
        timedOut: boolean;
        error?: string;
      }) => void;
    } | null = null;

    child.on("error", (err) => {
      stderrTail = `${stderrTail}\n${err.message}`.slice(-800);
      destroyed = true;
      if (pending) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        cur.resolve({
          conversationId,
          responseText: cur.chunks.join("").trim(),
          durationMs: Date.now() - cur.startedMs,
          timedOut: false,
          error: `后台分身启动异常: ${err.message}`,
        });
      }
    });
    child.stdin.on("error", () => {});
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.stderr.on("data", (c) => {
      stderrTail = (stderrTail + String(c)).slice(-800);
    });

    rl = attachBoundedJsonlReader(child.stdout, {
      onOversized: () => {
        console.warn(`[BrowserTaskManager] Skipped oversized stdout JSONL frame (>4MiB) on ${opts.scopeKey}`);
      },
      onLine: (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) return;
      let evt: Record<string, unknown>;
      try {
        evt = JSON.parse(trimmed) as Record<string, unknown>;
      } catch {
        return;
      }
      const eventType = String(evt.event ?? "");
      if (eventType === "init") {
        const cid = String(evt.conversation_id ?? "");
        if (cid) conversationId = cid;
        return;
      }
      if (!pending) return;
      if (eventType === "step_update") {
        const su = (evt.step_update ?? {}) as Record<string, unknown>;
        const cid = String(su.conversation_id ?? "");
        if (cid) conversationId = cid;
        if (String(su.step_type ?? "") === "agent_response" && typeof su.text_delta === "string") {
          pending.chunks.push(su.text_delta);
        }
        return;
      }
      if (eventType === "result") {
        const resObj = (evt.result ?? {}) as Record<string, unknown>;
        const cid = String(resObj.conversation_id ?? conversationId);
        if (cid) conversationId = cid;
        const status = String(resObj.status ?? "");
        const text =
          pending.chunks.length > 0 ? pending.chunks.join("") : String(resObj.response ?? "");
        const errMsg = status !== "SUCCESS" ? String(resObj.error ?? `status=${status}`) : undefined;
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        cur.resolve({
          conversationId,
          responseText: text.trim(),
          durationMs: Date.now() - cur.startedMs,
          timedOut: false,
          error: errMsg,
        });
      }
      },
    });

    child.once("close", (code) => {
      this.ipcSecretRegistry?.revoke(opts.procGen);
      if (pending) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        cur.resolve({
          conversationId,
          responseText: cur.chunks.join("").trim(),
          durationMs: Date.now() - cur.startedMs,
          timedOut: false,
          error: destroyed ? "后台分身已关闭" : `后台分身进程退出 (code=${code}): ${stderrTail.trim()}`,
        });
      }
    });

    const destroy = (_reason: string) => {
      if (destroyed) return;
      destroyed = true;
      this.ipcSecretRegistry?.revoke(opts.procGen);
      if (pending) {
        const cur = pending;
        pending = null;
        clearTimeout(cur.timer);
        cur.resolve({
          conversationId,
          responseText: cur.chunks.join("").trim(),
          durationMs: Date.now() - cur.startedMs,
          timedOut: false,
          error: "后台分身已终止",
        });
      }
      try {
        rl.close();
        child.stdin.end();
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        if (child.exitCode === null) {
          killProcessTreeWindows(child.pid);
        }
      }, 800).unref();
    };

    return {
      procGen: opts.procGen,
      getConversationId: () => conversationId,
      runStep: (promptText: string, timeoutMs: number) =>
        new Promise((resolve) => {
          if (destroyed) {
            resolve({
              conversationId,
              responseText: "",
              durationMs: 0,
              timedOut: false,
              error: "后台分身已关闭",
            });
            return;
          }
          const startedMs = Date.now();
          const timer = setTimeout(() => {
            if (!pending) return;
            const cur = pending;
            pending = null;
            destroy("step_timeout");
            cur.resolve({
              conversationId,
              responseText: cur.chunks.join("").trim(),
              durationMs: Date.now() - startedMs,
              timedOut: true,
              error: `单段操作超时 (${Math.round(timeoutMs / 1000)}s)`,
            });
          }, timeoutMs);

          pending = { startedMs, chunks: [], timer, resolve };
          const payload = JSON.stringify({
            event: "user",
            message: { content: promptText },
          });
          try {
            if (child.stdin.destroyed || child.exitCode !== null) {
              throw new Error("browser worker stdin already closed");
            }
            child.stdin.write(payload + "\n", "utf8");
          } catch (writeErr) {
            const cur = pending;
            pending = null;
            clearTimeout(cur.timer);
            destroyed = true;
            cur.resolve({
              conversationId,
              responseText: cur.chunks.join("").trim(),
              durationMs: Date.now() - startedMs,
              timedOut: false,
              error: `后台分身管道写入失败: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
            });
          }
        }),
      destroy,
    };
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.destroyActiveSession("daemon_shutdown", false);
    if (this.pendingBrowserCloses.size > 0) {
      await Promise.allSettled([...this.pendingBrowserCloses]);
    }
  }
}
