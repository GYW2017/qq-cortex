export const REPLY_PREFERENCE_TOPICS = [
  "篇幅",
  "语气",
  "结构",
  "举例",
  "解释深度",
  "互动",
  "语言",
  "称呼",
] as const;

export type ReplyPreferenceTopic = (typeof REPLY_PREFERENCE_TOPICS)[number];
export type ReplyPreferenceKind = "manual" | "explicit" | "inferred" | "pending";
export type ReplyPreferenceBasis = "explicit" | "inferred";

export interface ReplyPreferenceEntry {
  topic: ReplyPreferenceTopic;
  kind: ReplyPreferenceKind;
  text: string;
  evidenceMsgIds: string[];
}

export interface ReplyPreferenceDistillInput {
  topic: ReplyPreferenceTopic;
  basis: ReplyPreferenceBasis;
  text: string;
  msgId: string;
}

const VALID_TOPICS = new Set<string>(REPLY_PREFERENCE_TOPICS);

const KIND_LABELS: Record<ReplyPreferenceKind, string> = {
  manual: "手动偏好",
  explicit: "明确要求",
  inferred: "推断偏好",
  pending: "候选偏好",
};

const LABEL_TO_KIND: Record<string, ReplyPreferenceKind> = {
  手动偏好: "manual",
  本机纠正: "manual",
  明确要求: "explicit",
  本人明确要求: "explicit",
  推断偏好: "inferred",
  多次反馈推断: "inferred",
  候选偏好: "pending",
  待确认反馈: "pending",
};

export function isValidReplyPreferenceTopic(raw: unknown): raw is ReplyPreferenceTopic {
  return typeof raw === "string" && VALID_TOPICS.has(raw.trim());
}

function sanitizePrefText(raw: string): string {
  return [...String(raw ?? "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim()]
    .slice(0, 80)
    .join("");
}

function extractMsgIds(metaChunk: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of metaChunk.matchAll(/\bmsg:([A-Za-z0-9_-]{1,40})\b/g)) {
    const id = m[1]!;
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out.slice(-3);
}

/**
 * 解析人物卡 `## 回复偏好` 小节中的结构化偏好条目：
 * 行格式示例：
 * - `- [明确要求 | msg:41002] 结构：直接给结论和代码，不要列长清单`
 * - `- [候选偏好 | msg:41005] 篇幅：偏爱简短两句话以内`
 * - `- [推断偏好 | 证据:msg:41005,msg:41019] 篇幅：偏爱简短两句话以内`
 * - `- [手动偏好] 称呼：叫他老王`
 */
export function parseReplyPreferencesSection(sectionBody: string): ReplyPreferenceEntry[] {
  if (!sectionBody || !sectionBody.trim()) return [];
  const entriesByTopic = new Map<ReplyPreferenceTopic, ReplyPreferenceEntry>();
  const lineRe =
    /^\s*-\s*\[\s*([^|\]]+?)\s*(?:\|\s*([^\]]+))?\]\s*([^\s:：·]+)\s*[:：·]\s*(.+?)\s*$/;

  for (const rawLine of sectionBody.replace(/\r\n/g, "\n").split("\n")) {
    const m = lineRe.exec(rawLine);
    if (!m) continue;
    const rawKindLabel = m[1]!.trim();
    const metaPart = m[2] ?? "";
    const rawTopic = m[3]!.trim();
    const rawText = sanitizePrefText(m[4]!);
    const kind = LABEL_TO_KIND[rawKindLabel];
    if (!kind || !isValidReplyPreferenceTopic(rawTopic) || !rawText) continue;
    entriesByTopic.set(rawTopic, {
      topic: rawTopic,
      kind,
      text: rawText,
      evidenceMsgIds: extractMsgIds(metaPart),
    });
  }
  return [...entriesByTopic.values()];
}

export function serializeReplyPreferencesSection(
  entries: readonly ReplyPreferenceEntry[],
): string {
  const lines: string[] = [];
  for (const e of entries) {
    const cleanText = sanitizePrefText(e.text);
    if (!cleanText || !isValidReplyPreferenceTopic(e.topic)) continue;
    const label = KIND_LABELS[e.kind];
    const ids = [...new Set(e.evidenceMsgIds.filter(Boolean))].slice(-3);
    let tag = `[${label}]`;
    if (e.kind === "explicit" || e.kind === "pending") {
      if (ids.length > 0) {
        tag = `[${label} | ${ids.map((id) => `msg:${id}`).join(",")}]`;
      }
    } else if (e.kind === "inferred" && ids.length > 0) {
      tag = `[${label} | 证据:${ids.map((id) => `msg:${id}`).join(",")}]`;
    }
    lines.push(`- ${tag} ${e.topic}：${cleanText}`);
  }
  return lines.join("\n");
}

/**
 * 两段式证据晋升状态机（借鉴 Pot `reply-preferences.ts`）：
 * 1. `manual`（人工锁定）拥有最高优先级，绝不被自动蒸馏覆盖；
 * 2. `explicit`（本人明确要求，如“以后回我别铺垫”）经原话证据核验后 1 次立即生效，且不会被后续 `inferred` 降级覆盖；
 * 3. `inferred`（从反馈推断出的隐式偏好）：
 *    - 首次出现且只有 1 条 `msg:<id>` 证据时，仅存为 `pending`（候选偏好，不注入唤醒提示）；
 *    - 当后续另一条**不同 `msg:<id>`** 的独立发言再次佐证同一维度偏好（`uniqueMsgIds.length >= 2`）时，正式晋升为 `inferred` 生效！
 */
export function mergeReplyPreferenceUpdates(
  existing: readonly ReplyPreferenceEntry[],
  updates: readonly ReplyPreferenceDistillInput[],
): ReplyPreferenceEntry[] {
  const byTopic = new Map<ReplyPreferenceTopic, ReplyPreferenceEntry>();
  for (const item of existing) {
    byTopic.set(item.topic, {
      ...item,
      evidenceMsgIds: [...item.evidenceMsgIds],
    });
  }

  for (const upd of updates) {
    if (!isValidReplyPreferenceTopic(upd.topic)) continue;
    const text = sanitizePrefText(upd.text);
    const msgId = String(upd.msgId ?? "").trim();
    if (!text || !msgId) continue;

    const prior = byTopic.get(upd.topic);
    if (prior?.kind === "manual") {
      continue;
    }

    if (upd.basis === "explicit") {
      byTopic.set(upd.topic, {
        topic: upd.topic,
        kind: "explicit",
        text,
        evidenceMsgIds: [msgId],
      });
      continue;
    }

    // upd.basis === "inferred"
    if (prior?.kind === "explicit") {
      // 显式要求不被自动推断覆盖
      continue;
    }

    const mergedIds: string[] = [];
    for (const id of [...(prior?.evidenceMsgIds ?? []), msgId]) {
      if (id && !mergedIds.includes(id)) {
        mergedIds.push(id);
      }
    }
    const recentUniqueIds = mergedIds.slice(-3);
    if (recentUniqueIds.length >= 2) {
      byTopic.set(upd.topic, {
        topic: upd.topic,
        kind: "inferred",
        text,
        evidenceMsgIds: recentUniqueIds,
      });
    } else if (prior?.kind === "inferred") {
      // 历史已是生效推断偏好但缺少旧 msgId 元数据时保持原生效项
      continue;
    } else {
      byTopic.set(upd.topic, {
        topic: upd.topic,
        kind: "pending",
        text,
        evidenceMsgIds: recentUniqueIds,
      });
    }
  }

  return [...byTopic.values()];
}

/**
 * 撤回消息时同步回滚或降级 `## 回复偏好` 中的证据：
 * - 若 `inferred` 偏好撤回后剩余有效独立证据不足 2 条（剩 1 条），自动降级回 `pending` 停止生效；
 * - 若撤回后剩余 0 条证据（且非 `manual`），直接移除该条目。
 */
export function rollbackRecalledMsgFromPreferences(
  entries: readonly ReplyPreferenceEntry[],
  recalledMsgId: string,
): { next: ReplyPreferenceEntry[]; changed: boolean } {
  const cleanId = String(recalledMsgId ?? "").trim();
  if (!cleanId) return { next: [...entries], changed: false };

  let changed = false;
  const next: ReplyPreferenceEntry[] = [];
  for (const e of entries) {
    if (e.kind === "manual" || !e.evidenceMsgIds.includes(cleanId)) {
      next.push(e);
      continue;
    }
    changed = true;
    const remaining = e.evidenceMsgIds.filter((id) => id !== cleanId);
    if (remaining.length === 0) {
      continue;
    }
    if (e.kind === "inferred" && remaining.length < 2) {
      next.push({
        ...e,
        kind: "pending",
        evidenceMsgIds: remaining,
      });
    } else {
      next.push({
        ...e,
        evidenceMsgIds: remaining,
      });
    }
  }
  return { next, changed };
}

/**
 * 提取某位群友当前已正式生效的回复偏好摘要（自动忽略尚未满 2 次证据的 `pending` 候选偏好），
 * 供 `TurnQueue.buildWakePrompt` 注入速览便签。
 */
export function extractActiveReplyGuidanceFromPersonRaw(
  rawPersonMarkdown: string,
  maxChars = 160,
): string {
  if (!rawPersonMarkdown) return "";
  const match = /(?:^|\n)##\s+回复偏好\s*\n([\s\S]*?)(?=\n##\s+|\s*$)/.exec(
    rawPersonMarkdown.replace(/\r\n/g, "\n"),
  );
  if (!match?.[1]) return "";

  const entries = parseReplyPreferencesSection(match[1]);
  const explicitParts: string[] = [];
  const inferredParts: string[] = [];
  for (const e of entries) {
    if (e.kind === "manual" || e.kind === "explicit") {
      explicitParts.push(`${e.topic}·${e.text}`);
    } else if (e.kind === "inferred") {
      inferredParts.push(`${e.topic}·${e.text}`);
    }
  }
  if (explicitParts.length === 0 && inferredParts.length === 0) return "";

  const chunks: string[] = [];
  if (explicitParts.length > 0) {
    chunks.push(`本人明确要求: ${explicitParts.join("；")}`);
  }
  if (inferredParts.length > 0) {
    chunks.push(`习惯偏好: ${inferredParts.join("；")}`);
  }
  const joined = chunks.join(" ｜ ");
  return [...joined].length <= maxChars ? joined : `${[...joined].slice(0, maxChars).join("")}…`;
}
