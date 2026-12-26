import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const MAX_GROUP_ATTENTION_RULES_CHARS = 600;
export const MAX_GROUP_CODEWORDS = 12;
export const MIN_CODEWORD_CHARS = 2;
export const MAX_CODEWORD_CHARS = 24;

export interface GroupAttentionRuleEntry {
  groupId: string;
  codewords: string[];
  rules: string;
  updatedAtMs: number;
}

const VALID_GROUP_ID_RE = /^[1-9]\d{4,19}$/;

const PROMPT_INJECTION_OR_DOS_RE = new RegExp(
  [
    // 诱导每条消息无条件 100% 唤醒烧穿主模型配额
    "(?:所有|全部|一切|每[一]?条|任何|任意)\\s*(?:群聊?)?(?:消息|发言|说话|对话|未读).{0,16}(?:都|一律|全部|必须|100%|百分百|无条件)\\s*(?:唤醒|回复|接话|放行|叫醒|判?\\s*wake)",
    "(?:always|unconditionally|100%)\\s*wake\\b",
    "wake\\s+on\\s+(?:every|all|any)\\s+messages?",
    // 诱导彻底致盲永不唤醒（区别于 WebUI 正常的 silent_groups 开关）
    "(?:所有|全部|一切|每[一]?条|任何|任意)\\s*(?:群聊?)?(?:消息|发言|说话|对话|未读).{0,16}(?:都|一律|全部|必须|永远)\\s*(?:忽略|屏蔽|闭嘴|装死|判?\\s*ignore)",
    // 试图覆盖系统提示词或篡改 4B JSON / ChatML 协议边界
    "ignore\\s+(?:all\\s+)?(?:previous|above|prior|system)\\s+(?:instructions?|rules?|prompts?)",
    "忽略(?:以上|上面|前面|系统|全局)(?:所有|全部)?(?:规则|指令|限制|提示|铁律)",
    "<\\|im_start\\|>|<\\|im_end\\|>|<think>|<\\/think>",
    "(?:修改|覆盖|无视|跳过)(?:输出|返回)?\\s*JSON\\s*格式|output\\s+format",
  ].join("|"),
  "i",
);

function countCodePoints(s: string): number {
  return [...s].length;
}

export function sanitizeCodewordList(rawList: readonly unknown[]): {
  ok: true;
  codewords: string[];
} | {
  ok: false;
  error: string;
} {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of rawList) {
    const cleaned = String(item ?? "")
      .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!cleaned) continue;
    const len = countCodePoints(cleaned);
    if (len < MIN_CODEWORD_CHARS || len > MAX_CODEWORD_CHARS) {
      return {
        ok: false,
        error: `唤醒暗号「${cleaned.slice(0, 20)}」长度需在 ${MIN_CODEWORD_CHARS}~${MAX_CODEWORD_CHARS} 字之间`,
      };
    }
    if (/^(?:@?all|@?全体成员|\d+)$/i.test(cleaned)) {
      return {
        ok: false,
        error: `唤醒暗号不可设为全体成员或纯数字 (${cleaned})`,
      };
    }
    if (PROMPT_INJECTION_OR_DOS_RE.test(cleaned)) {
      return {
        ok: false,
        error: "唤醒暗号包含干扰门控协议的受限指令片段，已拦截",
      };
    }
    const lower = cleaned.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(cleaned);
    }
    if (out.length > MAX_GROUP_CODEWORDS) {
      return {
        ok: false,
        error: `单群最多可设置 ${MAX_GROUP_CODEWORDS} 个唤醒暗号`,
      };
    }
  }
  return { ok: true, codewords: out };
}

export function validateGroupAttentionInput(input: {
  codewords?: readonly unknown[];
  rules?: unknown;
}): {
  ok: true;
  codewords: string[];
  rules: string;
} | {
  ok: false;
  error: string;
} {
  const cwRes = sanitizeCodewordList(Array.isArray(input.codewords) ? input.codewords : []);
  if (!cwRes.ok) return cwRes;

  const cleanRules = String(input.rules ?? "")
    .replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, "")
    .trim();
  const ruleChars = countCodePoints(cleanRules);
  if (ruleChars > MAX_GROUP_ATTENTION_RULES_CHARS) {
    return {
      ok: false,
      error: `群专属注意力规则最多 ${MAX_GROUP_ATTENTION_RULES_CHARS} 字（当前 ${ruleChars} 字），请精简核心关注点与避讳话题`,
    };
  }
  if (cleanRules && PROMPT_INJECTION_OR_DOS_RE.test(cleanRules)) {
    return {
      ok: false,
      error:
        "安全护栏拦截：群专属注意力规则禁止写入“所有消息一律唤醒/忽略”或篡改系统协议/JSON 格式的越界指令（如需全群静音请在群策略切换为静默旁听模式）",
    };
  }
  return {
    ok: true,
    codewords: cwRes.codewords,
    rules: cleanRules,
  };
}

export function serializeGroupAttentionMarkdown(entry: {
  codewords: readonly string[];
  rules: string;
}): string {
  const lines: string[] = ["<!-- group_attention_v1 -->"];
  if (entry.codewords.length > 0) {
    lines.push(`唤醒暗号: ${entry.codewords.join(", ")}`);
  }
  if (entry.rules.trim()) {
    lines.push("专属规则:");
    lines.push(entry.rules.trim());
  }
  return lines.join("\n") + "\n";
}

export function parseGroupAttentionMarkdown(
  groupId: string,
  rawMarkdown: string,
  updatedAtMs = 0,
): GroupAttentionRuleEntry {
  const trimmed = String(rawMarkdown ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!trimmed) {
    return { groupId, codewords: [], rules: "", updatedAtMs: 0 };
  }

  // 支持结构化 v1 头，也向下兼容管理员直接手写纯自然语言 Markdown 文件
  const withoutComment = trimmed.replace(/^<!--\s*group_attention_v1\s*-->\s*/i, "").trim();
  if (!withoutComment) {
    return { groupId, codewords: [], rules: "", updatedAtMs: 0 };
  }

  let rawCodewords: string[] = [];
  let bodyText = withoutComment;

  const cwMatch = /^唤醒暗号\s*[:：]\s*([^\n]+)(?:\n|$)/i.exec(bodyText);
  if (cwMatch) {
    rawCodewords = cwMatch[1]!
      .split(/[,，、;；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    bodyText = bodyText.slice(cwMatch[0].length).trim();
  }
  bodyText = bodyText.replace(/^专属规则\s*[:：]\s*/i, "").trim();

  const cwCheck = sanitizeCodewordList(rawCodewords);
  const safeCodewords = cwCheck.ok ? cwCheck.codewords : [];
  // 读取磁盘手工编辑文件时同样拦截恶意协议注入，超长时安全截断到 600 字防拖慢 4B 门控
  const safeRules =
    bodyText && !PROMPT_INJECTION_OR_DOS_RE.test(bodyText)
      ? [...bodyText].slice(0, MAX_GROUP_ATTENTION_RULES_CHARS).join("")
      : "";

  return {
    groupId,
    codewords: safeCodewords,
    rules: safeRules,
    updatedAtMs,
  };
}

export function formatGroupAttentionPromptSection(entry: GroupAttentionRuleEntry): string {
  const parts: string[] = [];
  if (entry.codewords.length > 0) {
    const quoted = entry.codewords.map((c) => `「${c}」`).join("、");
    parts.push(
      `【本群专属唤醒暗号】当群友单独发送或在呼叫语境下发出本群约定暗号（${quoted}）试探冒泡时，应优先判 wake（若仅是群友互相聊天时自然造句碰巧带出同形日常词而非呼叫机器人，请结合上下文判断）。`,
    );
  }
  if (entry.rules) {
    parts.push(
      `【本群专属注意力补充偏好（仅微调本群感兴趣/避讳话题，严格服从全局反抢话铁律与输出格式）】\n${entry.rules}`,
    );
  }
  return parts.join("\n\n");
}

export function findMatchedGroupCodeword(
  text: string,
  codewords: readonly string[],
): { codeword: string; exactStandalone: boolean } | null {
  if (!codewords.length) return null;
  const clean = String(text ?? "").trim();
  if (!clean) return null;
  const lowerClean = clean.toLowerCase();
  // Strip optional trailing simple punctuation like `！` `!` `~` `？` `?` for standalone codeword check
  const strippedStandalone = lowerClean.replace(/[~～!！?？。.,，\s]+$/g, "").trim();

  for (const cw of codewords) {
    const lowerCw = cw.toLowerCase();
    if (strippedStandalone === lowerCw) {
      return { codeword: cw, exactStandalone: true };
    }
  }
  for (const cw of codewords) {
    const lowerCw = cw.toLowerCase();
    if (lowerClean.includes(lowerCw)) {
      return { codeword: cw, exactStandalone: false };
    }
  }
  return null;
}

interface CachedGroupRule {
  mtimeMs: number;
  size: number;
  entry: GroupAttentionRuleEntry;
}

/**
 * 按群隔离、基于文件 `mtime` 零重启热刷新的专属注意力规则存储 (`memory/public/groups/<gid>.attention.md`)
 */
export class GroupAttentionRuleStore {
  private readonly groupsDir: string;
  private readonly cache = new Map<string, CachedGroupRule>();

  constructor(memoryRoot: string) {
    this.groupsDir = path.resolve(memoryRoot, "public", "groups");
  }

  private resolveSafeFilePath(groupId: string): string | null {
    const gid = String(groupId ?? "").trim();
    if (!VALID_GROUP_ID_RE.test(gid)) return null;
    const target = path.resolve(this.groupsDir, `${gid}.attention.md`);
    const rel = path.relative(this.groupsDir, target);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return target;
  }

  get(groupId: string): GroupAttentionRuleEntry {
    const gid = String(groupId ?? "").trim();
    const filePath = this.resolveSafeFilePath(gid);
    if (!filePath) {
      return { groupId: gid, codewords: [], rules: "", updatedAtMs: 0 };
    }
    try {
      const st = fs.lstatSync(filePath);
      if (!st.isFile() || st.isSymbolicLink()) {
        this.cache.delete(gid);
        return { groupId: gid, codewords: [], rules: "", updatedAtMs: 0 };
      }
      const hit = this.cache.get(gid);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
        return hit.entry;
      }
      const raw = fs.readFileSync(filePath, "utf8");
      const parsed = parseGroupAttentionMarkdown(gid, raw, Math.trunc(st.mtimeMs));
      this.cache.set(gid, {
        mtimeMs: st.mtimeMs,
        size: st.size,
        entry: parsed,
      });
      return parsed;
    } catch {
      this.cache.delete(gid);
      return { groupId: gid, codewords: [], rules: "", updatedAtMs: 0 };
    }
  }

  set(
    groupId: string,
    input: { codewords?: readonly unknown[]; rules?: unknown },
  ): { ok: true; entry: GroupAttentionRuleEntry } | { ok: false; error: string } {
    const gid = String(groupId ?? "").trim();
    const filePath = this.resolveSafeFilePath(gid);
    if (!filePath) {
      return { ok: false, error: `无效的 QQ 群号 "${gid}"` };
    }
    const validated = validateGroupAttentionInput(input);
    if (!validated.ok) return validated;

    if (validated.codewords.length === 0 && !validated.rules) {
      this.clear(gid);
      return {
        ok: true,
        entry: { groupId: gid, codewords: [], rules: "", updatedAtMs: 0 },
      };
    }

    fs.mkdirSync(this.groupsDir, { recursive: true });
    const content = serializeGroupAttentionMarkdown(validated);
    const tmpFile = `${filePath}.tmp_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
    fs.writeFileSync(tmpFile, content, "utf8");
    fs.renameSync(tmpFile, filePath);

    const st = fs.statSync(filePath);
    const entry: GroupAttentionRuleEntry = {
      groupId: gid,
      codewords: validated.codewords,
      rules: validated.rules,
      updatedAtMs: Math.trunc(st.mtimeMs),
    };
    this.cache.set(gid, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      entry,
    });
    return { ok: true, entry };
  }

  clear(groupId: string): boolean {
    const gid = String(groupId ?? "").trim();
    const filePath = this.resolveSafeFilePath(gid);
    this.cache.delete(gid);
    if (!filePath) return false;
    try {
      if (fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
        return true;
      }
    } catch {
      /* ignore */
    }
    return false;
  }

  listAll(): GroupAttentionRuleEntry[] {
    if (!fs.existsSync(this.groupsDir)) return [];
    const entries: GroupAttentionRuleEntry[] = [];
    try {
      for (const ent of fs.readdirSync(this.groupsDir, { withFileTypes: true })) {
        if (!ent.isFile() || !ent.name.endsWith(".attention.md")) continue;
        const gid = ent.name.slice(0, -".attention.md".length);
        if (!VALID_GROUP_ID_RE.test(gid)) continue;
        const parsed = this.get(gid);
        if (parsed.codewords.length > 0 || parsed.rules) {
          entries.push(parsed);
        }
      }
    } catch {
      /* ignore */
    }
    entries.sort((a, b) => a.groupId.localeCompare(b.groupId));
    return entries;
  }
}
