export interface OutboundBudgetState {
  charsSent: number;
  bubblesSent: number;
}

const FORBIDDEN_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /[A-Za-z]:\\workspace\\|agent-home|media_cache|\.agents[\\/]/i, reason: "禁止在聊天中暴露本地工作目录路径" },
  {
    re: /Error:\s*MCP|Traceback \(most recent call last\)|at process\.processTicksAndRejections/i,
    reason: "禁止直接向聊天输出内部工具堆栈报错",
  },
];

/** Only produced by local validation, before registering or submitting any message. */
export interface OutboundLengthExceeded {
  limit: number;
  actual: number;
}

export function groupShorteningInstruction({ limit, actual }: OutboundLengthExceeded): string {
  const target = Math.floor(limit * 0.85);
  return `上一条群聊草稿共 ${actual} 字，超过本轮 ${limit} 字的上限，尚未发送。请精简到 ${target} 字以内，保留核心结论、关键数据和必要来源，省略重复内容。只写一条自然的回复，不提字数限制或改写过程。`;
}

export interface SanitizeResult {
  ok: boolean;
  segments: string[];
  reason?: string;
  lengthExceeded?: OutboundLengthExceeded;
}

export function sanitizeAndValidateOutbound(
  rawSegments: string[],
  isGroup: boolean,
  budget: OutboundBudgetState,
  maxGroupChars: number,
  maxGroupBubbles: number,
): SanitizeResult {
  const cleaned: string[] = [];

  for (const seg of rawSegments) {
    let text = String(seg ?? "").trim();
    if (!text) continue;

    for (const rule of FORBIDDEN_PATTERNS) {
      if (rule.re.test(text)) {
        return { ok: false, segments: [], reason: rule.reason };
      }
    }

    // 非代码块文本：清理 QQ 无法渲染的 Markdown **粗体** 星号与标题井号，单行短话自动去除末尾生硬句号「。」
    if (!text.includes("```")) {
      text = text.replace(/\*\*([^*\r\n]+)\*\*/g, "$1");
      text = text.replace(/^#{1,4}\s+/gm, "");
      if ([...text].length <= 80 && !text.includes("\n")) {
        text = text.replace(/。+$/u, "").trim();
      }
    }

    if (text) {
      cleaned.push(text);
    }
  }

  if (cleaned.length === 0) {
    return { ok: false, segments: [], reason: "清理后消息内容为空" };
  }

  if (isGroup) {
    const newBubbles = budget.bubblesSent + cleaned.length;
    if (newBubbles > maxGroupBubbles) {
      return {
        ok: false,
        segments: [],
        reason: `群聊单轮最多发送 ${maxGroupBubbles} 条气泡（当前已发 ${budget.bubblesSent} 条），请合并精简后再发`,
      };
    }
    const addedChars = cleaned.reduce((acc, s) => acc + [...s].length, 0);
    const actual = budget.charsSent + addedChars;
    if (actual > maxGroupChars) {
      return {
        ok: false,
        segments: [],
        lengthExceeded: { limit: maxGroupChars, actual },
        reason: `群聊单轮总字数上限为 ${maxGroupChars} 字（防刷屏），请提炼核心结论与要点`,
      };
    }
  }

  return { ok: true, segments: cleaned };
}
