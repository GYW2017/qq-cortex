import { randomUUID } from "node:crypto";
import type { RuntimeDB } from "../db.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import { TOOL_FAILURE_STAGE, type ReviewEvent } from "../turn-review.ts";

const OUTBOUND_SEND_TOOLS = new Set([
  "qq_send_message",
  "qq_send_forward",
  "qq_send_voice",
  "qq_send_sticker",
  "qq_send_morning_news",
  "qq_send_music",
  "qq_send_music_card",
  "qq_draw_fallback",
  "qq_draw_local",
  "qq_resend_pending_image",
  "qq_send_private_file",
]);

function sanitizeToolLabel(raw: string): string {
  const clean = String(raw ?? "").trim();
  return /^[a-zA-Z0-9_.:-]{1,80}$/.test(clean) ? clean : "tool";
}

/** One review covers a merged batch, its bounded retry and any later worker delivery.
 * Only fixed labels and counters go here. Do not pass model text, tool parameters or raw errors. */
export class TurnTrace {
  readonly turnId: string;
  readonly scopeKey: string;
  readonly #db: RuntimeDB;
  readonly #unresolvedTools = new Set<string>();
  hasTask = false;
  blocked = false;
  toolFailed = false;

  constructor(db: RuntimeDB, scopeKey: string, turnId = "turn_" + randomUUID()) {
    this.#db = db;
    this.scopeKey = scopeKey;
    this.turnId = turnId;
  }

  get failedTools(): string[] {
    return [...this.#unresolvedTools].slice(0, 16);
  }

  /**
   * 跟踪单轮内工具调用结果：
   * - 工具报错时计入未恢复集合；
   * - 若同一工具在本轮后续修正参数重试成功，自动移出未恢复集合（避免已自愈的偶发报错污染复盘）；
   * - 若本轮成功将任务转交 qq_dispatch_task 后台分身接管，前序试探性报错归由分身处理并清空主轮残留。
   */
  noteToolResult(toolName: string, isError: boolean): void {
    const safe = sanitizeToolLabel(toolName);
    if (isError) {
      this.#unresolvedTools.add(safe);
      this.toolFailed = true;
      return;
    }
    this.#unresolvedTools.delete(safe);
    if (safe === "qq_dispatch_task") {
      this.#unresolvedTools.clear();
    }
    this.toolFailed = this.#unresolvedTools.size > 0;
  }

  /** 在回合收尾时零 Token 落盘仍未自愈的工具名标签（绝不记录用户原文或工具参数） */
  flushUnresolvedTools(taskId?: string): string[] {
    const list = this.failedTools;
    if (list.length > 0) {
      this.event(TOOL_FAILURE_STAGE, `未恢复工具: ${list.join(", ")}`, { ...(taskId ? { taskId } : {}) });
    }
    return list;
  }

  /** 记录后台分身结束时仍未恢复的工具名标签到发起轮次时间线 */
  recordWorkerToolFailures(taskId: string, tools: readonly string[]): void {
    const clean = [...new Set(tools.map(sanitizeToolLabel))].slice(0, 16);
    if (clean.length > 0) {
      this.event(TOOL_FAILURE_STAGE, `未恢复工具: ${clean.join(", ")}`, { taskId });
    }
  }

  event(stage: string, note: string, fields: Omit<ReviewEvent, "turnId" | "scopeKey" | "stage" | "note"> = {}) {
    this.#db.reviews.record({ turnId: this.turnId, scopeKey: this.scopeKey, stage, note, ...fields });
  }

  #hasUnresolvedOutboundTool(): boolean {
    for (const tool of this.#unresolvedTools) {
      if (OUTBOUND_SEND_TOOLS.has(tool)) return true;
    }
    return false;
  }

  /** Check the receipt ledger even on a transport exception. An in-flight attempt
   * might already be visible in QQ. Never infer non-delivery from a missing ACK. */
  delivery(auth: ActiveTurnAuth, taskId?: string): "sent" | "unknown" | "send_failed" | undefined {
    let counts: ReturnType<RuntimeDB["getOutboundCounts"]>;
    try {
      counts = this.#db.getOutboundCounts(auth.turnId);
    } catch {
      this.event("QQ 发送", "发送登记无法核实，禁止重试", { taskId });
      return "unknown";
    }
    const sent = Math.max(counts.confirmed, auth.outboundBubbles);
    const uncertain = counts.unknown + counts.inFlight;
    if (!sent && !uncertain && !counts.failed) return;
    const recoveredAfterFailure =
      sent > 0 && counts.failed > 0 && !uncertain && !this.#hasUnresolvedOutboundTool();
    const detail = [
      sent && `已确认 ${sent} 条（${auth.outboundChars} 字）`,
      uncertain && `${uncertain} 条未确认，禁止重发`,
      counts.failed &&
        (recoveredAfterFailure ? `${counts.failed} 次拦截后已改写补发` : `${counts.failed} 条失败`),
    ];
    this.event(taskId ? "分身回传" : "QQ 发送", detail.filter(Boolean).join("，"), { sent, taskId });
    return uncertain ? "unknown" : counts.failed && !recoveredAfterFailure ? "send_failed" : "sent";
  }
}

export const wakeReasons: Record<string, string> = {
  at_self: "群友 @ 机器人", reply_to_self: "引用机器人", private_chat: "私聊",
  alias_mention: "提及名字或别称", silent_group: "静默群", at_only_group: "仅响应直接呼叫",
  directed_at_other_member_or_bot: "正在和其他群友交流", replying_to_peer_bot: "回复其他机器人",
  peer_bot_unaddressed_chatter: "其他机器人发言", peer_bot_cooldown: "机器人互动冷却",
  user_burst_muted: "短时高频保护中", user_burst_tripped: "触发短时高频保护",
  quota_emergency_direct_only: "额度保护，仅响应直接呼叫",
};

export function describeTurnError(error: string, timedOut: boolean) {
  if (timedOut) return "主模型响应超时";
  if (/撤销|取消|中断/.test(error)) return "轮次已中断";
  if (/登录|套餐|额度|用量/.test(error)) return "模型登录或额度检查未通过";
  if (/断开|disconnected|exited unexpectedly/.test(error)) return "模型进程或连接中断";
  if (/回复纠错格式错误|回复参数格式错误/.test(error)) return "发送参数纠错失败，未提交 QQ";
  if (/动作格式错误|工具参数格式错误/.test(error)) return "模型动作或参数格式错误，已停止";
  if (/精简|格式/.test(error)) return "模型回复未通过格式或长度校验";
  if (/未授权|权限/.test(error)) return "模型操作未获授权";
  if (/发送未确认/.test(error)) return "发送操作未完成";
  return "模型调用失败";
}
