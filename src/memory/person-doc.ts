import fs from "node:fs";
import path from "node:path";
import {
  parseReplyPreferencesSection,
  rollbackRecalledMsgFromPreferences,
  serializeReplyPreferencesSection,
} from "./reply-preferences.ts";

export interface PersonFrontmatterMeta {
  name: string;
  aliases: string[];
  relation: string;
}

interface MarkdownSection {
  heading: string;
  body: string;
}

const SCOPE_KEY_RE = /^(group|private):([1-9]\d{4,19})$/i;
const HEADING_SCOPE_RE = /^(?:(group|private):([1-9]\d{4,19})|群\s*([1-9]\d{4,19}))\b/i;

export const LAZY_OMISSION_RE =
  /(?:\.{3}|…)\s*(?:其余|以上|以下|之前|略|同上|保持不变|未变|省略)|\/\/\s*rest\s+unchanged|\[\s*(?:omitted|其余略|略|同上|保持不变)\s*\]/i;

export const MEMORY_SOFT_LIMITS = {
  groupNoteBytes: 6 * 1024,
  privateNoteBytes: 8 * 1024,
  personDocBytes: 4 * 1024,
} as const;

export const RECENT_TOPIC_TTL_DAYS = 7;

const DATED_RECENT_TOPIC_LINE_RE =
  /^\s*-\s*\[(?:近期\s*)?(\d{4}-\d{2}-\d{2})(?:\s*\|\s*msg:[^\]]+)?\]\s*.+$/;

/**
 * 自动剔除人物画像文本中已超过 `ttlDays`（默认 7 天）的临时近期话题行（形如 `- [近期 2026-12-10 | msg:123] ...`）：
 * 既避免几周前的随口计划/一时玩梗长期霸占印象卡槽位，又100%保留无有效期的长期稳定特征行。
 */
export function pruneExpiredRecentTopicsInText(
  text: string,
  nowMs = Date.now(),
  ttlDays = RECENT_TOPIC_TTL_DAYS,
): string {
  if (!text) return text;
  const ttlMs = ttlDays * 86_400_000;
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];

  for (const line of lines) {
    const m = DATED_RECENT_TOPIC_LINE_RE.exec(line);
    if (m) {
      const dateStr = m[1]!;
      const endOfDayMs = Date.parse(`${dateStr}T23:59:59+08:00`);
      if (Number.isFinite(endOfDayMs) && nowMs - endOfDayMs > ttlMs) {
        continue;
      }
    }
    kept.push(line);
  }

  // 若某个 `### 近期话题` 三级小节下的条目已全部自然过期，顺手收掉空标题
  const cleaned: string[] = [];
  for (let i = 0; i < kept.length; i++) {
    const cur = kept[i]!;
    if (/^###\s*近期话题\s*$/.test(cur.trim())) {
      let j = i + 1;
      while (j < kept.length && kept[j]!.trim() === "") j += 1;
      if (j >= kept.length || /^#{2,3}\s+/.test(kept[j]!.trim())) {
        i = j - 1;
        continue;
      }
    }
    cleaned.push(cur);
  }

  return cleaned.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function normalizeForExcerptMatch(input: string): string {
  return String(input ?? "")
    .normalize("NFKC")
    .replace(/\[(?:图片|表情包|商城表情|QQ表情|语音|短视频|引用|回复)[^\]]*\]/g, "")
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .toLowerCase();
}

/**
 * 校验蒸馏模型提交的人物画像更新是否具备该成员在本批记录中的真实原话证据：
 * - 拒绝凭他人转述、引用或模型脑补给未发言/未说过该话的群友贴标签；
 * - 校验通过时一并返回匹配到的原消息 `platform_msg_id`，供写入 `msg:<id>` 溯源锚点实现撤回联动回滚。
 */
export function verifySpeakerUtteranceEvidence(
  speakerMessages: ReadonlyArray<{ platform_msg_id: string; raw_text: string; rendered_text: string }>,
  evidenceExcerpt: string,
): { ok: boolean; matchedMsgId?: string; reason?: string } {
  if (speakerMessages.length === 0) {
    return { ok: false, reason: "该成员在本批未归档对话中无本人发言，禁止凭他人转述或脑补修改画像" };
  }
  const cleanExcerpt = String(evidenceExcerpt ?? "").trim();
  const normExcerpt = normalizeForExcerptMatch(cleanExcerpt);
  if ([...normExcerpt].length < 2) {
    return { ok: false, reason: "缺少有效的本人逐字原话依据 (evidence_excerpt 过短或为空)" };
  }
  for (const m of speakerMessages) {
    const normRaw = normalizeForExcerptMatch(m.raw_text);
    const normRendered = normalizeForExcerptMatch(m.rendered_text);
    if (
      (normRaw && normRaw.includes(normExcerpt)) ||
      (normRendered && normRendered.includes(normExcerpt))
    ) {
      return { ok: true, matchedMsgId: m.platform_msg_id };
    }
  }
  return {
    ok: false,
    reason: `原话证据核验失败：该成员本批发言中未找到引文 "${cleanExcerpt.slice(0, 36)}"`,
  };
}

/**
 * 人物画像 / 回复偏好“防整句照抄原话”反偷懒校验：
 * - 允许短词、称呼或经过第三人称抽象概括的特征（< 12 字短结论自动放行）；
 * - 拒绝直接将 >= 12 字的本人原话整句原封不动搬入画像结论，或套上引号当聊天摘抄本。
 */
export function isLazyVerbatimUtteranceCopy(
  conclusionText: string,
  speakerMessages: ReadonlyArray<{ raw_text: string; rendered_text: string }>,
  evidenceExcerpt?: string,
  opts?: { allowShortNames?: boolean },
): { isVerbatimCopy: boolean; reason?: string } {
  const raw = String(conclusionText ?? "").trim();
  if (!raw) return { isVerbatimCopy: false };

  const cleanLineForCheck = (line: string): string =>
    normalizeForExcerptMatch(
      line
        .replace(/^\s*[-*+]\s*/, "")
        .replace(/\[(?:近期\s*\d{4}-\d{2}-\d{2})?(?:\s*\|?\s*msg:[^\]]+)?\]/gi, ""),
    );

  if (opts?.allowShortNames && [...cleanLineForCheck(raw)].length <= 16) {
    return { isVerbatimCopy: false };
  }

  const utteranceNorms = speakerMessages
    .map((m) => normalizeForExcerptMatch(m.raw_text || m.rendered_text))
    .filter((u) => [...u].length >= 12);
  const excerptNorm = normalizeForExcerptMatch(evidenceExcerpt ?? "");
  const hasLongExcerpt = [...excerptNorm].length >= 12;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine || trimmedLine.startsWith("#")) continue;
    const claimNorm = cleanLineForCheck(trimmedLine);
    if ([...claimNorm].length < 12) continue;

    for (const utt of utteranceNorms) {
      if (claimNorm.includes(utt)) {
        return {
          isVerbatimCopy: true,
          reason: `反偷懒校验未通过：画像条目直接整句照搬了长度 >=12 字的聊天原话（"${trimmedLine.slice(0, 32)}…"），请提炼为精炼的第三人称特征总结`,
        };
      }
    }

    if (
      hasLongExcerpt &&
      claimNorm.includes(excerptNorm) &&
      (claimNorm === excerptNorm || /[「」『』“”"']/u.test(trimmedLine))
    ) {
      return {
        isVerbatimCopy: true,
        reason: `反偷懒校验未通过：画像条目直接套引号复读或原样照抄了引文摘录（"${trimmedLine.slice(0, 32)}…"），请做抽象概括`,
      };
    }
  }

  return { isVerbatimCopy: false };
}

const LEGACY_BOILERPLATE_HEADINGS = new Set([
  "群聊印象概要",
  "身份设定",
  "关系设定",
  "稳定了解",
  "相处偏好",
  "近期互动",
  "不确定信息",
  "维护备注",
]);

function parseInlineList(raw: string): string[] {
  const trimmed = raw.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!trimmed) return [];
  return trimmed
    .split(/[,，、;；]+/)
    .map((s) => s.trim().replace(/^['"]|['"]$/g, "").trim())
    .filter(Boolean);
}

export function parsePersonFrontmatter(raw: string): {
  meta: PersonFrontmatterMeta;
  frontmatterBlock: string;
  body: string;
} {
  const normalized = String(raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const empty: PersonFrontmatterMeta = { name: "", aliases: [], relation: "" };
  const match = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(normalized);
  if (!match) {
    return { meta: empty, frontmatterBlock: "", body: normalized };
  }

  const meta: PersonFrontmatterMeta = { name: "", aliases: [], relation: "" };
  const seenAliases = new Set<string>();
  for (const line of match[1]!.split("\n")) {
    const kv = /^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/.exec(line.trim());
    if (!kv) continue;
    const key = kv[1]!.toLowerCase();
    const val = kv[2]!.trim().replace(/^['"]|['"]$/g, "").trim();
    if (!val) continue;
    if (key === "name") {
      meta.name = [...val.replace(/\s+/g, " ")].slice(0, 40).join("");
    } else if (key === "relation") {
      meta.relation = [...val.replace(/\s+/g, " ")].slice(0, 120).join("");
    } else if (key === "aliases" || key === "alias") {
      for (const item of parseInlineList(kv[2]!)) {
        const clean = [...item.replace(/\s+/g, " ")].slice(0, 40).join("");
        const folded = clean.normalize("NFKC").toLowerCase().replace(/\s+/gu, "");
        if (!clean || !folded || seenAliases.has(folded)) continue;
        seenAliases.add(folded);
        meta.aliases.push(clean);
        if (meta.aliases.length >= 20) break;
      }
    }
  }
  const frontmatterBlock = `---\n${match[1]}\n---`;
  const body = normalized.slice(match[0].length);
  return { meta, frontmatterBlock, body };
}

function parseHeadingScopeKey(heading: string): string | null {
  const m = HEADING_SCOPE_RE.exec(heading.trim());
  if (!m) return null;
  if (m[3]) {
    return `group:${m[3]}`;
  }
  return `${m[1]!.toLowerCase()}:${m[2]}`;
}

function splitLevel2Sections(raw: string): {
  meta: PersonFrontmatterMeta;
  frontmatterBlock: string;
  bodyPreamble: string;
  sections: MarkdownSection[];
} {
  const { meta, frontmatterBlock, body } = parsePersonFrontmatter(raw);
  const lines = body.split("\n");
  const preambleLines: string[] = [];
  const sections: MarkdownSection[] = [];
  let current: { heading: string; lines: string[] } | null = null;

  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (current) {
        sections.push({ heading: current.heading, body: current.lines.join("\n").trim() });
      }
      current = { heading: m[1]!.trim(), lines: [] };
    } else if (current) {
      current.lines.push(line);
    } else {
      preambleLines.push(line);
    }
  }
  if (current) {
    sections.push({ heading: current.heading, body: current.lines.join("\n").trim() });
  }

  return {
    meta,
    frontmatterBlock,
    bodyPreamble: preambleLines.join("\n").trim(),
    sections,
  };
}

/**
 * 按当前会话作用域过滤人物笔记：
 * - 始终保留顶部 frontmatter、标题引言以及无群号绑定的通用小节（如 `## 基本印象` 或旧版通用画像）；
 * - 带有 `## group:<群号>` / `## private:<QQ>` 的小节，仅保留与当前 `scopeKey` 一致的小节，彻底阻断跨群串台；
 * - 主人私聊（`private:<ownerQq>`）拥有完整审阅视图，不做裁剪。
 */
export function filterPersonMarkdownForScope(
  raw: string,
  scopeKey: string,
  ownerQq?: string,
  nowMs = Date.now(),
): string {
  const cleanScope = scopeKey.trim().toLowerCase();
  if (!cleanScope) {
    return pruneExpiredRecentTopicsInText(String(raw ?? "").trim(), nowMs);
  }
  if (ownerQq && cleanScope === `private:${ownerQq}`) {
    return pruneExpiredRecentTopicsInText(String(raw ?? "").trim(), nowMs);
  }
  if (!SCOPE_KEY_RE.test(cleanScope)) {
    return pruneExpiredRecentTopicsInText(String(raw ?? "").trim(), nowMs);
  }

  const { frontmatterBlock, bodyPreamble, sections } = splitLevel2Sections(raw);
  const keptSections = sections
    .filter((sec) => {
      const secScope = parseHeadingScopeKey(sec.heading);
      if (!secScope) return true; // 通用印象小节对所有群可见
      return secScope === cleanScope;
    })
    .map((sec) => ({
      heading: sec.heading,
      body: pruneExpiredRecentTopicsInText(sec.body, nowMs),
    }))
    .filter((sec) => Boolean(sec.body));

  const blocks: string[] = [];
  if (frontmatterBlock) blocks.push(frontmatterBlock);
  if (bodyPreamble) blocks.push(bodyPreamble);
  for (const sec of keptSections) {
    blocks.push(sec.body ? `## ${sec.heading}\n\n${sec.body}` : `## ${sec.heading}`);
  }
  return blocks.join("\n\n").trim();
}

/** 供唤醒快照生成紧凑单行人物摘要（自动包含 frontmatter 关系与当前群印象，且隔离其他群小节） */
export function buildCompactPersonWakeSummary(
  raw: string,
  scopeKey: string,
  maxChars = 180,
): string {
  const filtered = filterPersonMarkdownForScope(raw, scopeKey);
  if (!filtered) return "";
  const { meta, sections, bodyPreamble } = splitLevel2Sections(filtered);
  const metaHints: string[] = [];
  if (meta.name) metaHints.push(meta.name);
  if (meta.relation) metaHints.push(`关系:${meta.relation}`);
  if (meta.aliases.length > 0) metaHints.push(`常称:${meta.aliases.slice(0, 4).join("/")}`);

  const nonPrefBody = [
    bodyPreamble,
    ...sections
      .filter((s) => s.heading !== "回复偏好")
      .map((s) => `## ${s.heading}\n${s.body}`),
  ].join("\n");

  const cleanBody = nonPrefBody
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(
      (l) =>
        l &&
        !l.startsWith("# ") &&
        l !== "# 人物画像" &&
        !l.startsWith("人物ID:") &&
        l !== "- 暂无" &&
        !l.startsWith("- 自动画像仅供内部参考"),
    )
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

  const combined = [metaHints.length > 0 ? `[${metaHints.join(" | ")}]` : "", cleanBody]
    .filter(Boolean)
    .join(" ");
  return [...combined].length <= maxChars
    ? combined
    : `${[...combined].slice(0, maxChars).join("")}…`;
}

/** 提取某个人物在当前群蒸馏前已有的通用印象与本群专属旧小节（供喂给蒸馏模型做无损增量合并） */
export function extractPersonExistingForDistill(
  raw: string,
  scopeKey: string,
  nowMs = Date.now(),
): {
  meta: PersonFrontmatterMeta;
  basicImpression: string;
  scopeNote: string;
  replyPreferencesRaw: string;
} {
  const cleanScope = scopeKey.trim().toLowerCase();
  const { meta, bodyPreamble, sections } = splitLevel2Sections(raw);
  let basicImpression = "";
  let scopeNote = "";
  let replyPreferencesRaw = "";
  const legacyNonEmpty: string[] = [];

  // 保留引言里手写的关键属性行（如 "- 固定关系：..."）
  for (const line of bodyPreamble.split("\n")) {
    const t = line.trim();
    if (t.startsWith("- ") && !t.includes("暂无")) {
      legacyNonEmpty.push(t);
    }
  }

  for (const sec of sections) {
    const secScope = parseHeadingScopeKey(sec.heading);
    if (secScope) {
      if (secScope === cleanScope) {
        scopeNote = pruneExpiredRecentTopicsInText(sec.body, nowMs);
      }
      continue;
    }
    if (sec.heading === "回复偏好") {
      replyPreferencesRaw = sec.body.trim();
      continue;
    }
    if (sec.heading === "基本印象") {
      basicImpression = pruneExpiredRecentTopicsInText(sec.body, nowMs);
    } else if (sec.body && sec.body !== "- 暂无" && sec.heading !== "维护备注") {
      const usefulLines = sec.body
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && l !== "- 暂无" && !l.startsWith("人物ID:") && l !== "# 人物画像");
      if (usefulLines.length > 0) {
        legacyNonEmpty.push(...usefulLines);
      }
    }
  }

  if (!basicImpression && legacyNonEmpty.length > 0) {
    basicImpression = [...new Set(legacyNonEmpty)].join("\n").slice(0, 800);
  }

  return { meta, basicImpression, scopeNote, replyPreferencesRaw };
}

/**
 * 无损局部拼接人物笔记：
 * - 100% 保留顶部 `---` frontmatter（固定称呼、同族哥哥/主人等核心关系永不被自动蒸馏冲掉）与引言手写设定；
 * - 100% 保留其他群的 `## group:<otherGid>` 小节不动；
 * - 仅原地更新 `## 基本印象` 与当前 `## <scopeKey>` 小节；若存在旧版全空 `- 暂无` 模板小节则顺手收敛清理。
 */
export function splicePersonScopeSection(opts: {
  existingRaw: string;
  qq: string;
  displayName?: string;
  scopeKey: string;
  nextBasicImpression?: string | null;
  nextScopeNote?: string | null;
  nextReplyPreferencesSection?: string | null;
}): string {
  const cleanScope = opts.scopeKey.trim().toLowerCase();
  if (!SCOPE_KEY_RE.test(cleanScope)) {
    throw new Error(`人物分节仅支持 group:<id> 或 private:<id>，收到: ${opts.scopeKey}`);
  }

  const parsed = splitLevel2Sections(opts.existingRaw);
  const titleName = parsed.meta.name || opts.displayName?.trim() || opts.qq;
  let preamble = parsed.bodyPreamble;
  if (!preamble) {
    preamble = `# ${titleName} (QQ: ${opts.qq})`;
  } else if (opts.displayName?.trim() && preamble.startsWith(`# ${opts.qq}`)) {
    preamble = preamble.replace(`# ${opts.qq}`, `# ${opts.displayName.trim()}`);
  }

  let sections = parsed.sections.map((s) => ({ ...s }));

  if (typeof opts.nextBasicImpression === "string" && opts.nextBasicImpression.trim()) {
    const cleanBasic = opts.nextBasicImpression.trim();
    // 已蒸馏出合并后的基本印象时，清理旧版迁移留下的空壳模板小节（保留自定义非模板小节与其他群小节）
    sections = sections.filter((s) => {
      if (parseHeadingScopeKey(s.heading)) return true;
      if (s.heading === "基本印象" || s.heading === "回复偏好") return true;
      return !LEGACY_BOILERPLATE_HEADINGS.has(s.heading);
    });
    const idx = sections.findIndex((s) => s.heading === "基本印象");
    if (idx >= 0) {
      sections[idx]!.body = cleanBasic;
    } else {
      sections.unshift({ heading: "基本印象", body: cleanBasic });
    }
  }

  if (opts.nextReplyPreferencesSection !== undefined) {
    const cleanPref =
      opts.nextReplyPreferencesSection === null ? "" : opts.nextReplyPreferencesSection.trim();
    const prefIdx = sections.findIndex((s) => s.heading === "回复偏好");
    if (cleanPref) {
      if (prefIdx >= 0) {
        sections[prefIdx]!.body = cleanPref;
      } else {
        const basicIdx = sections.findIndex((s) => s.heading === "基本印象");
        const insertAt = basicIdx >= 0 ? basicIdx + 1 : 0;
        sections.splice(insertAt, 0, { heading: "回复偏好", body: cleanPref });
      }
    } else if (prefIdx >= 0 && opts.nextReplyPreferencesSection === null) {
      sections.splice(prefIdx, 1);
    }
  }

  if (opts.nextScopeNote !== undefined) {
    const cleanNote = opts.nextScopeNote === null ? "" : opts.nextScopeNote.trim();
    const idx = sections.findIndex((s) => parseHeadingScopeKey(s.heading) === cleanScope);
    if (cleanNote) {
      if (idx >= 0) {
        sections[idx]!.heading = cleanScope;
        sections[idx]!.body = cleanNote;
      } else {
        sections.push({ heading: cleanScope, body: cleanNote });
      }
    } else if (idx >= 0 && opts.nextScopeNote === null) {
      sections.splice(idx, 1);
    }
  }

  const outBlocks: string[] = [];
  if (parsed.frontmatterBlock) outBlocks.push(parsed.frontmatterBlock);
  if (preamble) outBlocks.push(preamble);
  for (const sec of sections) {
    const prunedBody = pruneExpiredRecentTopicsInText(sec.body);
    if (!prunedBody) continue;
    outBlocks.push(`## ${sec.heading}\n\n${prunedBody}`);
  }
  return `${outBlocks.join("\n\n").trim()}\n`;
}

/**
 * 消息撤回联动记忆回滚：
 * 当群友或私聊对象撤回某条消息时，自动扫描其人物印象卡与当前会话记忆抽屉，
 * 精确剔除绑定了 `msg:<platformMsgId>` 证据锚点或直接引述了该条撤回原话的记忆条目，并递增版本号触发 FTS5 索引同步更新。
 */
export async function rollbackRecalledMessageFromMemory(opts: {
  memoryRoot: string;
  scopeKey: string;
  platformMsgId: string;
  senderId?: string;
  rawText?: string;
}): Promise<number> {
  const cleanMsgId = String(opts.platformMsgId ?? "").trim();
  if (!cleanMsgId) return 0;

  const escapedMsgId = cleanMsgId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const msgTagRe = new RegExp(`\\bmsg:${escapedMsgId}\\b`);
  const normRecalled = normalizeForExcerptMatch(String(opts.rawText ?? ""));
  const canMatchExcerpt = [...normRecalled].length >= 10;

  const targets: string[] = [];
  const cleanSender = String(opts.senderId ?? "").replace(/\D/g, "");
  if (cleanSender.length >= 5) {
    targets.push(path.join(opts.memoryRoot, "public", "people", `${cleanSender}.md`));
  }
  if (opts.scopeKey.startsWith("group:")) {
    const gid = opts.scopeKey.slice("group:".length);
    targets.push(path.join(opts.memoryRoot, "public", "groups", `${gid}.md`));
  } else if (opts.scopeKey.startsWith("private:")) {
    const uid = opts.scopeKey.slice("private:".length);
    targets.push(path.join(opts.memoryRoot, "private", uid, "notes.md"));
  }

  let removedCount = 0;
  for (const absPath of targets) {
    if (!fs.existsSync(absPath)) continue;
    await withMemoryPathLock(absPath, () => {
      if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) return;
      let raw = fs.readFileSync(absPath, "utf8");
      let fileChanged = false;

      // 对人物卡 `## 回复偏好` 先执行结构化证据回滚：多证据 `inferred` 撤回其中 1 条后平滑降级回 `pending` 而非误删剩余合法证据
      if (raw.includes("## 回复偏好")) {
        const split = splitLevel2Sections(raw);
        const prefSecIdx = split.sections.findIndex((s) => s.heading === "回复偏好");
        if (prefSecIdx >= 0) {
          const parsedPrefs = parseReplyPreferencesSection(split.sections[prefSecIdx]!.body);
          const rb = rollbackRecalledMsgFromPreferences(parsedPrefs, cleanMsgId);
          if (rb.changed) {
            fileChanged = true;
            removedCount += 1;
            const serialized = serializeReplyPreferencesSection(rb.next);
            if (serialized) {
              split.sections[prefSecIdx]!.body = serialized;
            } else {
              split.sections.splice(prefSecIdx, 1);
            }
            const rebuilt: string[] = [];
            if (split.frontmatterBlock) rebuilt.push(split.frontmatterBlock);
            if (split.bodyPreamble) rebuilt.push(split.bodyPreamble);
            for (const sec of split.sections) {
              rebuilt.push(sec.body ? `## ${sec.heading}\n\n${sec.body}` : `## ${sec.heading}`);
            }
            raw = `${rebuilt.join("\n\n").trim()}\n`;
          }
        }
      }

      const lines = raw.replace(/\r\n/g, "\n").split("\n");
      const kept: string[] = [];

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === "---" || /^\s*#/.test(line)) {
          kept.push(line);
          continue;
        }
        const hitById = msgTagRe.test(line);
        const hitByExcerpt =
          canMatchExcerpt && normalizeForExcerptMatch(line).includes(normRecalled);
        if (hitById || hitByExcerpt) {
          fileChanged = true;
          removedCount += 1;
          continue;
        }
        kept.push(line);
      }

      if (!fileChanged) return;
      const nextContent = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      const tmp = `${absPath}.recall.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${nextContent}\n`, "utf8");
      fs.renameSync(tmp, absPath);
      bumpMemoryFileRevision(absPath);
    });
  }

  return removedCount;
}

/** 蒸馏写回硬护栏：拦截空白覆写、偷懒省略占位符（“…其余同上/略”）、超硬上限与无归档体积骤降 */
export function validateMemoryRewrite(opts: {
  prevContent: string;
  nextContent: string;
  softLimitBytes: number;
  hasDiaryArchive?: boolean;
}): { ok: boolean; reason?: string } {
  const cleanNext = String(opts.nextContent ?? "").replace(/\r\n/g, "\n").trim();
  const cleanPrev = String(opts.prevContent ?? "").replace(/\r\n/g, "\n").trim();

  if (!cleanNext) {
    return { ok: false, reason: "拒绝将非空记忆便签覆写为空白" };
  }
  if (LAZY_OMISSION_RE.test(cleanNext)) {
    return { ok: false, reason: "输出包含偷懒省略占位符（如“其余同上/略”），已拒绝覆写保护旧记忆" };
  }

  const prevBytes = Buffer.byteLength(cleanPrev, "utf8");
  const nextBytes = Buffer.byteLength(cleanNext, "utf8");
  if (opts.softLimitBytes > 0) {
    const hardCap = Math.round(opts.softLimitBytes * 1.6);
    if (nextBytes > hardCap) {
      return { ok: false, reason: `更新后体积 (${nextBytes} B) 超出硬上限 (${hardCap} B)` };
    }
    if (
      prevBytes >= 300 &&
      prevBytes <= opts.softLimitBytes &&
      !opts.hasDiaryArchive &&
      nextBytes < prevBytes * 0.6
    ) {
      return {
        ok: false,
        reason: `旧便签未超限且无归档条目，但更新后体积骤降 (${prevBytes} B -> ${nextBytes} B)，疑似截断丢旧事，已拦截`,
      };
    }
  }
  return { ok: true };
}

function formatBackupStamp(now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/** 覆写现有记忆文件前，在 data/backups/memory_auto/ 下自动保存时间戳快照（保留最近 14 天，且位于 memory/ 外不污染检索） */
export function backupMemoryFilesBeforeWrite(
  backupRootDir: string,
  memoryRootDir: string,
  targetAbsPaths: string[],
  nowMs = Date.now(),
): string | null {
  const existingTargets = targetAbsPaths.filter((p) => {
    try {
      return fs.existsSync(p) && fs.statSync(p).isFile();
    } catch {
      return false;
    }
  });
  if (existingTargets.length === 0) return null;

  const baseDir = path.resolve(backupRootDir);
  const memRoot = path.resolve(memoryRootDir);
  const stamp = `${formatBackupStamp(new Date(nowMs))}_${process.pid}`;
  const snapDir = path.join(baseDir, stamp);

  for (const abs of existingTargets) {
    const rel = path.relative(memRoot, path.resolve(abs));
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    const dest = path.join(snapDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(abs, dest);
  }

  // 顺手清理超过 14 天的陈旧自动快照目录
  try {
    const ttlMs = 14 * 86_400_000;
    if (fs.existsSync(baseDir)) {
      for (const ent of fs.readdirSync(baseDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const full = path.join(baseDir, ent.name);
        const st = fs.statSync(full);
        if (nowMs - st.mtimeMs > ttlMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      }
    }
  } catch {
    // ignore cleanup error
  }

  return snapDir;
}

const memoryFileRevisions = new Map<string, number>();

function normalizeRevisionKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function getMemoryFileSnapshotVersion(absPath: string): string {
  const key = normalizeRevisionKey(absPath);
  const rev = memoryFileRevisions.get(key) ?? 0;
  try {
    const st = fs.statSync(absPath);
    return `${rev}:${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return `${rev}:absent`;
  }
}

export function bumpMemoryFileRevision(absPath: string): void {
  const key = normalizeRevisionKey(absPath);
  memoryFileRevisions.set(key, (memoryFileRevisions.get(key) ?? 0) + 1);
}

const memoryPathLocks = new Map<string, Promise<void>>();

export async function withMemoryPathLock<T>(absPath: string, fn: () => T | Promise<T>): Promise<T> {
  const key = normalizeRevisionKey(absPath);
  const prev = memoryPathLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => current, () => current);
  memoryPathLocks.set(key, chained);
  await prev.catch(() => {});
  try {
    return await fn();
  } finally {
    release();
    if (memoryPathLocks.get(key) === chained) {
      memoryPathLocks.delete(key);
    }
  }
}

