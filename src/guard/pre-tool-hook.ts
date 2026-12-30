import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scopeToSafeDir, type AppConfig } from "../config.ts";
import type { DrawingManager } from "../drawing/image-provider.ts";
import { parseImagePathsToolArgument } from "../drawing/public-reference-image.ts";
import type { FollowupImages, ViewedImage } from "../drivers/followup-images.ts";
import { evaluateToolPolicy } from "./tool-policy.ts";
import type { TurnTrace } from "../scheduler/turn-trace.ts";
import { HEAVY_WORKER_BLOCKED_MCP_TOOLS } from "../scheduler/heavy-task-manager.ts";

export interface ActiveTurnAuth {
  backend?: "agy" | "codex";
  /** Only the daemon may issue these capabilities. Never populated from tool arguments. */
  background?: { signal: AbortSignal; captureImage: (file: string) => void };
  taskSources?: {
    msgId: string; senderId: string; direct: boolean; humanAt: boolean;
    replyToMsgId?: string; replyToSelf?: boolean;
  }[];
  viewedImages?: ViewedImage[];
  followupImages?: FollowupImages;
  actionStarted?: boolean;
  trace?: TurnTrace;
  scopeKey: string;
  turnId: string;
  procGen: string;
  conversationId: string;
  isGroup: boolean;
  triggerMsgId: string;
  triggerSenderId?: string;
  /** 本轮混入了非主人消息（初始批次含非主人或运行中非主人插话）：按最低权限原则锁定，禁止任何中途插话提权 */
  mixedNonOwner?: boolean;
  quotaMode?: "normal" | "stepdown" | "emergency";
  lastGeneratedPrompt?: string;
  lastReferenceImagePaths?: string[];
  /** 本轮已通过 qq_prepare_media / qq_prepare_avatar / qq_fetch_reference_image 物化就绪的参考图绝对路径 */
  preparedReferencePaths?: string[];
  /** 本轮是否已实际调用过生图引擎 (generate_image / qq_draw_fallback) */
  sawDrawGeneratorCall?: boolean;
  unlockedBuiltinFallback?: boolean;
  /** 用户原话或分身任务单明确点名直接使用内置大香蕉 (generate_image) / 跳过 Grok */
  explicitBuiltinDraw?: boolean;
  /** 按任务难度（多图异构融合/局部不对称特征/精确文字/返工纠偏）自动升级解锁内置大香蕉 */
  smartEscalatedDraw?: boolean;
  /** 当前轮次属于生图返工纠偏局（用户反馈画错/画反/位置偏移/串色要求重修） */
  isDrawReworkTurn?: boolean;
  /** 本轮已由 Grok 产出的草稿次数（>=1 时若质检未达标重画，自动解锁内置大香蕉） */
  grokDraftCount?: number;
  /** 本地草稿绝对路径 -> 实际生图通道标识（如 fallback:grok_cli_direct） */
  draftProviderByPath?: Record<string, string>;
  /** 本轮已通过 read_file 或局部质检板查看核验过的图片绝对路径 */
  inspectedImagePaths?: string[];
  /** qa_board_*.jpg 绝对路径 -> 对应的原始待检草稿绝对路径 */
  qaBoardToDraftPath?: Record<string, string>;
  /** 由防盲发保护自动转为草稿、尚未经视觉放大质检核验的待检图片绝对路径 */
  uninspectedAutoDraftPaths?: string[];
  failedFallbackIds?: string[];
  triggeredByHumanAt: boolean;
  targetIsPeerBot: boolean;
  webSearchCount: number;
  xSearchCount?: number;
  scriptRunCount?: number;
  sentPrivateFileKeys?: string[];
  isBrowserBackgroundWorker?: boolean;
  /** 仅由守护进程为活跃后台浏览器分身注入的会话专属截图目录白名单（绝不从外部入参读取） */
  browserScreenshotDir?: string;
  isHeavyBackgroundWorker?: boolean;
  heavyBudgetCheck?: (toolName: string) => { block: boolean; reason?: string };
  heavySoftNotice?: () => string;
  heavyOnMcpTool?: (toolName: string) => void;
  heavyOnMcpToolResult?: (toolName: string, isError: boolean) => void;
  sentBrowserScreenshot?: boolean;
  usedBrowserSubagent: boolean;
  /** 人类直达派活轮次：调用耗时干活工具前必须先向发起人发送接单通知 */
  requireUpfrontTaskAck?: boolean;
  /** 当前守护进程已挂载后台重活分身模块：主会话遇到超大动图、多图连读或切帧脚本时强制引导派分身 */
  hasHeavyTaskManager?: boolean;
  heavyMediaIds?: string[];
  foregroundMediaReadCount?: number;
  taskAckInitiated?: boolean;
  upfrontAckChars?: number;
  ranForegroundTaskTool?: boolean;
  reattachQuoteOnResult?: boolean;
  pendingTaskResultAfterAck?: boolean;
  /** 仅主聊天轮次 (TurnQueue.runChat) 为 true；重活回调/网页回调/闹钟轮次不设为 true，不接收 PreInvocation 插话注入 */
  isMainChatTurn?: boolean;
  /** 本轮被协议端明确拒绝 (definitiveReject) 或经漫游核实确未进群的出站尝试次数，用于推进下一条幂等序号且不占用成功气泡配额 */
  outboundFailedAttempts?: number;
  /** 本轮经漫游核实属于 QQ 群聊静默风控吞包的累计次数（用于限制单轮最多改写补发 2 次，防死循环） */
  outboundSilentDropRetries?: number;
  /** 本轮连续触发静默吞包已耗尽单轮补发配额 */
  outboundSilentDropQuotaExhausted?: boolean;
  /** 本轮已确证被群聊风控静默吞包的归一化原文列表（拦截模型一字不改原样重发） */
  silentDroppedNormalizedTexts?: string[];
  /** 本轮已提取待补领的分身任务 ID 列表（一旦本轮成功发出消息或合并转发，自动核销并擦除加密暂存） */
  claimedHeavyReportTaskIds?: string[];
  pokeAttempts?: number;
  outboundChars: number;
  outboundBubbles: number;
  configVersion: number;
  cancelled: boolean;
}

export interface PreToolHookInput {
  conversationId?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

export interface PreToolHookDecision {
  decision: "allow" | "deny";
  reason?: string;
}

const PASSIVE_AUX_TOOLS = new Set([
  "finish",
  "send_message",
  "manage_inbox",
  "update_focus",
]);

const FILE_READ_TOOLS = new Set(["read_file", "view_file"]);
const WEB_SEARCH_TOOLS = new Set(["search_web", "read_url_content"]);
const ALLOWED_MCP_SERVERS = new Set(["bot-agy", "bot-agy-core_bot-agy"]);
export const BROWSER_WORKER_MCP_TOOLS = new Set([
  "browser_open",
  "browser_act",
  "browser_snapshot",
]);
const ALLOWED_DIRECT_MCP_PREFIXES = [
  "mcp_bot-agy-core_bot-agy_",
  "mcp_bot-agy_",
  "bot-agy-core_bot-agy:",
  "bot-agy-core_bot-agy_",
  "bot-agy:",
  "bot-agy_",
];

function classifyMcpToolName(
  toolName: string,
  isCustomTool?: (subToolName: string) => boolean,
):
  | { kind: "wrapper" }
  | { kind: "direct"; subToolName: string }
  | { kind: "foreign_mcp" }
  | { kind: "none" } {
  if (toolName === "call_mcp_tool") {
    return { kind: "wrapper" };
  }
  for (const prefix of ALLOWED_DIRECT_MCP_PREFIXES) {
    if (toolName.startsWith(prefix) && toolName.length > prefix.length) {
      return { kind: "direct", subToolName: toolName.slice(prefix.length) };
    }
  }
  if (toolName.startsWith("mcp_") || toolName.includes(":")) {
    return { kind: "foreign_mcp" };
  }
  if (
    /^(?:qq|memory|life|sandbox|ext|whaletown)_[a-zA-Z0-9_]+$/.test(toolName) ||
    BROWSER_WORKER_MCP_TOOLS.has(toolName) ||
    Boolean(isCustomTool?.(toolName))
  ) {
    return { kind: "direct", subToolName: toolName };
  }
  return { kind: "none" };
}

function normalizeMcpSubArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return {};
      }
    }
    return {};
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

/** 主会话耗时任务工具：当 requireUpfrontTaskAck 开启且本轮尚未开口时，调用前必须先向任务发起人报一声收到 */
export const FOREGROUND_TASK_TOOLS = new Set([
  "search_web",
  "read_url_content",
  "generate_image",
  "invoke_subagent",
  "browser_subagent",
  "qq_search_x",
  "qq_searxng_search",
  "qq_draw_fallback",
  "qq_draw_local",
  "sandbox_run_script",
  "qq_inspect_card",
  "qq_fetch_history",
  "qq_cross_group_digest",
  "qq_read_forward",
  "qq_prepare_music_card",
  "qq_search_music",
  "qq_probe_mcp",
  "whaletown_action",
]);

export function extractBareMcpToolName(rawName: string): string {
  const s = String(rawName ?? "").trim();
  const m = s.match(/(?:^|[_:])((?:qq|sandbox|memory|life|whaletown)_[a-zA-Z0-9_]+|browser_(?:open|act|snapshot))$/);
  return m ? m[1]! : s;
}

const DIRECT_BUILTIN_DRAW_RE =
  /(?:大香蕉|nano\s*[-_]?\s*banana|内置\s*(?:生图|画图|绘图|改图|generate_image)|反重力\s*(?:内置\s*)?(?:生图|画图|绘图|改图)|直[接调]\s*(?:用\s*)?generate_image|(?:不用|别用|不要用|跳过|绕过|禁[用止])\s*(?:grok|qq_draw_fallback))/iu;

/** 识别用户原话或分身任务单是否明确点名要求直调内置大香蕉 (generate_image) 而跳过 Grok */
export function prefersDirectBuiltinDraw(text: string): boolean {
  return DIRECT_BUILTIN_DRAW_RE.test(String(text ?? ""));
}

const IMAGE_MEDIA_ID_RE = /^(?:img|gen|avt|stk|img_draft)_[a-zA-Z0-9_-]+$/i;

export function isImageLikeMediaId(mediaId: string): boolean {
  return IMAGE_MEDIA_ID_RE.test(String(mediaId ?? "").trim());
}

const DRAW_OR_EDIT_INTENT_RE =
  /(?:画(?:一?[张幅个只条]?|出|图|成|上|好)|绘(?:制|图|画)|生图|出图|改图|修图|[pP]图|重画|返工|融[合图]|合[成图]|换(?:个|成)?(?:画风|背景|衣服|姿势|表情|颜色)|加(?:一?[个顶只双对条根]|上)|贴上|涂上|配图|\b(?:draw|paint|illustrate|render|img2img|inpaint|redraw|edit\s+(?:the\s+|this\s+)?image|generate\s+an?\s+image)\b)/iu;

export function isDrawOrEditIntent(text: string): boolean {
  return DRAW_OR_EDIT_INTENT_RE.test(String(text ?? ""));
}

const DRAW_REWORK_RE =
  /(?:画(?:错|反|歪|偏|崩|漏|多|少|劈|糊)|又(?:画错|错了|反了|不对)|还是(?:不对|错了|反了|双|两个都)|左右(?:反了|颠倒|搞反|弄反|互换|对调)|搞反了|弄反了|位置(?:不对|错了|偏了)|(?:角|耳朵?|眼睛?|字|手).{0,10}(?:反了|错了|不对|歪了)|(?:长在|贴在|粘在|画在|跑到).{0,8}(?:脑门|额头|眉心)|(?:串色|串台|染上)|(?:两只|两个|两边|双)(?:角|眼|瞳|耳|狼|龙|人).{0,8}都(?:是|成了|变成|发光|菱形)|重画|重新画|返工|再画一版|修一下(?:刚才|上一?张)|改一下(?:刚才|上一?张)|上一?张.{0,10}(?:不对|错了|反了)|(?:字|数字|502).{0,8}(?:写错|拼错|写成|成了\s*50[zZ])|\b(?:wrong\s+(?:side|position|horn|eye|pupil|hand|text|spelling)|left\s+and\s+right\s+(?:swapped|reversed|flipped)|horns?\s+on\s+(?:the\s+)?forehead|rework|redraw)\b)/iu;

/** 识别用户或分身任务单是否处于“生图翻车后的返工纠偏局” */
export function isDrawReworkRequest(text: string): boolean {
  return DRAW_REWORK_RE.test(String(text ?? ""));
}

const PRECISION_ASYMMETRIC_ZH_RE =
  /(?:左(?:边|侧|眼|瞳|角|耳|手|翼|狼|龙|狗|猫|人|角色)[\s\S]{0,48}右(?:边|侧|眼|瞳|角|耳|手|翼|狼|龙|狗|猫|人|角色)|右(?:边|侧|眼|瞳|角|耳|手|翼|狼|龙|狗|猫|人|角色)[\s\S]{0,48}左(?:边|侧|眼|瞳|角|耳|手|翼|狼|龙|狗|猫|人|角色)|一(?:只|根|侧|边)(?:角|眼|瞳|耳|翼|手)?[\s\S]{0,36}另一(?:只|根|侧|边)|一(?:白|黑|正常|完好|普通)[\s\S]{0,20}一(?:霓虹|发光|断|碎|菱形|异色)|(?:断掉?|折断|粘住?|修补)(?:了|的)?(?:自己)?(?:其中)?一(?:只|根|侧)角|(?:只有|仅|唯独|单侧|其中一(?:只|根|侧|个))(?:左|右|前|后|另一)?(?:边|侧|那只|那个)?[\s\S]{0,16}(?:角|眼|瞳|菱形|发光|断|碎|狼|龙|狗|猫|人|角色))/iu;

const PRECISION_MULTI_REF_ROLE_RE =
  /(?:(?:图\s*[1一]|第一张图?|参考图?\s*1)[\s\S]{0,90}(?:图\s*[2二]|第二张图?|参考图?\s*2)|\b(?:image|reference|ref)\s*#?1\b[\s\S]{0,140}\b(?:image|reference|ref)\s*#?2\b)/iu;

const PRECISION_ASYMMETRIC_EN_RE =
  /(?:\bviewer'?s\s+left\b[\s\S]{0,200}\bviewer'?s\s+right\b|\bviewer'?s\s+right\b[\s\S]{0,200}\bviewer'?s\s+left\b|\bonly\s+(?:the\s+)?(?:viewer'?s\s+)?(?:left|right|one)\s+(?:wolf|dragon|dog|cat|character|subject|figure|horn|eye|pupil|ear|wing|hand)\b|\bone\s+(?:intact|unbroken|broken|severed|normal|glowing|matte\s+white|white|neon)\s+(?:horn|eye|pupil|ear|wing)\b[\s\S]{0,120}\b(?:other|second)\s+(?:horn|eye|pupil|ear|wing)?\b|\bleft\s+(?:wolf|dragon|character|subject|horn|eye)\b[\s\S]{0,120}\bright\s+(?:wolf|dragon|character|subject|horn|eye)\b)/iu;

const PRECISION_EXACT_TEXT_RE =
  /(?:(?:写着|印着|标着|写上|印上|刻着|字样|标签|瓶身|包装|牌子|招牌|屏幕显示)[\s:："'“”]{0,8}[0-9A-Za-z\u4e00-\u9fa5]{2,16}|\b502\b[\s\S]{0,12}(?:胶|瓶|水|glue)|(?:胶水|胶瓶)[\s\S]{0,12}\b502\b|\b(?:exact\s+text|printed\s+text|clear\s+text|legible\s+text|label\s+reading|text\s+reading|reads\s+["'][A-Za-z0-9]{2,16}["']|spelled\s+["'][A-Za-z0-9]{2,16}["'])\b)/iu;

/**
 * 识别 Grok 极易产生对称特征传染或文字畸变的高难控制信号：
 * ① 左右不对称 / 单侧特征隔离（如“左狼普通眼右狼菱形眼”“一只白角完好另一只断角粘502”）；
 * ② 多图异构角色分工（“图1构图 + 图2左角色 + 图3右角色”）；
 * ③ 图中精确文字/数字标牌（如“502 胶水瓶文字”）。
 */
export function hasPrecisionDrawSignal(text: string): boolean {
  const s = String(text ?? "");
  if (!s) return false;
  return (
    PRECISION_ASYMMETRIC_ZH_RE.test(s) ||
    PRECISION_MULTI_REF_ROLE_RE.test(s) ||
    PRECISION_ASYMMETRIC_EN_RE.test(s) ||
    PRECISION_EXACT_TEXT_RE.test(s)
  );
}

export interface SmartDrawPolicyResult {
  isComplexDraw: boolean;
  shouldEscalateBuiltin: boolean;
  isRework: boolean;
  reasons: string[];
}

export function evaluateSmartDrawPolicy(opts: {
  text: string;
  imageRefCount?: number;
  referencedBuiltinGen?: boolean;
  recentScopeProvider?: string;
}): SmartDrawPolicyResult {
  const text = String(opts.text ?? "");
  const refCount = Math.max(0, Math.floor(opts.imageRefCount ?? 0));
  const reasons: string[] = [];

  const isRework = isDrawReworkRequest(text);
  const hasPrecision = hasPrecisionDrawSignal(text);
  const drawIntent = isDrawOrEditIntent(text) || isRework || hasPrecision;

  if (refCount >= 2 && drawIntent) {
    reasons.push(`multi_ref(${refCount})`);
  }
  if (isRework) {
    reasons.push("rework_correction");
  }
  if (hasPrecision) {
    reasons.push("precision_asymmetric_or_text");
  }
  if (opts.referencedBuiltinGen && drawIntent) {
    reasons.push("inherit_referenced_builtin_gen");
  } else if (isRework && opts.recentScopeProvider === "agy_builtin") {
    reasons.push("inherit_recent_scope_builtin");
  }

  const shouldEscalateBuiltin = reasons.length > 0;
  const isComplexDraw = shouldEscalateBuiltin;
  return {
    isComplexDraw,
    shouldEscalateBuiltin,
    isRework,
    reasons,
  };
}

export function checkAndNoteUpfrontTaskAck(
  turn: ActiveTurnAuth,
  toolName: string,
  args: Record<string, unknown>,
  config: AppConfig,
): { block: boolean; reason?: string } {
  if (
    turn.isHeavyBackgroundWorker ||
    turn.isBrowserBackgroundWorker ||
    turn.background ||
    turn.targetIsPeerBot
  ) {
    return { block: false };
  }
  const bare = extractBareMcpToolName(toolName);
  if (bare === "qq_send_message" || bare === "qq_send_forward") {
    const hasText =
      (typeof args.text === "string" && args.text.trim().length > 0) ||
      (typeof args.message === "string" && args.message.trim().length > 0) ||
      (Array.isArray(args.segments) && args.segments.some((x) => String(x ?? "").trim().length > 0)) ||
      (Array.isArray(args.nodes) && args.nodes.length > 0);
    if (hasText) {
      turn.taskAckInitiated = true;
    }
    return { block: false };
  }
  if (bare === "qq_dispatch_task") {
    if (typeof args.ack_text === "string" && args.ack_text.trim().length > 0) {
      turn.taskAckInitiated = true;
    }
    return { block: false };
  }
  if (!FOREGROUND_TASK_TOOLS.has(bare)) {
    return { block: false };
  }

  const canSendTwoBubbles = !turn.isGroup || config.limits.group_max_bubbles >= 2;
  if (
    turn.requireUpfrontTaskAck &&
    canSendTwoBubbles &&
    turn.outboundBubbles === 0 &&
    !turn.taskAckInitiated
  ) {
    return {
      block: true,
      reason:
        "【先报信再干活】收到任务后，就算不派后台分身、由主会话直接处理，也必须先和任务发起人说一声收到任务去处理啦！请先调用 qq_send_message 发送一句简短自然的接单通知（可将 qq_send_message 放在第 1 个工具调用，与本工具在同一轮并行发出；若属耗时重活也可改调 qq_dispatch_task 并填 ack_text），再执行查询、生图、脚本或卡片解析。",
    };
  }

  turn.ranForegroundTaskTool = true;
  if (turn.outboundBubbles > 0 || turn.taskAckInitiated) {
    turn.reattachQuoteOnResult = true;
    turn.pendingTaskResultAfterAck = true;
  }
  return { block: false };
}

export function isAuthorizedForOwnerPrivateOnly(
  turn: ActiveTurnAuth | undefined,
  config: AppConfig,
  toolLabel: string,
): { allowed: boolean; reason?: string } {
  if (!turn || turn.cancelled) {
    return {
      allowed: false,
      reason: "当前轮次已结束、超时或授权已吊销（fail-closed）",
    };
  }
  const ownerQq = String(config.bot.owner_qq ?? "").trim();
  if (!ownerQq || !/^\d{4,20}$/.test(ownerQq)) {
    return {
      allowed: false,
      reason: `权限隔离拦截：未配置合法的 owner_qq，${toolLabel} 已拒绝访问`,
    };
  }
  const expectedScope = `private:${ownerQq}`;
  if (
    turn.isGroup ||
    turn.scopeKey !== expectedScope ||
    (turn.triggerSenderId && turn.triggerSenderId !== ownerQq)
  ) {
    return {
      allowed: false,
      reason: `权限隔离拦截：${toolLabel} 仅对配置中的主人 (QQ ${ownerQq}) 私聊会话开放，群聊与其他用户严禁调用`,
    };
  }
  return { allowed: true };
}

export function isAuthorizedForCrossGroupDigest(
  turn: ActiveTurnAuth | undefined,
  config: AppConfig,
): { allowed: boolean; reason?: string } {
  return isAuthorizedForOwnerPrivateOnly(
    turn,
    config,
    "只读跨群汇总工具 (qq_cross_group_digest)",
  );
}

const OWNER_PRIVATE_ONLY_MCP_TOOLS: Record<string, string> = {
  qq_cross_group_digest: "只读跨群汇总工具 (qq_cross_group_digest)",
  qq_list_social_requests: "社交申请列表工具 (qq_list_social_requests)",
  qq_handle_social_request: "社交申请审批工具 (qq_handle_social_request)",
  qq_probe_mcp: "远程 MCP 在线联调探针工具 (qq_probe_mcp)",
};

const PRIVATE_CHAT_ONLY_MCP_TOOLS: Record<string, string> = {
  qq_prepare_file: "私聊收件读取工具 (qq_prepare_file)",
  qq_send_private_file: "私聊文件发回工具 (qq_send_private_file)",
};

export class PreToolGuard {
  private readonly agentHomeDir: string;
  private readonly drawingMgr?: DrawingManager;
  private isOwnerOnlyCustomTool?: (subToolName: string) => boolean;
  /** group:<gid> -> last browser subagent timestamp ms */
  private readonly browserToolLastUsedMs = new Map<string, number>();

  constructor(agentHomeDir: string, drawingMgr?: DrawingManager) {
    this.agentHomeDir = path.resolve(agentHomeDir);
    this.drawingMgr = drawingMgr;
  }

  setOwnerOnlyToolPredicate(fn: ((subToolName: string) => boolean) | undefined): void {
    this.isOwnerOnlyCustomTool = fn;
  }

  private isPathInsideAllowedRoots(rawPath: string, allowedRoots: string[]): boolean {
    try {
      const candidate = path.isAbsolute(rawPath)
        ? path.resolve(rawPath)
        : path.resolve(this.agentHomeDir, rawPath);
      if (!fs.existsSync(candidate)) return false;
      const resolvedTarget = fs.realpathSync(candidate);

      for (const root of allowedRoots) {
        const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
        const rel = path.relative(realRoot, resolvedTarget);
        if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          return true;
        }
      }
      return false;
    } catch {
      return false;
    }
  }

  evaluate(
    turn: ActiveTurnAuth | undefined,
    input: PreToolHookInput,
    config: AppConfig,
  ): PreToolHookDecision {
    if (!turn || turn.cancelled) {
      return {
        decision: "deny",
        reason: "当前轮次已结束、超时或授权已吊销（fail-closed）",
      };
    }

    const toolName = String(input.toolCall?.name ?? "").trim();
    const args = input.toolCall?.args ?? {};
    if (!toolName) {
      return { decision: "deny", reason: "缺少工具名称" };
    }

    // 0. 后台独立网页游戏分身进程最小权限白名单：仅允许调用专属无头浏览器 MCP 工具 (browser_open/act/snapshot) 与读取其自身截图证据目录，严禁直接发 QQ 或调外部命令
    if (turn.isBrowserBackgroundWorker) {
      const bgMcpKind = classifyMcpToolName(toolName, this.isOwnerOnlyCustomTool);
      if (bgMcpKind.kind === "foreign_mcp") {
        return {
          decision: "deny",
          reason: `后台网页分身安全拦截：禁止调用外部 MCP 服务工具 "${toolName}"`,
        };
      }
      if (bgMcpKind.kind === "wrapper" || bgMcpKind.kind === "direct") {
        if (bgMcpKind.kind === "wrapper") {
          const serverName = String(args.ServerName ?? args.serverName ?? "").trim();
          if (serverName && !ALLOWED_MCP_SERVERS.has(serverName)) {
            return {
              decision: "deny",
              reason: `后台网页分身安全拦截：禁止调用外部 MCP 服务 "${serverName}"`,
            };
          }
        }
        const subToolName =
          bgMcpKind.kind === "wrapper"
            ? String(args.ToolName ?? args.toolName ?? args.name ?? "").trim()
            : bgMcpKind.subToolName;
        const bareSub = extractBareMcpToolName(subToolName);
        if (BROWSER_WORKER_MCP_TOOLS.has(bareSub)) {
          turn.usedBrowserSubagent = true;
          return { decision: "allow" };
        }
        return {
          decision: "deny",
          reason: `后台网页分身最小权限拦截：仅允许调用 browser_open / browser_act / browser_snapshot（拒绝 "${subToolName || toolName}"）`,
        };
      }
      if (toolName === "invoke_subagent" || toolName === "browser_subagent") {
        if (toolName === "invoke_subagent") {
          const subType = String(args.TypeName ?? args.typeName ?? "").trim();
          if (subType !== "browser") {
            return {
              decision: "deny",
              reason: `后台网页分身安全拦截：仅允许调用 browser 子代理（拒绝 "${subType}"）`,
            };
          }
        }
        turn.usedBrowserSubagent = true;
        return { decision: "allow" };
      }
      if (PASSIVE_AUX_TOOLS.has(toolName)) {
        return { decision: "allow" };
      }
      if (FILE_READ_TOOLS.has(toolName)) {
        const rawPath = String(
          args.AbsolutePath ?? args.Path ?? args.path ?? args.file_path ?? "",
        ).trim();
        const scopeGeneratedBrowserRoot = this.drawingMgr
          ? path.resolve(this.drawingMgr.generatedRootDir, scopeToSafeDir(turn.scopeKey), ".browser_work")
          : path.resolve(this.agentHomeDir, "..", "data", "generated", scopeToSafeDir(turn.scopeKey), ".browser_work");
        const allowedBrowserReadRoots = [
          scopeGeneratedBrowserRoot,
          ...(turn.browserScreenshotDir ? [path.resolve(turn.browserScreenshotDir)] : []),
          path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
          path.join(os.homedir(), ".gemini", "antigravity", "brain"),
          path.join(os.homedir(), ".gemini", "antigravity-cli", "mcp", "bot-agy-core_bot-agy"),
          path.join(os.homedir(), ".gemini", "antigravity-cli", "mcp", "bot-agy"),
        ];
        if (rawPath && this.isPathInsideAllowedRoots(rawPath, allowedBrowserReadRoots)) {
          return { decision: "allow" };
        }
        return {
          decision: "deny",
          reason: "后台网页分身安全拦截：read_file 仅允许读取当前对局专属无头浏览器截图目录",
        };
      }
      return {
        decision: "deny",
        reason: `后台网页分身最小权限拦截：禁止调用 "${toolName}"（请仅将战况与截图路径在最终回复文本中返回给守护进程）`,
      };
    }

    // 1. 受控 MCP 调用：仅允许调用本守护进程的 bot-agy / bot-agy-core_bot-agy MCP 服务（同时兼容 call_mcp_tool 惰性包装与跨重启恢复会话后的 mcp_bot-agy-core_bot-agy_* 直连命名）
    const mcpKind = classifyMcpToolName(toolName, this.isOwnerOnlyCustomTool);
    if (mcpKind.kind === "foreign_mcp") {
      return {
        decision: "deny",
        reason: `安全边界拦截：禁止调用外部 MCP 服务工具 "${toolName}"`,
      };
    }
    if (mcpKind.kind === "wrapper" || mcpKind.kind === "direct") {
      if (mcpKind.kind === "wrapper") {
        const serverName = String(args.ServerName ?? args.serverName ?? "").trim();
        if (serverName && !ALLOWED_MCP_SERVERS.has(serverName)) {
          return {
            decision: "deny",
            reason: `安全边界拦截：禁止调用外部 MCP 服务 "${serverName}"`,
          };
        }
      }
      const subToolName =
        mcpKind.kind === "wrapper"
          ? String(args.ToolName ?? args.toolName ?? args.name ?? "").trim()
          : mcpKind.subToolName;
      if (!subToolName) {
        return {
          decision: "deny",
          reason: "MCP 调用缺少目标子工具名 ToolName",
        };
      }
      const bareSub = extractBareMcpToolName(subToolName);
      if (BROWSER_WORKER_MCP_TOOLS.has(bareSub)) {
        return {
          decision: "deny",
          reason: "安全隔离拦截：browser_open / browser_act / browser_snapshot 仅限后台网页分身进程调用，主会话请调用 qq_browser_game",
        };
      }
      if (turn.isHeavyBackgroundWorker) {
        if (HEAVY_WORKER_BLOCKED_MCP_TOOLS.has(subToolName) || HEAVY_WORKER_BLOCKED_MCP_TOOLS.has(bareSub)) {
          return {
            decision: "deny",
            reason: `后台重活分身隔离拦截：禁止直接调用 "${subToolName}"，请将所有分析结论写在最终回复文本中交由主会话汇报`,
          };
        }
        const budget = turn.heavyBudgetCheck?.(bareSub || subToolName);
        if (budget?.block) {
          return { decision: "deny", reason: budget.reason! };
        }
      } else if (bareSub === "qq_fetch_reference_image" || subToolName === "qq_fetch_reference_image") {
        return {
          decision: "deny",
          reason:
            "安全隔离拦截：qq_fetch_reference_image 仅对后台重活/画师分身开放，需联网找参考图作画时请调用 qq_dispatch_task 派后台分身处理",
        };
      }
      const matchedOwnerKey = Object.keys(OWNER_PRIVATE_ONLY_MCP_TOOLS).find(
        (k) => subToolName === k || subToolName.endsWith(`_${k}`) || subToolName.endsWith(`:${k}`),
      );
      if (matchedOwnerKey) {
        const auth = isAuthorizedForOwnerPrivateOnly(
          turn,
          config,
          OWNER_PRIVATE_ONLY_MCP_TOOLS[matchedOwnerKey]!,
        );
        if (!auth.allowed) {
          return { decision: "deny", reason: auth.reason! };
        }
      }
      const matchedPrivateKey = Object.keys(PRIVATE_CHAT_ONLY_MCP_TOOLS).find(
        (k) => subToolName === k || subToolName.endsWith(`_${k}`) || subToolName.endsWith(`:${k}`),
      );
      if (matchedPrivateKey && (turn.isGroup || !turn.scopeKey.startsWith("private:"))) {
        return {
          decision: "deny",
          reason: `安全隔离拦截：${PRIVATE_CHAT_ONLY_MCP_TOOLS[matchedPrivateKey]} 仅在私聊会话中开放，群聊禁止调用`,
        };
      }
      if (
        !matchedOwnerKey &&
        (this.isOwnerOnlyCustomTool?.(subToolName) || this.isOwnerOnlyCustomTool?.(toolName))
      ) {
        const auth = isAuthorizedForOwnerPrivateOnly(
          turn,
          config,
          `受限扩展工具 (${subToolName})`,
        );
        if (!auth.allowed) {
          return { decision: "deny", reason: auth.reason! };
        }
      }
      if (bareSub === "whaletown_action" || subToolName === "whaletown_action") {
        const ownerQq = String(config.bot.owner_qq ?? "").trim();
        if (!ownerQq || turn.mixedNonOwner || turn.triggerSenderId !== ownerQq) {
          return {
            decision: "deny",
            reason:
              "权限隔离拦截：鲸鲸小镇经营操作与策略修改 (whaletown_action) 仅限主人在纯主人轮次调用；只读查看小镇近况或论坛趣闻请调用 whaletown_status",
          };
        }
      }
      const policyCheck = evaluateToolPolicy(config, turn.scopeKey, subToolName);
      if (!policyCheck.allowed) {
        return { decision: "deny", reason: policyCheck.reason! };
      }
      const subArgs =
        mcpKind.kind === "wrapper"
          ? normalizeMcpSubArgs(args.Arguments ?? args.arguments ?? args.args ?? {})
          : normalizeMcpSubArgs(args);
      const ackGate = checkAndNoteUpfrontTaskAck(turn, subToolName, subArgs, config);
      if (ackGate.block) {
        return { decision: "deny", reason: ackGate.reason! };
      }
      return { decision: "allow" };
    }

    const scopeMediaRoot = path.resolve(
      this.agentHomeDir,
      "media_cache",
      scopeToSafeDir(turn.scopeKey),
    );
    const scopeScriptSandboxRoot = path.resolve(
      this.agentHomeDir,
      "script_sandbox",
      scopeToSafeDir(turn.scopeKey),
    );
    const scopeGeneratedRoot = this.drawingMgr
      ? path.resolve(this.drawingMgr.generatedRootDir, scopeToSafeDir(turn.scopeKey))
      : path.resolve(this.agentHomeDir, "..", "data", "generated", scopeToSafeDir(turn.scopeKey));
    const convBrainRoot =
      turn.conversationId && /^[a-zA-Z0-9_-]{8,}$/.test(turn.conversationId)
        ? path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", turn.conversationId)
        : "";
    const mcpSchemaRoot1 = path.join(
      os.homedir(),
      ".gemini",
      "antigravity-cli",
      "mcp",
      "bot-agy-core_bot-agy",
    );
    const mcpSchemaRoot2 = path.join(os.homedir(), ".gemini", "antigravity-cli", "mcp", "bot-agy");
    const readRoots = [
      scopeMediaRoot,
      scopeScriptSandboxRoot,
      scopeGeneratedRoot,
      mcpSchemaRoot1,
      mcpSchemaRoot2,
      ...(convBrainRoot ? [convBrainRoot] : []),
    ];

    // 2. read_file / view_file 作用域白名单：仅放行当前 scope 专属 media_cache 或本会话刚生成的图片
    if (FILE_READ_TOOLS.has(toolName)) {
      if (turn.isHeavyBackgroundWorker) {
        const budget = turn.heavyBudgetCheck?.(toolName);
        if (budget?.block) {
          return { decision: "deny", reason: budget.reason! };
        }
      }
      const rawPath = String(
        args.AbsolutePath ?? args.Path ?? args.path ?? args.file_path ?? "",
      ).trim();
      if (!rawPath) {
        return { decision: "deny", reason: `${toolName} 缺少文件路径参数` };
      }
      if (!this.isPathInsideAllowedRoots(rawPath, readRoots)) {
        return {
          decision: "deny",
          reason:
            "安全边界拦截：文件读取仅限当前会话已物化的 media_cache 媒体或本轮生成图片，记忆读写请使用 memory-mcp",
        };
      }
      try {
        const candidate = path.isAbsolute(rawPath)
          ? path.resolve(rawPath)
          : path.resolve(this.agentHomeDir, rawPath);
        if (fs.existsSync(candidate)) {
          const realRead = fs.realpathSync(candidate);
          const inspected = (turn.inspectedImagePaths ??= []);
          if (!inspected.includes(realRead)) inspected.push(realRead);
          const mappedDraft = turn.qaBoardToDraftPath?.[realRead];
          if (mappedDraft) {
            if (!inspected.includes(mappedDraft)) inspected.push(mappedDraft);
            if (turn.uninspectedAutoDraftPaths) {
              turn.uninspectedAutoDraftPaths = turn.uninspectedAutoDraftPaths.filter(
                (p) => p !== mappedDraft && p !== realRead,
              );
            }
          } else if (turn.uninspectedAutoDraftPaths) {
            turn.uninspectedAutoDraftPaths = turn.uninspectedAutoDraftPaths.filter(
              (p) => p !== realRead,
            );
          }
        }
      } catch {
        /* ignore realpath tracking error */
      }
      // 主会话防超时硬护栏：拦截超大动图/超清原图直接灌入持久主会话，以及单轮连读 >=3 张图片硬啃
      if (
        !turn.isHeavyBackgroundWorker &&
        !turn.isBrowserBackgroundWorker &&
        !turn.background &&
        turn.hasHeavyTaskManager &&
        !/[\\/]\.gemini[\\/]antigravity-cli[\\/]mcp[\\/]/i.test(rawPath)
      ) {
        const lower = rawPath.toLowerCase();
        const isImagePath = /\.(?:gif|png|jpe?g|webp|bmp)$/i.test(lower);
        if (isImagePath && fs.existsSync(rawPath)) {
          try {
            const st = fs.statSync(rawPath);
            if (lower.endsWith(".gif") && st.size >= 2 * 1024 * 1024) {
              return {
                decision: "deny",
                reason:
                  "【大体积动图防卡死强制分流】该 GIF 动图体积超过 2MB（帧数多、信息量大），在主会话直接读取极易塞满持久上下文并触发 90s 超时！请勿在主会话硬读，立即调用 qq_dispatch_task(media_ids=[...], ack_text=\"收到！这张动图信息量挺大，我派后台小分身专门去拆帧细看啦，弄好马上喊你！\", task_brief=\"...\") 交后台分身处理并立刻结束本轮！",
              };
            }
            if (!lower.endsWith(".gif") && st.size >= 6 * 1024 * 1024) {
              return {
                decision: "deny",
                reason:
                  "【超清巨图防卡死强制分流】该原图体积超过 6MB，在主会话直接读取极易触发 90s 超时！请立即调用 qq_dispatch_task(media_ids=[...], ack_text=\"收到！这张超清大图信息量超足，我派后台小分身去切图细看啦，看完马上汇报！\", task_brief=\"...\") 交后台分身处理并立刻结束本轮！",
              };
            }
            const nextReads = (turn.foregroundMediaReadCount ?? 0) + 1;
            if (nextReads >= 3) {
              return {
                decision: "deny",
                reason:
                  "【多图连读防超时强制分流】主会话单轮已连续读取多张图片，继续在主会话逐张硬看极易触发 90s 超时！请立即调用 qq_dispatch_task(media_ids=[...], ack_text=\"收到！这组图信息量挺大，我派后台小分身逐张看透再给你汇总！\", task_brief=\"...\") 交后台分身处理并立刻结束本轮！",
              };
            }
            turn.foregroundMediaReadCount = nextReads;
          } catch {
            /* ignore stat error */
          }
        }
      }
      return { decision: "allow" };
    }

    // 3. 群聊 search_web / read_url_content 单轮次数上限与工具策略校验
    if (WEB_SEARCH_TOOLS.has(toolName)) {
      const searchPolicy = evaluateToolPolicy(config, turn.scopeKey, toolName);
      if (!searchPolicy.allowed) {
        return { decision: "deny", reason: searchPolicy.reason! };
      }
      if (turn.isHeavyBackgroundWorker) {
        const budget = turn.heavyBudgetCheck?.(toolName);
        if (budget?.block) {
          return { decision: "deny", reason: budget.reason! };
        }
      }
      const ackGate = checkAndNoteUpfrontTaskAck(turn, toolName, args, config);
      if (ackGate.block) {
        return { decision: "deny", reason: ackGate.reason! };
      }
      if (turn.isGroup) {
        const baseLimit = config.limits.group_max_web_search_per_turn;
        const limit = turn.isHeavyBackgroundWorker ? Math.max(baseLimit, 5) : baseLimit;
        if (turn.webSearchCount >= limit) {
          return {
            decision: "deny",
            reason: `群聊单轮联网搜索上限为 ${limit} 次，请直接基于已有信息简短回复`,
          };
        }
      }
      turn.webSearchCount += 1;
      return { decision: "allow" };
    }

    // 4. 路线 A 内置生图 / 看图改图 (generate_image 或 image-generator 子代理)
    const isImageSubagent =
      toolName === "invoke_subagent" &&
      String(args.TypeName ?? args.typeName ?? "").trim() === "image-generator";

    if (toolName === "generate_image" || isImageSubagent) {
      const drawPolicy = evaluateToolPolicy(config, turn.scopeKey, "generate_image");
      if (!drawPolicy.allowed) {
        return { decision: "deny", reason: drawPolicy.reason! };
      }
      if (config.drawing.provider !== "agy_builtin" && config.drawing.provider !== "grok_first") {
        return {
          decision: "deny",
          reason: `当前系统已切换至本地生图引擎 (${config.drawing.provider})，请改为调用 MCP 工具 qq_draw_local 直接生图并发送`,
        };
      }

      // 校验看图改图传入的参考图路径 (ImagePaths / FilePaths，兼容数组与 JSON 字符串序列化形态) 必须位于当前会话允许目录内，严防跨作用域偷读
      const rawRefArg = args.ImagePaths ?? args.imagePaths ?? args.FilePaths;
      const parsedRefs = parseImagePathsToolArgument(rawRefArg);
      if (rawRefArg != null && parsedRefs === null) {
        return {
          decision: "deny",
          reason: "参数格式错误：ImagePaths 必须为本地参考图绝对路径组成的字符串数组",
        };
      }
      const refPaths = parsedRefs ?? [];
      const validRefPaths: string[] = [];
      if (refPaths.length > 0) {
        if (refPaths.length > 3) {
          return {
            decision: "deny",
            reason: `内置 generate_image（大香蕉接口）的 ImagePaths 硬上限最多仅支持传入 3 张参考图（当前传了 ${refPaths.length} 张）：请从参考图中精选最核心的 3 张重新调用 generate_image`,
          };
        }
        for (const rp of refPaths) {
          const rpStr = String(rp ?? "").trim();
          if (!rpStr) continue;
          if (!this.isPathInsideAllowedRoots(rpStr, readRoots)) {
            return {
              decision: "deny",
              reason: "安全边界拦截：改图参考路径必须来自当前会话 qq_prepare_media、qq_prepare_avatar 或 qq_fetch_reference_image 返回的合法路径",
            };
          }
          validRefPaths.push(fs.existsSync(rpStr) ? fs.realpathSync(rpStr) : path.resolve(rpStr));
        }
      }

      if (
        toolName === "generate_image" &&
        turn.isDrawReworkTurn &&
        validRefPaths.length === 0 &&
        Array.isArray(turn.preparedReferencePaths) &&
        turn.preparedReferencePaths.length > 0
      ) {
        const preparedLabels = turn.preparedReferencePaths
          .slice(0, 3)
          .map((p) => path.basename(p))
          .join(", ");
        return {
          decision: "deny",
          reason: `【返工参考图漏传拦截】当前为针对原图或前序成图的改图/返工精修任务，本轮已准备好参考图 (${preparedLabels})，但本次调用 generate_image 未在 ImagePaths 中传入任何参考图（纯靠文字盲画会导致形象与构图严重跑偏）！请在 ImagePaths 中传入核心参考图路径（上限 3 张）后重新调用。`,
        };
      }

      const promptStr = String(args.Prompt ?? args.prompt ?? "");

      // 智能难度升档：当开启 smart_escalate_to_builtin 且命中以下任一情况时，自动解锁内置大香蕉跳过 Grok：
      // ① 本轮 Grok 已出过至少 1 版草稿但质检未过重画 (grokDraftCount >= 1)；
      // ② 提示词含左右不对称特征隔离、多参考图角色分工、精确文字渲染或返工纠偏信号。
      if (
        config.drawing.provider === "grok_first" &&
        config.drawing.smart_escalate_to_builtin !== false &&
        !turn.unlockedBuiltinFallback &&
        !turn.explicitBuiltinDraw &&
        ((turn.grokDraftCount ?? 0) >= 1 ||
          hasPrecisionDrawSignal(promptStr) ||
          isDrawReworkRequest(promptStr))
      ) {
        turn.unlockedBuiltinFallback = true;
        turn.smartEscalatedDraw = true;
      }

      // Grok 套餐优先模式：只要本轮尚未尝试过首选 Grok CLI、用户未显式点名大香蕉、未触发高难自动升档且 Grok 通道启用，优先拦截并引导先调 qq_draw_fallback
      if (
        config.drawing.provider === "grok_first" &&
        !turn.unlockedBuiltinFallback &&
        !turn.explicitBuiltinDraw &&
        this.drawingMgr?.hasEnabledGrokCliFallback(validRefPaths.length > 0, turn.failedFallbackIds ?? [])
      ) {
        return {
          decision: "deny",
          reason:
            "当前生图优先级已设为「Grok 套餐优先」：日常简单生图/普通单图换风格请先调用 MCP 工具 qq_draw_fallback（带角色参考图改图建议传 save_only=true 先出草稿并用 qq_inspect_draft_image 放大核验后再调 qq_send_image 发送）；当 qq_draw_fallback 失败或首版草稿质检不达标后，系统将自动解锁内置 generate_image 升档精修",
        };
      }
      const ackGate = checkAndNoteUpfrontTaskAck(turn, toolName, args, config);
      if (ackGate.block) {
        return { decision: "deny", reason: ackGate.reason! };
      }
      if (this.drawingMgr) {
        const check = this.drawingMgr.checkQuota(turn, config, promptStr, { isBuiltinAgy: true });
        if (!check.allowed) {
          return { decision: "deny", reason: check.reason! };
        }
      } else if (turn.isGroup) {
        const now = Date.now();
        const cdMs = config.drawing.group_cooldown_sec * 1000;
        const prev = this.browserToolLastUsedMs.get(`draw:${turn.scopeKey}`) ?? 0;
        if (now - prev < cdMs) {
          return { decision: "deny", reason: "本群画图冷却中，请稍后再试" };
        }
      }

      turn.lastGeneratedPrompt = promptStr.slice(0, 1000);
      turn.lastReferenceImagePaths = validRefPaths;
      turn.sawDrawGeneratorCall = true;
      return { decision: "allow" };
    }

    // 5. 浏览器子代理：白名单校验 + 工具策略校验 + 群级共享冷却
    if (toolName === "invoke_subagent" || toolName === "browser_subagent") {
      if (turn.isHeavyBackgroundWorker) {
        return {
          decision: "deny",
          reason: "后台重活分身不支持嵌套启动 browser 子代理（网页互动请由主会话调用 qq_browser_game）",
        };
      }
      if (toolName === "invoke_subagent") {
        const subType = String(args.TypeName ?? args.typeName ?? "").trim();
        if (subType !== "browser") {
          return {
            decision: "deny",
            reason: `安全边界拦截：仅允许调用 browser 子代理（拒绝 "${subType}"）`,
          };
        }
      }
      const browserPolicy = evaluateToolPolicy(config, turn.scopeKey, "browser_subagent");
      if (!browserPolicy.allowed) {
        return { decision: "deny", reason: browserPolicy.reason! };
      }
      const ackGate = checkAndNoteUpfrontTaskAck(turn, toolName, args, config);
      if (ackGate.block) {
        return { decision: "deny", reason: ackGate.reason! };
      }
      turn.usedBrowserSubagent = true;

      if (turn.isGroup && turn.triggerSenderId !== config.bot.owner_qq) {
        const now = Date.now();
        const cooldownMs = config.limits.group_heavy_tool_cooldown_sec * 1000;
        const prev = this.browserToolLastUsedMs.get(turn.scopeKey) ?? 0;
        if (now - prev < cooldownMs) {
          const remainSec = Math.ceil((cooldownMs - (now - prev)) / 1000);
          return {
            decision: "deny",
            reason: `本群浏览器重型工具冷却中（剩余 ${remainSec} 秒），请用日常口语自然带过`,
          };
        }
        this.browserToolLastUsedMs.set(turn.scopeKey, now);
      }
      return { decision: "allow" };
    }

    // 6. 无害会话辅助工具
    if (PASSIVE_AUX_TOOLS.has(toolName)) {
      return { decision: "allow" };
    }

    if (toolName === "manage_task" || toolName === "manage_subagents") {
      return {
        decision: "deny",
        reason: `安全白名单拦截：系统内置 "${toolName}" 已禁用；如需查看当前会话后台重活分身的真实运行/排队/中断状态，请直接调用 MCP 工具 qq_list_tasks（终止分身请调 qq_cancel_task）！`,
      };
    }

    // 7. Default-Deny 默认全拒
    return {
      decision: "deny",
      reason: `安全白名单拦截：禁止调用系统工具 "${toolName}"，请仅通过受控 MCP 工具互动`,
    };
  }
}
