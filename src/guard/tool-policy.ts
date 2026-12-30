import { z } from "zod";
import type { AppConfig } from "../config.ts";

export const TOOL_CAPABILITY_GROUPS: Record<string, readonly string[]> = {
  draw: [
    "qq_draw_fallback",
    "qq_draw_local",
    "qq_inspect_draft_image",
    "qq_fetch_reference_image",
    "qq_resend_pending_image",
    "generate_image",
  ],
  sticker: ["qq_send_sticker", "qq_collect_sticker", "qq_delete_sticker"],
  music: ["qq_search_music", "qq_prepare_music_card", "qq_send_music"],
  browser_game: ["qq_browser_game", "browser_subagent"],
  voice: ["qq_send_voice"],
  sandbox_script: ["sandbox_run_script"],
  web_search: ["search_web", "read_url_content", "search_images", "qq_search_x", "qq_searxng_search"],
  alarm: ["life_set_alarm", "life_update_alarm", "life_list_alarms", "life_cancel_alarm"],
  poke: ["qq_poke"],
  forward: ["qq_send_forward"],
  whaletown: ["whaletown_status", "whaletown_action"],
};

export const TOOL_CAPABILITY_LABELS: Record<string, string> = {
  draw: "AI 绘画与改图",
  sticker: "表情包发送、收录与清理",
  music: "QQ 音乐点歌发卡",
  browser_game: "网页互动小游戏",
  voice: "原生语音气泡回复",
  sandbox_script: "Python 离线代码沙箱",
  web_search: "公网与 X 实时检索",
  alarm: "定时提醒与闹钟",
  poke: "戳一戳互动",
  forward: "合并转发长文卡片",
  whaletown: "鲸鲸小镇沙盒互动",
};

const CORE_ESSENTIAL_TOOLS = new Set([
  "qq_send_message",
  "qq_send_forward",
  "qq_prepare_media",
  "qq_prepare_file",
  "qq_prepare_avatar",
  "qq_read_forward",
  "qq_inspect_card",
  "qq_fetch_history",
  "qq_dispatch_task",
  "qq_cancel_task",
  "qq_list_tasks",
  "memory_read",
  "memory_write",
  "memory_search",
  "life_update_interests",
]);

const ToolPolicyTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(80)
  .regex(/^[a-zA-Z0-9_:-]+$/);

export const ToolGroupRuleSchema = z
  .object({
    allow: z.array(ToolPolicyTokenSchema).max(32).optional(),
    deny: z.array(ToolPolicyTokenSchema).max(32).default([]),
  })
  .strict();

export const ToolPolicySchema = z
  .object({
    disabled: z.array(ToolPolicyTokenSchema).max(32).default([]),
    by_group: z.record(z.string().trim().min(1).max(64), ToolGroupRuleSchema).default({}),
  })
  .strict();

export type ToolPolicyConfig = z.infer<typeof ToolPolicySchema>;

function normalizeBarePolicyToolName(rawToolName: string): string {
  const s = String(rawToolName ?? "").trim();
  if (!s) return "";
  for (const prefix of [
    "mcp_bot-agy-core_bot-agy_",
    "mcp_bot-agy_",
    "bot-agy-core_bot-agy:",
    "bot-agy-core_bot-agy_",
    "bot-agy:",
    "bot-agy_",
  ]) {
    if (s.startsWith(prefix) && s.length > prefix.length) {
      return s.slice(prefix.length);
    }
  }
  return s;
}

export function matchesToolPolicyToken(bareToolName: string, token: string): boolean {
  const cleanToken = String(token ?? "").trim();
  if (!cleanToken || !bareToolName) return false;
  if (cleanToken === bareToolName) return true;
  const groupMembers = TOOL_CAPABILITY_GROUPS[cleanToken];
  return Boolean(groupMembers && groupMembers.includes(bareToolName));
}

export interface ToolPolicyEvaluation {
  allowed: boolean;
  hidden: boolean;
  reason?: string;
}

/**
 * 统一评估某工具在指定会话（或全局默认列表）下是否允许暴露与调用：
 * - 同时在 MCP tools/list（或 Codex 动作表）与 PreToolGuard / DaemonMcpRouter 执行前双端校验，杜绝在途越权；
 * - 未开启 tts.enabled 时自动隐藏并拦截 qq_send_voice，不浪费上下文 Token。
 */
export function evaluateToolPolicy(
  config: AppConfig | undefined,
  scopeKey: string | undefined,
  rawToolName: string,
): ToolPolicyEvaluation {
  const bareName = normalizeBarePolicyToolName(rawToolName);
  if (!bareName || !config) {
    return { allowed: true, hidden: false };
  }

  // 1. TTS 原生语音与本机 SearXNG 开关：默认关闭时完全隐藏对应扩展工具，零上下文开销
  if (bareName === "qq_send_voice" && !config.tts?.enabled) {
    return {
      allowed: false,
      hidden: true,
      reason: "当前未启用 TTS 语音合成服务 (tts.enabled=false)，请直接调用 qq_send_message 用文字回复",
    };
  }
  if (
    bareName === "qq_searxng_search" &&
    (!config.search || config.search.provider === "default")
  ) {
    return {
      allowed: false,
      hidden: true,
      reason: "当前未启用本机 SearXNG 检索通道 (search.provider=default)，请使用默认联网检索工具",
    };
  }
  if (
    (bareName === "whaletown_status" || bareName === "whaletown_action") &&
    !config.whaletown?.enabled
  ) {
    return {
      allowed: false,
      hidden: true,
      reason: "当前未启用鲸鲸小镇集成 (whaletown.enabled=false)",
    };
  }

  const isGroup = Boolean(scopeKey && scopeKey.startsWith("group:"));
  const groupId = isGroup && scopeKey ? scopeKey.slice("group:".length) : "";

  // 2. 既有模块级开关与按群禁用列表同步收口
  if (
    TOOL_CAPABILITY_GROUPS.music!.includes(bareName) &&
    config.music?.enabled === false
  ) {
    return {
      allowed: false,
      hidden: true,
      reason: "当前已全局关闭 QQ 音乐点歌功能 (music.enabled=false)",
    };
  }
  if (
    bareName === "sandbox_run_script" &&
    (config.script_sandbox?.enabled === false ||
      (isGroup && config.script_sandbox?.disabled_groups?.includes(groupId)))
  ) {
    return {
      allowed: false,
      hidden: true,
      reason: isGroup
        ? `当前群聊 (${groupId}) 已禁用 Python 代码沙箱，请直接用文字解答`
        : "当前已全局关闭 Python 代码沙箱 (script_sandbox.enabled=false)",
    };
  }
  if (
    TOOL_CAPABILITY_GROUPS.draw!.includes(bareName) &&
    (config.drawing?.enabled === false ||
      (isGroup && config.drawing?.disabled_groups?.includes(groupId)))
  ) {
    return {
      allowed: false,
      hidden: true,
      reason: isGroup
        ? `当前群聊 (${groupId}) 已关闭 AI 绘画与改图功能，请用文字礼貌说明`
        : "当前已全局关闭 AI 绘画功能 (drawing.enabled=false)",
    };
  }

  // 3. 声明式 tools_policy（全局 disabled + 按群 by_group.deny / allow）
  const policy = config.tools_policy;
  if (!policy) {
    return { allowed: true, hidden: false };
  }

  const matchedGlobalDisable = (policy.disabled ?? []).find((tok) =>
    matchesToolPolicyToken(bareName, tok),
  );
  if (matchedGlobalDisable) {
    const label = TOOL_CAPABILITY_LABELS[matchedGlobalDisable] ?? matchedGlobalDisable;
    return {
      allowed: false,
      hidden: true,
      reason: `工具策略拦截：当前已全局禁用「${label}」(${bareName})，请直接用纯文字自然回应`,
    };
  }

  if (isGroup && groupId) {
    const rule = policy.by_group?.[groupId] ?? (scopeKey ? policy.by_group?.[scopeKey] : undefined);
    if (rule) {
      const matchedDeny = (rule.deny ?? []).find((tok) =>
        matchesToolPolicyToken(bareName, tok),
      );
      if (matchedDeny) {
        const label = TOOL_CAPABILITY_LABELS[matchedDeny] ?? matchedDeny;
        return {
          allowed: false,
          hidden: true,
          reason: `本群工具策略拦截：群 ${groupId} 已关闭「${label}」(${bareName})，请用纯文字自然回应`,
        };
      }
      if (
        Array.isArray(rule.allow) &&
        rule.allow.length > 0 &&
        !CORE_ESSENTIAL_TOOLS.has(bareName)
      ) {
        const allowedByWhitelist = rule.allow.some((tok) =>
          matchesToolPolicyToken(bareName, tok),
        );
        if (!allowedByWhitelist) {
          return {
            allowed: false,
            hidden: true,
            reason: `本群工具白名单拦截：群 ${groupId} 未开放工具 "${bareName}"，请用纯文字自然回应`,
          };
        }
      }
    }
  }

  return { allowed: true, hidden: false };
}
