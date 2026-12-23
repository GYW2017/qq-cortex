export interface OutboundBudgetState {
  charsSent: number;
  bubblesSent: number;
}

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g;
const PEM_HEADER_ONLY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;

const PLACEHOLDER_WORD_RE =
  /(?:example|placeholder|your|dummy|sample|demo|replace|redacted|todo|changeme|insert|fake|mock)/i;
const REPEATED_RUN_RE = /(.)\1{4,}/;
const SEQUENTIAL_RUN_RE = /(?:01234567|12345678|23456789|abcdefgh|abcdef01)/i;

interface CredentialRule {
  label: string;
  re: RegExp;
  extractBody: (match: RegExpExecArray) => string;
  minDistinctChars: number;
  redactReplacement: (match: RegExpExecArray) => string;
}

const CREDENTIAL_RULES: CredentialRule[] = [
  {
    label: "Anthropic API Key",
    re: /\bsk-ant-([A-Za-z0-9_-]{24,})\b/g,
    extractBody: (m) => m[1] ?? "",
    minDistinctChars: 10,
    redactReplacement: () => "sk-ant-[REDACTED]",
  },
  {
    label: "OpenAI / 兼容网关 API Key",
    re: /\bsk-(?:proj-|svcacct-)?([A-Za-z0-9_-]{24,})\b/g,
    extractBody: (m) => m[1] ?? "",
    minDistinctChars: 10,
    redactReplacement: () => "sk-[REDACTED]",
  },
  {
    label: "xAI API Key",
    re: /\bxai-([A-Za-z0-9_-]{24,})\b/g,
    extractBody: (m) => m[1] ?? "",
    minDistinctChars: 10,
    redactReplacement: () => "xai-[REDACTED]",
  },
  {
    label: "Google Gemini API Key",
    re: /\bAIzaSy([A-Za-z0-9_-]{33})\b/g,
    extractBody: (m) => m[1] ?? "",
    minDistinctChars: 10,
    redactReplacement: () => "AIzaSy[REDACTED]",
  },
  {
    label: "GitHub 访问令牌",
    re: /\b(?:gh[pousr]_([A-Za-z0-9]{30,})|github_pat_([A-Za-z0-9_]{30,}))\b/g,
    extractBody: (m) => m[1] || m[2] || "",
    minDistinctChars: 10,
    redactReplacement: () => "gh_[REDACTED]",
  },
  {
    label: "三段式签名 JWT",
    re: /\beyJ[A-Za-z0-9_-]{12,}\.eyJ[A-Za-z0-9_-]{12,}\.([A-Za-z0-9_-]{16,})\b/g,
    extractBody: (m) => m[1] ?? "",
    minDistinctChars: 8,
    redactReplacement: () => "jwt.[REDACTED]",
  },
  {
    label: "QQ / Web 敏感会话 Cookie",
    re: /\b(p_skey|skey|superkey)=([A-Za-z0-9_@-]{10,})/g,
    extractBody: (m) => m[2] ?? "",
    minDistinctChars: 6,
    redactReplacement: (m) => `${m[1]}=[REDACTED]`,
  },
  {
    label: "内嵌口令连接串 / 代理地址",
    re: /\b((?:https?|socks5h?|postgres(?:ql)?|mysql|redis):\/\/[^/\s:@]+:)([^/\s@]{6,})(@[^\s"'<>]+)/gi,
    extractBody: (m) => m[2] ?? "",
    minDistinctChars: 5,
    redactReplacement: (m) => `${m[1]}[REDACTED]${m[3]}`,
  },
];

export function isLikelyPlaceholderToken(fullMatch: string, body: string, minDistinctChars = 10): boolean {
  if (!body) return true;
  if (PLACEHOLDER_WORD_RE.test(fullMatch) || PLACEHOLDER_WORD_RE.test(body)) return true;
  if (REPEATED_RUN_RE.test(body) || SEQUENTIAL_RUN_RE.test(body)) return true;
  if (/^(?:password|passwd|secret|123456|admin123|pass1234|\*+)$/i.test(body)) return true;
  const distinct = new Set(body).size;
  return distinct < minDistinctChars;
}

/**
 * 检测 QQ 出站文本中是否包含真实高熵密钥、私钥或敏感登录态（自动豁免教程示例占位符，绝不误伤 Git SHA / MD5）。
 */
export function detectOutboundCredentialLeak(text: string): { reason: string; label: string } | null {
  if (!text) return null;
  if (PEM_HEADER_ONLY_RE.test(text)) {
    return {
      label: "PEM 私钥",
      reason: "检测到 PEM 私钥片段，禁止在聊天中发送任何私钥内容",
    };
  }
  for (const rule of CREDENTIAL_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags);
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const full = m[0] ?? "";
      const body = rule.extractBody(m);
      if (!isLikelyPlaceholderToken(full, body, rule.minDistinctChars)) {
        return {
          label: rule.label,
          reason: `检测到疑似${rule.label}高熵凭据片段，请改用脱敏占位符后再发送`,
        };
      }
    }
  }
  return null;
}

/**
 * 对后台重活分身报告、沙箱脚本 stdout/stderr 等内部回传摘要做原地凭据脱敏：
 * 保留其余 99% 的诊断结论，同时防止日志里夹带的真密钥流入前台聊天上下文。
 */
export function redactInternalCredentials(text: string): string {
  if (!text) return text;
  let out = text.replace(PEM_PRIVATE_KEY_RE, "[PEM_REDACTED]");
  for (const rule of CREDENTIAL_RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags);
    out = out.replace(re, (...rawArgs) => {
      const full = String(rawArgs[0] ?? "");
      const groups = rawArgs.slice(1, -2) as string[];
      const fakeExec = Object.assign([full, ...groups], {
        index: Number(rawArgs[rawArgs.length - 2] ?? 0),
        input: String(rawArgs[rawArgs.length - 1] ?? ""),
      }) as RegExpExecArray;
      const body = rule.extractBody(fakeExec);
      if (isLikelyPlaceholderToken(full, body, rule.minDistinctChars)) {
        return full;
      }
      return rule.redactReplacement(fakeExec);
    });
  }
  return out;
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

    if (text.includes("\uFFFD")) {
      return {
        ok: false,
        segments: [],
        reason: "文本包含乱码替换字符 (U+FFFD)，请重新组织文字发送",
      };
    }

    const credHit = detectOutboundCredentialLeak(text);
    if (credHit) {
      return {
        ok: false,
        segments: [],
        reason: credHit.reason,
      };
    }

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
