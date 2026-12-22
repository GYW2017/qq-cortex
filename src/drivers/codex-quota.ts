import type { CodexStatus } from "./types.ts";
import type { CodexClient } from "./codex-client.ts";

interface Bucket {
  primary?: { usedPercent: number; windowDurationMins?: number; resetsAt?: number };
  secondary?: Bucket["primary"];
  rateLimitReachedType?: string;
  spendControlReached?: boolean;
}

interface LimitReply {
  rateLimits?: Bucket;
  rateLimitsByLimitId?: Record<string, Bucket>;
  ordinaryUsageAllowed?: boolean | null;
}

export async function subscriptionStatus(
  client: Pick<CodexClient, "request">, plan?: string,
): Promise<CodexStatus> {
  const status: CodexStatus = {
    login: "chatgpt", plan, windows: [], available: false,
    message: "无法确认套餐内额度，暂停推理。请检查 Codex 额度后刷新。",
  };
  let reply: LimitReply;
  try {
    reply = await client.request<LimitReply>("account/rateLimits/read", {}, 12000);
  } catch { return status; }
  const limits = reply?.rateLimitsByLimitId?.codex ?? reply?.rateLimits;
  if (!limits) return status;
  for (const [label, w] of [["主窗口", limits.primary], ["次窗口", limits.secondary]] as const) {
    if (!w) continue;
    if (!Number.isInteger(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100) return status;
    const mins = w.windowDurationMins;
    status.windows.push({
      label: !mins ? label : !(mins % 1440) ? mins/1440 + " 天" : !(mins % 60) ? mins/60 + " 小时" : mins + " 分钟",
      remainingFraction: (100 - w.usedPercent) / 100,
      resetAtMs: w.resetsAt ? w.resetsAt * 1000 : undefined,
    });
  }
  // Never exchange reset credits or use the separate API billing channel.
  if (reply.ordinaryUsageAllowed === false || limits.spendControlReached || limits.rateLimitReachedType ||
      status.windows.some(w => w.remainingFraction === 0)) {
    status.message = "套餐限额已触发，暂停推理，等待额度恢复。";
  } else if (reply.ordinaryUsageAllowed === true && status.windows.length) {
    status.available = true;
    status.message = "已验证 ChatGPT 登录和套餐内额度";
  }
  return status;
}
