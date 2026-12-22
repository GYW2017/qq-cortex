import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import type { AssistantTasks } from "../scheduler/assistant-tasks.ts";

export interface QuotaBucketInfo {
  id: string;
  window: string;
  remainingFraction: number;
  resetTime: string;
}

export interface QuotaStatus {
  fetchedAtMs: number;
  gemini5h: number;
  geminiWeekly: number;
  gemini5hResetTime: string;
  geminiWeeklyResetTime: string;
  claude5h: number;
  claudeWeekly: number;
  mode: "normal" | "stepdown" | "emergency";
  activeChatModel: string;
  resetAlerts: string[];
}

export interface TurnExecutionResult {
  conversationId: string;
  monologueText: string;
  lastStepContextTokens: number;
  cumulativeInputTokens: number;
  durationMs: number;
  timedOut: boolean;
  error?: string;
}

export interface CodexStatus {
  login: "checking" | "chatgpt" | "unavailable";
  message: string;
  plan?: string;
  windows: Array<{ label: string; remainingFraction: number; resetAtMs?: number }>;
  available?: boolean;
}

export interface CodexChatModel {
  id: string;
  displayName: string;
  isDefault: boolean;
  efforts: string[];
  defaultEffort: string;
}

export interface AgentDriver {
  readonly tasks?: AssistantTasks;
  readonly backend?: "agy" | "codex";
  readonly targetChatModel?: string;
  readonly codexBin?: string;
  getCodexStatus?(): CodexStatus;
  listCodexModels?(refresh?: boolean): Promise<CodexChatModel[]>;
  executeTurn(
    scopeKey: string,
    promptText: string,
    turnAuth: ActiveTurnAuth,
  ): Promise<TurnExecutionResult>;

  runOneShotJson<T>(promptText: string, jsonSchema: Record<string, unknown>, modelOverride?: string,
    purpose?: "memory" | "brief"): Promise<T>;

  invalidateScopeConversation(scopeKey: string, reason: string): Promise<void>;

  pollQuota(): Promise<QuotaStatus | null>;

  getCurrentQuota(): QuotaStatus | null;

  onConfigOrPersonaUpdated(personaHash: string): void;

  /**
   * 双缓冲无感会话轮转（可选）：
   * - 若该会话当前无在途轮次，立即销毁旧空闲进程并清空 conversation_id；
   * - 若该会话当前正在热聊处理中（busy），仅打标待本轮结束瞬间无缝切换新会话，绝不阻塞或打断当前轮次。
   */
  scheduleScopeRotation?(
    scopeKey: string,
    reason: string,
    sleepTimestampMs: number,
  ): Promise<"rotated_idle" | "scheduled_after_turn">;

  shutdown(): Promise<void>;
}

/** Keep Codex limit windows distinct from Gemini quota buckets. */
export function schedulingMode(driver: AgentDriver): QuotaStatus["mode"] {
  const status = driver.getCodexStatus?.();
  if (!status) return driver.getCurrentQuota()?.mode ?? "normal";
  if (!status.available) return "emergency";
  const remaining = Math.min(1, ...status.windows.map(w => w.remainingFraction));
  return remaining <= 0.05 ? "emergency" : remaining <= 0.2 ? "stepdown" : "normal";
}
