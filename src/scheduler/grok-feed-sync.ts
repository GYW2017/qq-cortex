import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig, ConfigManager } from "../config.ts";
import type { RuntimeDB } from "../db.ts";
import {
  buildQuotaResetWaveKey,
  grokCheckQuotaResets,
  grokGenerateMorningDigest,
  type GrokMorningDigestOutput,
  type GrokMorningDigestRequest,
  type GrokQuotaResetWatchOutput,
  type GrokQuotaResetWatchRequest,
  type QuotaResetTweetItem,
} from "../drivers/grok-search.ts";
import { schedulingMode, type AgentDriver } from "../drivers/types.ts";
import type { OneBotClient, OneBotSegment } from "../qq/onebot-client.ts";
import type { ActivityBus } from "../webui/activity-bus.ts";
import {
  readResilientJsonStateSync,
  writeResilientJsonStateSync,
} from "../utils/resilient-json-state.ts";

interface GrokSurfingItem {
  ts?: number | string;
  category?: string;
  title?: string;
  summary?: string;
  full_content?: string;
  url?: string;
}

interface GrokFeedFile {
  surfing?: GrokSurfingItem[];
  deliveries?: Array<Record<string, unknown>>;
}

interface SyncState {
  lastFeedMtimeMs: number;
  processedNewsTs: number[];
  lastKnownTunnelUrl: string;
  lastBridgeAlertMs: number;
  lastTunnelAlertMs?: number;
  tunnelOutageAlerted?: boolean;
  lastBriefDigestHash?: string;
  /** 已自动推送过早报的 "YYYY-MM-DD:groupId" 幂等键列表 */
  autoPushedBriefKeys?: string[];
  /** 已通过本机兜底生成并投递早报的北京时间日期 "YYYY-MM-DD" */
  lastLocalBriefDate?: string;
  localBriefAttemptDate?: string;
  localBriefAttempts?: number;
  lastLocalBriefAttemptMs?: number;
  /** X 官号额度重置盯梢持久化状态（推文 Snowflake ID 去重、巡检水位与 429 静默退避） */
  quotaWatchInitializedAtMs?: number;
  lastQuotaResetCheckMs?: number;
  lastQuotaResetHitMs?: number;
  lastQuotaResetSummary?: string;
  lastQuotaResetError?: string;
  quotaResetBackoffUntilMs?: number;
  seenQuotaResetStatusIds?: string[];
  /** 已播报过的波次状态键（`announce:<platform>:<waveId>` / `complete:<platform>:<waveId>`），防止同轮预告评论补充重复播报 */
  seenQuotaResetWaveKeys?: string[];
}

const BASELINE_KNOWN_QUOTA_STATUS_IDS = [
  "2136233307503525904",
  "2137338978378641753",
  "2137657618319728735",
  "2137685978311720999",
  "2137714741552595054",
  "2138086935554113935",
];

export function formatQuotaResetBroadcast(items: QuotaResetTweetItem[]): string {
  if (!items || items.length === 0) return "";
  const hasResetNow = items.some((it) => it.kind === "reset_now");
  const topTitle = hasResetNow ? "【⚡ AI 额度已重置】" : "【AI 额度重置排期预告】";
  const blocks = items.map((it) => {
    const platName =
      it.platform === "antigravity" ? "反重力 (Antigravity)" : "GPT / Codex";
    const badge =
      it.kind === "reset_announce" ? "📢 排期预告（尚未重置）" : "⚡ 额度已重置";
    return [
      `${badge}｜${platName}`,
      `官号：@${it.handle} · ${it.postedAtBj} (北京时间)`,
      `详情：${it.summaryZh}`,
      `原帖：${it.url}`,
    ].join("\n");
  });
  return `${topTitle}\n\n${blocks.join("\n\n")}`;
}

const BEIJING_OFFSET_MS = 8 * 3600_000;

export function formatBeijingDateStr(ms = Date.now()): string {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
}

export function getBeijingMinutesOfDay(ms = Date.now()): number {
  const d = new Date(ms + BEIJING_OFFSET_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
}

export function parseClockToMinutes(clock: string, fallback = 8 * 60 + 15): number {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(clock ?? "").trim());
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function resolveQuotaWatchActiveInterval(
  grokCfg: Pick<
    AppConfig["grok_sync"],
    | "quota_reset_watch_interval_min"
    | "quota_reset_peak_enabled"
    | "quota_reset_peak_window"
    | "quota_reset_peak_interval_min"
  >,
  nowMs = Date.now(),
): {
  activeIntervalMin: number;
  offPeakIntervalMin: number;
  peakIntervalMin: number;
  peakEnabled: boolean;
  peakWindow: string;
  inPeakWindow: boolean;
} {
  const offPeakIntervalMin = Math.max(2, Number(grokCfg.quota_reset_watch_interval_min) || 10);
  const peakIntervalMin = Math.max(2, Number(grokCfg.quota_reset_peak_interval_min) || 3);
  const peakEnabled = grokCfg.quota_reset_peak_enabled !== false;
  const peakWindow = String(grokCfg.quota_reset_peak_window || "05:00-10:30").trim();
  let inPeakWindow = false;
  if (peakEnabled) {
    const m = /^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/.exec(peakWindow);
    const startMins = m ? Number(m[1]) * 60 + Number(m[2]) : 5 * 60;
    const endMins = m ? Number(m[3]) * 60 + Number(m[4]) : 10 * 60 + 30;
    const curMins = getBeijingMinutesOfDay(nowMs);
    inPeakWindow =
      startMins <= endMins
        ? curMins >= startMins && curMins <= endMins
        : curMins >= startMins || curMins <= endMins;
  }
  return {
    activeIntervalMin: inPeakWindow ? peakIntervalMin : offPeakIntervalMin,
    offPeakIntervalMin,
    peakIntervalMin,
    peakEnabled,
    peakWindow,
    inPeakWindow,
  };
}

export interface TunnelLogHealth {
  hasLogEntries: boolean;
  everRegistered: boolean;
  connected: boolean;
  activeConnections: number;
  disconnectedSinceMs: number | null;
  disconnectedDurationMs: number;
  lastError: string;
}

/**
 * 解析 cloudflared JSON 日志（tunnel.log）的边缘连接健康度，解决“本机 :8766 存活但公网隧道边缘断死”的监控盲区。
 */
export function inspectTunnelLogHealth(logContent: string, nowMs = Date.now()): TunnelLogHealth {
  const activeConns = new Set<number>();
  let hasLogEntries = false;
  let everRegistered = false;
  let disconnectedSinceMs: number | null = null;
  let lastError = "";

  for (const rawLine of String(logContent ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const msg = typeof obj.message === "string" ? obj.message : "";
    if (!msg) continue;
    hasLogEntries = true;

    const parsedTime = typeof obj.time === "string" ? Date.parse(obj.time) : NaN;
    const lineTsMs = Number.isFinite(parsedTime) ? parsedTime : nowMs;
    const connIdx = typeof obj.connIndex === "number" ? obj.connIndex : 0;

    if (msg.includes("Registered tunnel connection")) {
      everRegistered = true;
      activeConns.add(connIdx);
      disconnectedSinceMs = null;
      lastError = "";
      continue;
    }

    if (
      msg.includes("Unregistered tunnel connection") ||
      msg.includes("Lost connection with the edge") ||
      msg.includes("Connection terminated")
    ) {
      activeConns.delete(connIdx);
      if (typeof obj.error === "string" && obj.error.trim()) {
        lastError = obj.error.trim().slice(0, 180);
      }
      if (activeConns.size === 0 && disconnectedSinceMs === null) {
        disconnectedSinceMs = lineTsMs;
      }
      continue;
    }

    if (
      msg.includes("Unable to establish connection with Cloudflare edge") ||
      msg.includes("Serve tunnel error")
    ) {
      if (typeof obj.error === "string" && obj.error.trim()) {
        lastError = obj.error.trim().slice(0, 180);
      }
      if (activeConns.size === 0 && disconnectedSinceMs === null) {
        disconnectedSinceMs = lineTsMs;
      }
    }
  }

  const connected = activeConns.size > 0;
  const disconnectedDurationMs =
    !connected && disconnectedSinceMs !== null ? Math.max(0, nowMs - disconnectedSinceMs) : 0;

  return {
    hasLogEntries,
    everRegistered,
    connected,
    activeConnections: activeConns.size,
    disconnectedSinceMs,
    disconnectedDurationMs,
    lastError,
  };
}

export function splitLongDmChunks(text: string, maxChars = 2800): string[] {
  const clean = String(text ?? "").trim();
  if (!clean) return [];
  if ([...clean].length <= maxChars) return [clean];

  const chunks: string[] = [];
  let current = "";
  for (const block of clean.split(/\n{2,}/)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const candidate = current ? `${current}\n\n${trimmed}` : trimmed;
    if ([...candidate].length <= maxChars) {
      current = candidate;
      continue;
    }
    if (current) {
      chunks.push(current);
      current = "";
    }
    if ([...trimmed].length <= maxChars) {
      current = trimmed;
      continue;
    }
    for (const line of trimmed.split(/\r?\n/)) {
      const nextLine = current ? `${current}\n${line}` : line;
      if ([...nextLine].length <= maxChars) {
        current = nextLine;
      } else {
        if (current) chunks.push(current);
        current = line.slice(0, maxChars);
      }
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function extractPlainTextFromSegments(message: unknown, rawFallback = ""): string {
  if (Array.isArray(message)) {
    return (message as OneBotSegment[])
      .map((s) => (s.type === "text" ? String(s.data?.text ?? "") : ""))
      .join("")
      .trim();
  }
  return String(rawFallback ?? "").trim();
}

const BRIEF_SUBBULLET_RE =
  /^\s*[-*•]\s*(?:\*\*)?(?:简讯|快讯|单行简讯)(?:\*\*)?\s*[：:]\s*(.+)$/;

const META_SUBBULLET_RE =
  /^\s*[-*•]\s*(?:\*\*)?(?:为什么重要|重要性|意义|影响|来源|参考来源|信息来源|时间|发布时间|确信度|可信度)(?:\*\*)?\s*[：:]/;

function cleanInlineNewsItemText(text: string): string {
  let out = text
    // 剥离括号内的来源/不确定度/单源待核尾巴
    .replace(
      /[（(][^）)]*(?:不确定[度程]*\s*[：:]|来源\s*[：:]|单源待核|未见公司官方确认)[^）)]*[）)]/g,
      "",
    )
    // 剥离句末非括号形式的“不确定程度：...”与“来源：...”
    .replace(/(?:^|[。；;\s])(?:不确定[度程]*|确信度|来源)\s*[：:][^\n]*$/g, "")
    // 剥离裸 URL
    .replace(/https?:\/\/[^\s)）\]>]+/gi, "")
    // 剥离 Markdown 粗体符号
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .trim();

  // 若整条只有标题且末尾残留孤立冒号，去掉末尾冒号
  out = out.replace(/[：:]\s*$/, "").trim();
  // 补齐或整理尾部标点空白
  out = out.replace(/\s+([。！？；，])/g, "$1");
  return out;
}

export interface ParsedMorningSection {
  title: string;
  items: Array<{ headline: string; detail: string; fullClean: string; brief?: string }>;
}

const BRIEF_DISTILL_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    sections: {
      type: "array",
      items: {
        type: "object",
        properties: {
          title: { type: "string" },
          bullets: { type: "array", items: { type: "string" } },
        },
        required: ["title", "bullets"],
      },
    },
  },
  required: ["sections"],
};

const SENSITIVE_BULLET_DETECT_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    sensitive_ids: {
      type: "array",
      items: { type: "integer" },
    },
  },
  required: ["sensitive_ids"],
};

/**
 * 识别 SnowLuma / NTQQ 群聊“服务端无回执静默吞包”或明确内容风控拦截错误
 * （如 `group message delivery was not confirmed: QQ returned no message receipt`）。
 * 注意：本地网络断连/HTTP 超时返回 false，避免在传输状态未明时盲目重发违反“宁漏勿重”。
 */
export function isQqGroupSilentDropError(err?: string): boolean {
  const msg = String(err ?? "").trim();
  if (!msg) return false;
  if (/AbortError|timed?\s*out|ECONNREFUSED|ECONNRESET|fetch failed|SnowLuma HTTP 5\d\d|WebSocket 未连接/i.test(msg)) {
    return false;
  }
  return /delivery was not confirmed|no message receipt|message receipt|敏感|风控|屏蔽|违禁|拦截/i.test(msg);
}

const QQ_GROUP_SENSITIVE_STRICT_RE =
  /习近平|习主席|习总书记|李强|赵乐际|王沪宁|蔡奇|丁薛祥|李希|韩正|李克强|胡锦涛|江泽民|温家宝|邓小平|毛泽东|彭丽媛|赖清德|蔡英文|萧美琴|达赖|班禅|法轮(?:功)?|天安门|六四|八九民运|白纸运动|四通桥/;

const QQ_GROUP_SENSITIVE_BROAD_RE = new RegExp(
  [
    QQ_GROUP_SENSITIVE_STRICT_RE.source,
    "中南海|政治局|中央军委|中纪委|国安部|中央财办|中央经济工作会议|全国人大|全国政协|国台办|台独|港独|藏独|疆独|维吾尔|集中营|靖国神社|反政府集会|反政府抗议|游行示威|流血冲突|政变|颜色革命|翻墙|防火墙|GFW",
  ].join("|"),
  "i",
);

export interface ParsedRenderedMorningBrief {
  headerLines: string[];
  sections: Array<{
    title: string;
    bullets: Array<{ globalId: number; text: string }>;
  }>;
  totalBullets: number;
}

export function parseRenderedMorningBrief(compactText: string): ParsedRenderedMorningBrief {
  const lines = String(compactText ?? "").split(/\r?\n/);
  const headerLines: string[] = [];
  const sections: ParsedRenderedMorningBrief["sections"] = [];
  let currentSec: { title: string; bullets: Array<{ globalId: number; text: string }> } | null = null;
  let globalId = 0;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (!currentSec && sections.length === 0 && /^【每日热讯/.test(trimmed)) {
      headerLines.push(trimmed);
      continue;
    }

    const secMatch = /^【([^】]+)】$/.exec(trimmed) || /^#{2,3}\s+(.+)$/.exec(trimmed);
    if (secMatch && !trimmed.startsWith("【每日热讯")) {
      currentSec = {
        title: secMatch[1]!.replace(/^[【[]|[】\]]$/g, "").trim(),
        bullets: [],
      };
      sections.push(currentSec);
      continue;
    }

    const bulletMatch = /^(?:(\d+)\.|[-*•])\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      if (!currentSec) {
        currentSec = { title: "", bullets: [] };
        sections.push(currentSec);
      }
      globalId += 1;
      currentSec.bullets.push({
        globalId,
        text: bulletMatch[2]!.trim(),
      });
      continue;
    }

    if (!currentSec && sections.length === 0) {
      headerLines.push(trimmed);
    }
  }

  return { headerLines, sections, totalBullets: globalId };
}

export function rebuildRenderedMorningBrief(
  parsed: ParsedRenderedMorningBrief,
  removeGlobalIds: ReadonlySet<number>,
): {
  sanitizedText: string;
  removedBullets: string[];
  remainingBullets: number;
} {
  const out: string[] = [];
  const removedBullets: string[] = [];
  let remainingBullets = 0;

  if (parsed.headerLines.length > 0) {
    out.push(...parsed.headerLines, "");
  }

  for (const sec of parsed.sections) {
    const kept: string[] = [];
    for (const b of sec.bullets) {
      if (removeGlobalIds.has(b.globalId)) {
        removedBullets.push(b.text);
      } else {
        kept.push(b.text);
      }
    }
    if (kept.length === 0) continue;
    remainingBullets += kept.length;
    if (sec.title) {
      out.push(`【${sec.title}】`);
    }
    kept.forEach((line, idx) => {
      out.push(`${idx + 1}. ${line}`);
    });
    out.push("");
  }

  return {
    sanitizedText: remainingBullets > 0 ? out.join("\n").trim() : "",
    removedBullets,
    remainingBullets,
  };
}

/**
 * 针对 QQ 群聊敏感词静默吞包的分级条目剔除器：
 * - `strict`（第 1 级）：仅精准剔除直呼政治领导人姓名等高确定性必吞条目，最大限度保留其余全部新闻并自动重排题号；
 * - `broad`（第 2 级）：在第 1 级仍被吞或未命中时，进一步剔除国内时政会议/机构、敏感地区及游行流血冲突类高风险条目，并可叠加模型判定的条目编号。
 */
export function stripQqGroupSensitiveMorningBullets(
  compactText: string,
  tier: "strict" | "broad" = "strict",
  extraRemoveIds?: Iterable<number>,
): {
  sanitizedText: string;
  removedBullets: string[];
  remainingBullets: number;
} {
  const parsed = parseRenderedMorningBrief(compactText);
  if (parsed.totalBullets === 0) {
    return { sanitizedText: "", removedBullets: [], remainingBullets: 0 };
  }

  const ruleRe = tier === "strict" ? QQ_GROUP_SENSITIVE_STRICT_RE : QQ_GROUP_SENSITIVE_BROAD_RE;
  const toRemove = new Set<number>();
  if (extraRemoveIds) {
    for (const id of extraRemoveIds) {
      if (Number.isInteger(id) && id >= 1 && id <= parsed.totalBullets) {
        toRemove.add(id);
      }
    }
  }
  for (const sec of parsed.sections) {
    for (const b of sec.bullets) {
      if (ruleRe.test(b.text)) {
        toRemove.add(b.globalId);
      }
    }
  }

  if (toRemove.size === 0) {
    return {
      sanitizedText: compactText.trim(),
      removedBullets: [],
      remainingBullets: parsed.totalBullets,
    };
  }
  return rebuildRenderedMorningBrief(parsed, toRemove);
}

function splitRawBulletHeadlineAndDetail(rawBulletBody: string): { headline: string; detail: string } {
  const trimmedBody = rawBulletBody.trim();
  // Grok 标准格式为 `**标题**：正文`（标题内部本身可能含冒号，优先按 `**：` 切分）
  const boldSplit = /^\*\*([\s\S]+?)\*\*\s*[：:]\s*([\s\S]*)$/.exec(trimmedBody);
  if (boldSplit) {
    return {
      headline: cleanInlineNewsItemText(boldSplit[1]!),
      detail: cleanInlineNewsItemText(boldSplit[2]!),
    };
  }
  // 兼容 `1. **标题。** 正文` 或 `- **标题** 正文`（句号在加粗块内、后接空格与正文）
  const boldSpaceSplit = /^\*\*([^*\n]{6,80}?)[。！？.!?]?\*\*\s+([\s\S]+)$/.exec(trimmedBody);
  if (boldSpaceSplit) {
    return {
      headline: cleanInlineNewsItemText(boldSpaceSplit[1]!),
      detail: cleanInlineNewsItemText(boldSpaceSplit[2]!),
    };
  }
  const cleaned = cleanInlineNewsItemText(rawBulletBody);
  const colonIdx = cleaned.search(/[：:]/);
  if (colonIdx > 0 && colonIdx <= 42) {
    return {
      headline: cleaned.slice(0, colonIdx).trim(),
      detail: cleaned.slice(colonIdx + 1).trim(),
    };
  }
  return { headline: cleaned, detail: "" };
}

function finalizeBriefSentence(text: string, maxChars = 92): string {
  let clean = cleanInlineNewsItemText(text).replace(/[；;，,\s]+$/, "").trim();
  if (!clean) return "";
  if ([...clean].length > maxChars) {
    clean = `${[...clean].slice(0, maxChars - 1).join("").replace(/[；;，,、\s]+$/, "")}…`;
  }
  return /[。！？!?…]$/.test(clean) ? clean : `${clean}。`;
}

function condenseHeadlineAndDetail(headline: string, detail: string, maxChars = 68): string {
  const h = headline.replace(/[。；;，,\s]+$/, "").trim();
  const hLen = [...h].length;
  // 当无原生 `- 简讯：` 走历史兜底且标题本身已是完整长句 (>=21字) 时，直接保留原完整标题句，不拼尾句
  if (!detail || hLen >= 21) {
    return finalizeBriefSentence(h, Math.max(maxChars, 76));
  }

  // 仅从正文首句开头提取完整语义（绝不跳过首句主语去后面按逗号乱抠孤立残句）
  const firstSentence = (detail.split(/[。！？!?]+/)[0] ?? "")
    .replace(/[；;，,\s]+$/, "")
    .trim();
  if (!firstSentence) {
    return finalizeBriefSentence(h, Math.max(maxChars, 76));
  }

  const hNorm = h.toLowerCase().replace(/[\s\p{P}]+/gu, "");
  const computeOverlap = (cand: string): number => {
    const cNorm = cand.toLowerCase().replace(/[\s\p{P}]+/gu, "");
    if (!cNorm) return 1;
    if (hNorm.includes(cNorm)) return 1;
    let hit = 0;
    for (const ch of cNorm) {
      if (hNorm.includes(ch)) hit += 1;
    }
    return hit / cNorm.length;
  };

  // 1. 首选：若「标题：首句完整句」总长在预算内且首句不是标题同义复读，整句保留不截碎
  const fullCombined = `${h}：${firstSentence}`;
  if ([...fullCombined].length <= maxChars && computeOverlap(firstSentence) <= 0.65) {
    return finalizeBriefSentence(fullCombined, maxChars + 6);
  }

  // 2. 次选：当标题本身只是短议题名（<=20字，如「值得继续看」议题短语）但首句较长时，仅从首句开头顺序取前 1~2 个主谓完整的分句
  if (hLen <= 20) {
    const clauses = firstSentence
      .split(/[；;，,]+/)
      .map((c) => c.trim())
      .filter(Boolean);
    let prefix = "";
    for (const cl of clauses) {
      const next = prefix ? `${prefix}，${cl}` : cl;
      const candidate = `${h}：${next}`;
      if ([...candidate].length > maxChars) break;
      prefix = next;
    }
    if (prefix && [...prefix].length >= 8 && !/(?:称|表示|指出|认为|透露|宣布)$/.test(prefix)) {
      const candidate = `${h}：${prefix}`;
      if (computeOverlap(prefix) <= 0.65) {
        return finalizeBriefSentence(candidate, maxChars + 6);
      }
    }
  }

  return finalizeBriefSentence(h, Math.max(maxChars, 76));
}

export function parseMorningNewsSections(rawDigest: string): {
  headerTitle: string;
  sections: ParsedMorningSection[];
} {
  const src = String(rawDigest ?? "").trim();
  if (!src) return { headerTitle: "", sections: [] };

  const lines = src.split(/\r?\n/);
  let headerTitle = "";
  let currentTitle = "";
  let currentItems: Array<{ headline: string; detail: string; fullClean: string; brief?: string }> = [];
  const sections: ParsedMorningSection[] = [];

  const flush = () => {
    if (currentItems.length === 0) return;
    sections.push({
      title: currentTitle || "今日要闻",
      items: currentItems,
    });
    currentItems = [];
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    if (
      trimmed.startsWith("# 每日热讯与冲浪见闻") ||
      trimmed.startsWith("> completeness:") ||
      trimmed.startsWith("## 早八点《每日热讯》") ||
      /^说明\s*[：:]/.test(trimmed)
    ) {
      continue;
    }

    const briefSubMatch = BRIEF_SUBBULLET_RE.exec(rawLine);
    if (briefSubMatch) {
      if (currentItems.length > 0) {
        const cleanBrief = finalizeBriefSentence(briefSubMatch[1]!, 96);
        if (cleanBrief) {
          currentItems[currentItems.length - 1]!.brief = cleanBrief;
        }
      }
      continue;
    }

    if (META_SUBBULLET_RE.test(rawLine)) {
      continue;
    }

    if (!headerTitle && (/^#\s*每日热讯/.test(trimmed) || /^【每日热讯/.test(trimmed))) {
      const cleanedHdr = trimmed
        .replace(/^#+\s*/, "")
        .replace(/（北京时间）|\(北京时间\)/g, "")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .trim();
      headerTitle = cleanedHdr.startsWith("【") ? cleanedHdr : `【${cleanedHdr}】`;
      continue;
    }

    const secMatch = /^#{2,3}\s+(.+)$/.exec(trimmed) || /^【([^】]+)】$/.exec(trimmed);
    if (secMatch && !trimmed.startsWith("【每日热讯")) {
      flush();
      currentTitle = secMatch[1]!
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/^[【[]|[】\]]$/g, "")
        .trim();
      continue;
    }

    const bulletMatch = /^(?:[-*•]|\d+\.)\s+(.+)$/.exec(trimmed);
    if (bulletMatch) {
      if (/^\s{2,}[-*•]\s+/.test(rawLine)) {
        continue;
      }
      const { headline, detail } = splitRawBulletHeadlineAndDetail(bulletMatch[1]!);
      const fullClean = cleanInlineNewsItemText(bulletMatch[1]!);
      if (headline) {
        currentItems.push({ headline, detail, fullClean });
      }
    }
  }

  flush();
  return { headerTitle, sections };
}

export function renderMorningBriefSections(
  headerTitle: string,
  sections: Array<{ title: string; bullets: string[] }>,
): string {
  const out: string[] = [];
  if (headerTitle) {
    out.push(headerTitle, "");
  }
  for (const sec of sections) {
    if (!sec.bullets || sec.bullets.length === 0) continue;
    if (sec.title) {
      out.push(`【${sec.title.replace(/^[【[]|[】\]]$/g, "").trim()}】`);
    }
    sec.bullets.forEach((b, idx) => {
      const cleanLine = cleanInlineNewsItemText(b).replace(/^(?:\d+\.\s*|[-*•]\s*)/, "");
      if (cleanLine) {
        out.push(`${idx + 1}. ${cleanLine}`);
      }
    });
    out.push("");
  }
  return out.join("\n").trim();
}

/**
 * 将 Grok 早 8 点完整《每日热讯》提取/浓缩为 850～1,150 字左右的单气泡简略版（零漏条）：
 * - 优先直接采用 Grok 原生撰写的每条 `- 简讯：`（45～70 字自然通顺成品短讯，零二次切句语病）；
 * - 若历史归档或外部源未带 `- 简讯：`，回退为无损首句提取（绝不按逗号乱拼残句），并剥离「为什么重要」「来源」「时间」「确信度」及裸 URL。
 */
export function buildCompactMorningNews(rawDigest: string): string {
  const { headerTitle, sections } = parseMorningNewsSections(rawDigest);
  if (sections.length === 0) {
    const src = String(rawDigest ?? "").trim();
    if (!src) return "";
    return src
      .split(/\r?\n/)
      .filter((l) => !META_SUBBULLET_RE.test(l) && !BRIEF_SUBBULLET_RE.test(l) && !/^说明\s*[：:]/.test(l.trim()))
      .map((l) => cleanInlineNewsItemText(l))
      .filter(Boolean)
      .join("\n")
      .slice(0, 1200)
      .trim();
  }

  const totalItems = sections.reduce((acc, s) => acc + s.items.length, 0);
  // 无原生 `- 简讯：` 时的兜底单条字数预算（整篇单气泡约 850~1,150 字）
  const perItemBudget = Math.max(48, Math.min(72, Math.floor(1020 / Math.max(1, totalItems))));

  return renderMorningBriefSections(
    headerTitle,
    sections.map((sec) => ({
      title: sec.title,
      bullets: sec.items.map((it) =>
        it.brief && [...it.brief].length >= 16
          ? it.brief
          : condenseHeadlineAndDetail(it.headline, it.detail, perItemBudget),
      ),
    })),
  );
}

export class GrokFeedSync {
  private readonly configMgr: ConfigManager;
  private readonly db: RuntimeDB;
  private readonly onebot: OneBotClient;
  private readonly driver: AgentDriver;
  private readonly memoryRoot: string;
  private readonly statePath: string;
  private readonly activityBus?: ActivityBus;
  private readonly generateMorningDigest: (
    req: GrokMorningDigestRequest,
  ) => Promise<GrokMorningDigestOutput>;
  private readonly checkQuotaResets: (
    req: GrokQuotaResetWatchRequest,
  ) => Promise<GrokQuotaResetWatchOutput>;
  private readonly nowFn: () => number;
  private pollTimer: NodeJS.Timeout | null = null;
  private startupFallbackTimer: NodeJS.Timeout | null = null;
  private startupQuotaWatchTimer: NodeJS.Timeout | null = null;
  private quotaTimer: NodeJS.Timeout | null = null;
  private feedWatcher: fs.FSWatcher | null = null;
  private feedWatchDebounce: NodeJS.Timeout | null = null;
  private syncing = false;
  private pendingResync = false;
  private generatingLocalBrief = false;
  private checkingQuotaResets = false;
  private state: SyncState;

  constructor(opts: {
    configMgr: ConfigManager;
    db: RuntimeDB;
    onebot: OneBotClient;
    driver: AgentDriver;
    memoryRoot: string;
    stateDir: string;
    activityBus?: ActivityBus;
    generateMorningDigest?: (req: GrokMorningDigestRequest) => Promise<GrokMorningDigestOutput>;
    checkQuotaResets?: (req: GrokQuotaResetWatchRequest) => Promise<GrokQuotaResetWatchOutput>;
    nowFn?: () => number;
  }) {
    this.configMgr = opts.configMgr;
    this.db = opts.db;
    this.onebot = opts.onebot;
    this.driver = opts.driver;
    this.memoryRoot = path.resolve(opts.memoryRoot);
    this.statePath = path.join(path.resolve(opts.stateDir), "grok_sync_state.json");
    this.activityBus = opts.activityBus;
    this.generateMorningDigest = opts.generateMorningDigest ?? grokGenerateMorningDigest;
    this.checkQuotaResets = opts.checkQuotaResets ?? grokCheckQuotaResets;
    this.nowFn = opts.nowFn ?? Date.now;
    this.state = this.loadState();
    this.ensureQuotaWatchInitialized();
  }

  private ensureQuotaWatchInitialized(): void {
    const seen = new Set<string>(this.state.seenQuotaResetStatusIds ?? []);
    let changed = false;
    for (const id of BASELINE_KNOWN_QUOTA_STATUS_IDS) {
      if (!seen.has(id)) {
        seen.add(id);
        changed = true;
      }
    }
    if (!this.state.quotaWatchInitializedAtMs) {
      // 首次启用水位设为当前时刻前 2 小时，既避免把历史旧推文当成新重置刷屏，又能兜住刚发不久的动态
      this.state.quotaWatchInitializedAtMs = this.nowFn() - 2 * 3600_000;
      changed = true;
    }
    if (changed) {
      this.state.seenQuotaResetStatusIds = [...seen].slice(-200);
      this.saveState();
    }
  }

  private loadState(): SyncState {
    return readResilientJsonStateSync<SyncState>(this.statePath, {
      fallback: () => ({
        lastFeedMtimeMs: 0,
        processedNewsTs: [],
        lastKnownTunnelUrl: "",
        lastBridgeAlertMs: 0,
      }),
      validate: (parsed) => {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
        return parsed as SyncState;
      },
      onRecovered: ({ reason, corruptBackupPath, usedLastGood }) => {
        const msg = usedLastGood
          ? `[GrokFeedSync] 检测到 grok_sync_state.json 异常 (${reason})，已保留损坏备份${corruptBackupPath ? ` (${path.basename(corruptBackupPath)})` : ""}并从 .last-good.json 无损恢复去重水位`
          : `[GrokFeedSync] 检测到 grok_sync_state.json 损坏 (${reason}) 且无可用快照，已保留损坏备份并重置初始状态`;
        console.warn(msg);
        this.activityBus?.push({ kind: "system", summary: msg });
      },
    });
  }

  private saveState(): void {
    writeResilientJsonStateSync(this.statePath, this.state);
  }

  start(): void {
    this.stop();
    const cfg = this.configMgr.snapshot.config;

    // 启动时立即同步一次热讯与配额
    void this.syncFeedOnce();
    void this.pollQuotaAndAlertOnce();

    if (cfg.grok_sync.enabled || cfg.grok_sync.quota_reset_watch_enabled) {
      this.ensureTimersRunning();

      // 实时监听 feed.json 目录变更：Grok 私发给主人的同一秒即刻触发群聊早报同步推送
      const feedPath = cfg.grok_sync.feed_json_path;
      const feedDir = feedPath ? path.dirname(path.resolve(feedPath)) : "";
      const feedBase = feedPath ? path.basename(feedPath).toLowerCase() : "";
      if (feedDir && fs.existsSync(feedDir)) {
        try {
          this.feedWatcher = fs.watch(feedDir, (_evt, filename) => {
            if (filename && !String(filename).toLowerCase().startsWith(feedBase)) {
              return;
            }
            if (this.feedWatchDebounce) clearTimeout(this.feedWatchDebounce);
            this.feedWatchDebounce = setTimeout(() => {
              this.feedWatchDebounce = null;
              void this.syncFeedOnce();
            }, 450);
          });
        } catch {
          // fallback cleanly to pollTimer
        }
      }
    }

    this.quotaTimer = setInterval(() => {
      void this.pollQuotaAndAlertOnce();
    }, cfg.models.quota_poll_interval_sec * 1000);
  }

  ensureTimersRunning(): void {
    const cfg = this.configMgr.snapshot.config;
    if (!cfg.grok_sync.enabled && !cfg.grok_sync.quota_reset_watch_enabled) {
      return;
    }
    if (!this.startupFallbackTimer && cfg.grok_sync.enabled) {
      this.startupFallbackTimer = setTimeout(() => {
        this.startupFallbackTimer = null;
        void this.checkBridgeAndTunnelOnce();
        void this.maybeRunLocalMorningBriefFallback();
      }, 3000);
    }
    if (!this.startupQuotaWatchTimer && cfg.grok_sync.quota_reset_watch_enabled) {
      this.startupQuotaWatchTimer = setTimeout(() => {
        this.startupQuotaWatchTimer = null;
        void this.maybeRunQuotaResetWatch();
      }, 8000);
    }
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        const live = this.configMgr.snapshot.config;
        if (live.grok_sync.enabled) {
          void this.syncFeedOnce();
          void this.checkBridgeAndTunnelOnce();
          void this.maybeRunLocalMorningBriefFallback();
        }
        if (live.grok_sync.quota_reset_watch_enabled) {
          void this.maybeRunQuotaResetWatch();
        }
      }, cfg.grok_sync.poll_interval_sec * 1000);
    }
  }

  stop(): void {
    if (this.startupFallbackTimer) {
      clearTimeout(this.startupFallbackTimer);
      this.startupFallbackTimer = null;
    }
    if (this.startupQuotaWatchTimer) {
      clearTimeout(this.startupQuotaWatchTimer);
      this.startupQuotaWatchTimer = null;
    }
    if (this.feedWatchDebounce) {
      clearTimeout(this.feedWatchDebounce);
      this.feedWatchDebounce = null;
    }
    if (this.feedWatcher) {
      try {
        this.feedWatcher.close();
      } catch {
        // ignore
      }
      this.feedWatcher = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.quotaTimer) {
      clearInterval(this.quotaTimer);
      this.quotaTimer = null;
    }
  }

  private async notifyOwnerDm(text: string): Promise<void> {
    const ownerQq = this.configMgr.snapshot.config.bot.owner_qq;
    const chunks = splitLongDmChunks(text, 2800);
    for (let i = 0; i < chunks.length; i++) {
      if (i > 0) await sleep(800);
      await this.onebot.sendPrivateSegments(ownerQq, [{ type: "text", data: { text: chunks[i]! } }]);
    }
  }

  async pollQuotaAndAlertOnce(): Promise<void> {
    const status = await this.driver.pollQuota();
    if (!status) return;
    if (status.resetAlerts.length > 0) {
      const msg = `【配额重置提醒】检测到本地模型配额已回血：\n${status.resetAlerts.join("\n")}`;
      await this.notifyOwnerDm(msg);
    }
  }

  /** ISS-04: 早8点热讯完整正文通过 SnowLuma get_group_msg_history 回填，解决 feed.json 500字截断与 reportSelfMessage=false */
  private async pullFullMorningNewsFromGroup(newsTsSec: number): Promise<{
    fullText: string;
    completeness: "full" | "summary_only";
  }> {
    const cfg = this.configMgr.snapshot.config;
    const selfQq = cfg.bot.self_qq;
    const groupsToTry = [cfg.grok_sync.primary_news_group, cfg.grok_sync.fallback_news_group].filter(
      Boolean,
    );

    for (const gid of groupsToTry) {
      const history = await this.onebot.fetchGroupHistory(gid, 25);
      if (history.length === 0) continue;

      const seenMsgIds = new Set<string>();
      const matchedChunks: Array<{ msgId: string; timeSec: number; seq: number; text: string }> = [];

      for (const m of history) {
        const senderId = String(m.user_id ?? (m.sender as Record<string, unknown> | undefined)?.user_id ?? "");
        if (senderId !== selfQq) continue;
        const msgId = String(m.message_id ?? "");
        if (!msgId || seenMsgIds.has(msgId)) continue;
        const timeSec = Number(m.time ?? 0);
        if (newsTsSec > 0 && Math.abs(timeSec - newsTsSec) > 300) continue;

        const txt = extractPlainTextFromSegments(m.message, String(m.raw_message ?? ""));
        if (!txt) continue;
        seenMsgIds.add(msgId);
        matchedChunks.push({
          msgId,
          timeSec,
          seq: Number(m.message_seq ?? 0),
          text: txt,
        });
      }

      if (matchedChunks.length > 0) {
        matchedChunks.sort((a, b) => a.timeSec - b.timeSec || a.seq - b.seq);
        const joined = matchedChunks.map((c) => c.text).join("\n\n").trim();

        // 顺手回填进两个播报群的本地 messages 表，让群友追问早报细节时机器人自己的发言上下文无缝衔接
        for (const targetGid of groupsToTry) {
          for (const c of matchedChunks) {
            this.db.insertMessage({
              scope_key: `group:${targetGid}`,
              platform_msg_id: `groknews_${targetGid}_${c.msgId}`,
              sender_id: selfQq,
              sender_name: cfg.bot.primary_name,
              is_bot: 1,
              is_self: 1,
              raw_text: c.text,
              rendered_text: c.text,
              media_json: "[]",
              ts_ms: c.timeSec * 1000,
            });
          }
        }

        return { fullText: joined, completeness: "full" };
      }
    }

    return { fullText: "", completeness: "summary_only" };
  }

  async forceSyncNow(): Promise<void> {
    this.state.lastFeedMtimeMs = 0;
    await this.syncFeedOnce();
  }

  /**
   * 每天仅对新早报调用 1 次轻量无状态模型，把全部条目逐条浓缩为 24～34 字的单句极简快讯（总长 500～650 字，不漏条）。
   * 若模型不可用、处于紧急配额或校验不满足零漏条约束，自动回退至本地确定性浓缩结果。
   */
  private async distillMorningBriefWithModel(rawDigest: string): Promise<string | null> {
    const quotaMode = schedulingMode(this.driver);
    if (quotaMode === "emergency") return null;

    const { headerTitle, sections } = parseMorningNewsSections(rawDigest);
    const inTotalItems = sections.reduce((acc, s) => acc + s.items.length, 0);
    if (inTotalItems === 0) return null;

    const perItemTarget = Math.max(45, Math.min(68, Math.floor(960 / inTotalItems)));
    const sourceText = sections
      .map(
        (sec) =>
          `## ${sec.title}\n` +
          sec.items.map((it, idx) => `${idx + 1}. ${it.fullClean}`).join("\n"),
      )
      .join("\n\n");

    const prompt = [
      "你是早报简讯浓缩器。请把下方早报的每一个板块、每一条新闻逐一浓缩成单条通顺简讯。",
      "硬性要求：",
      `1. 必须保留所有板块（如 今日要闻、AI 专题、值得继续看）及板块内的全部 ${inTotalItems} 条新闻，按原顺序一一对应，严禁遗漏或合并任何一条。`,
      `2. 每条浓缩为 1~2 句干净通顺、主谓完整的大白话陈述句（统一用阿拉伯数字，每条控制在 ${perItemTarget - 8}～${perItemTarget + 8} 字左右，以句号结尾）。`,
      "3. 保留最核心的主体、关键动作与核心数字，不带网址、不带“据某某媒体报道”、不带确信度或重要性点评，绝不编造原稿没有的事实。",
      "4. 整篇最终总字数控制在 850～1150 字之间。",
      "",
      "【待浓缩早报原稿】",
      sourceText,
    ].join("\n");

    try {
      const res = await this.driver.runOneShotJson<{
        sections?: Array<{ title?: string; bullets?: string[] }>;
      }>(prompt, BRIEF_DISTILL_SCHEMA, undefined, "brief");

      if (!res || !Array.isArray(res.sections) || res.sections.length !== sections.length) {
        return null;
      }

      const normalized: Array<{ title: string; bullets: string[] }> = [];
      let outCount = 0;
      for (let i = 0; i < sections.length; i++) {
        const origSec = sections[i]!;
        const candSec = res.sections[i];
        const bullets = Array.isArray(candSec?.bullets)
          ? candSec.bullets.map((b) => String(b ?? "").trim()).filter(Boolean)
          : [];
        if (bullets.length !== origSec.items.length) {
          return null;
        }
        outCount += bullets.length;
        normalized.push({ title: origSec.title, bullets });
      }
      if (outCount !== inTotalItems) return null;

      const rendered = renderMorningBriefSections(headerTitle, normalized);
      const charLen = [...rendered].length;
      if (!rendered || charLen > 1450 || /https?:\/\//i.test(rendered)) {
        return null;
      }
      return rendered;
    } catch {
      return null;
    }
  }

  private async detectSensitiveBulletIdsWithModel(compactText: string): Promise<number[]> {
    const quotaMode = schedulingMode(this.driver);
    if (quotaMode === "emergency") return [];

    const parsed = parseRenderedMorningBrief(compactText);
    if (parsed.totalBullets === 0) return [];

    const numberedList: string[] = [];
    for (const sec of parsed.sections) {
      for (const b of sec.bullets) {
        numberedList.push(`[#${b.globalId}] (${sec.title || "要闻"}) ${b.text}`);
      }
    }

    const prompt = [
      "以下是一份准备发往腾讯 QQ 群聊的纯文本早报，刚刚触发了 QQ 群聊关键词静默吞包拦截（无回执）。",
      "请从下方编号条目中找出最可能触发国内 QQ 群聊涉政/领导人/敏感事件/暴力冲突关键词风控的条目编号（返回整数数组 sensitive_ids，只挑真正高风险的 1～4 条，纯科技商业条目不要误删）。",
      "",
      ...numberedList,
    ].join("\n");

    try {
      const res = await this.driver.runOneShotJson<{ sensitive_ids?: number[] }>(
        prompt,
        SENSITIVE_BULLET_DETECT_SCHEMA,
        undefined,
        "brief",
      );
      if (!res || !Array.isArray(res.sensitive_ids)) return [];
      return res.sensitive_ids
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= parsed.totalBullets);
    } catch {
      return [];
    }
  }

  private persistSanitizedGroupBrief(dateStr: string, sanitizedText: string): void {
    if (!sanitizedText) return;
    try {
      const surfingDir = path.join(this.memoryRoot, "public", "surfing");
      fs.mkdirSync(surfingDir, { recursive: true });
      for (const targetBrief of [
        path.join(surfingDir, `group_brief_${dateStr}.md`),
        path.join(surfingDir, "latest_group_brief.md"),
      ]) {
        const bTmp = `${targetBrief}.${process.pid}.tmp`;
        fs.writeFileSync(bTmp, sanitizedText + "\n", "utf8");
        fs.renameSync(bTmp, targetBrief);
      }
    } catch {
      // ignore disk cache refresh error
    }
  }

  private async autoPushBriefToConfiguredGroups(dateStr: string, compactText: string): Promise<void> {
    const cfg = this.configMgr.snapshot.config;
    if (!cfg.network.outbound_enabled) return;
    const rawGroups = cfg.grok_sync.auto_brief_groups ?? [];
    const blockedSet = new Set(cfg.gate.blocked_groups);
    const silentSet = new Set(cfg.gate.silent_groups);
    const targetGroups = [...new Set(rawGroups.map((g) => String(g ?? "").trim()))].filter(
      (g) => /^\d{4,20}$/.test(g) && !blockedSet.has(g) && !silentSet.has(g),
    );
    if (targetGroups.length === 0 || !compactText) return;

    const pushedSet = new Set(this.state.autoPushedBriefKeys ?? []);
    let sentIdx = 0;
    // 一旦首个群探测到被 QQ 群风控吞包并成功脱敏通过，后续群直接复用已脱敏版本，避免同一账号反复撞风控
    let workingText = compactText;
    let totalRemovedBullets: string[] = [];

    for (const gid of targetGroups) {
      const pushKey = `${dateStr}:${gid}`;
      if (pushedSet.has(pushKey)) continue;

      const liveCfg = this.configMgr.snapshot.config;
      if (
        !liveCfg.network.outbound_enabled ||
        liveCfg.gate.blocked_groups.includes(gid) ||
        liveCfg.gate.silent_groups.includes(gid)
      ) {
        continue;
      }

      // 宁漏勿重：发送前先落盘当日该群的幂等推送键，防止重启或超时重发刷屏
      pushedSet.add(pushKey);
      this.state.autoPushedBriefKeys = [...pushedSet].slice(-120);
      this.saveState();

      if (sentIdx > 0) {
        await sleep(1200);
      }
      sentIdx += 1;

      let finalDeliveredText = workingText;
      let sendRes = await this.onebot.sendGroupSegments(gid, [
        { type: "text", data: { text: finalDeliveredText } },
      ]);

      if (!sendRes.ok) {
        if (isQqGroupSilentDropError(sendRes.error)) {
          // 第 1 级兜底：仅精准剔除直呼领导人等高确定性敏感条目后重发
          const tier1 = stripQqGroupSensitiveMorningBullets(finalDeliveredText, "strict");
          let baseForTier2 = finalDeliveredText;
          let removedSoFar = [...totalRemovedBullets];

          if (tier1.removedBullets.length > 0 && tier1.sanitizedText) {
            await sleep(1800);
            sendRes = await this.onebot.sendGroupSegments(gid, [
              { type: "text", data: { text: tier1.sanitizedText } },
            ]);
            baseForTier2 = tier1.sanitizedText;
            removedSoFar = [...removedSoFar, ...tier1.removedBullets];
            if (sendRes.ok) {
              finalDeliveredText = tier1.sanitizedText;
              workingText = tier1.sanitizedText;
              totalRemovedBullets = removedSoFar;
              this.persistSanitizedGroupBrief(dateStr, workingText);
            }
          }

          // 第 2 级兜底：若第 1 级未命中敏感词或仍被 QQ 吞包，结合广义涉政/冲突规则 + 轻量模型定位剔除后再试 1 次
          if (!sendRes.ok && isQqGroupSilentDropError(sendRes.error)) {
            const modelFlaggedIds = await this.detectSensitiveBulletIdsWithModel(baseForTier2);
            const tier2 = stripQqGroupSensitiveMorningBullets(baseForTier2, "broad", modelFlaggedIds);
            if (tier2.removedBullets.length > 0 && tier2.sanitizedText) {
              await sleep(2000);
              sendRes = await this.onebot.sendGroupSegments(gid, [
                { type: "text", data: { text: tier2.sanitizedText } },
              ]);
              if (sendRes.ok) {
                finalDeliveredText = tier2.sanitizedText;
                workingText = tier2.sanitizedText;
                totalRemovedBullets = [...removedSoFar, ...tier2.removedBullets];
                this.persistSanitizedGroupBrief(dateStr, workingText);
              }
            }
          }
        } else if (sendRes.definitiveReject) {
          // 仅在确知协议端明确拒绝（尚未送达，非超时回执未知）时才等待 2.5s 重试一次；超时 unknown 严守宁漏勿重不盲目补发
          await sleep(2500);
          const retryCfg = this.configMgr.snapshot.config;
          if (
            retryCfg.network.outbound_enabled &&
            !retryCfg.gate.blocked_groups.includes(gid) &&
            !retryCfg.gate.silent_groups.includes(gid)
          ) {
            sendRes = await this.onebot.sendGroupSegments(gid, [
              { type: "text", data: { text: finalDeliveredText } },
            ]);
          }
        }
      }

      if (sendRes.ok) {
        this.db.insertMessage({
          scope_key: `group:${gid}`,
          platform_msg_id: sendRes.messageId || `autobrief_${dateStr}_${gid}`,
          sender_id: cfg.bot.self_qq,
          sender_name: cfg.bot.primary_name,
          is_bot: 1,
          is_self: 1,
          raw_text: finalDeliveredText,
          rendered_text: finalDeliveredText,
          media_json: "[]",
          ts_ms: Date.now(),
        });
        const stripNote =
          totalRemovedBullets.length > 0
            ? `（触发 QQ 群敏感词吞包兜底，已自动剔除 ${totalRemovedBullets.length} 条敏感条目）`
            : "";
        this.activityBus?.push({
          kind: "system",
          scopeKey: `group:${gid}`,
          summary: `[每日早报自动同步] 已向群 ${gid} 发出 ${dateStr} 极简早报 (${[...finalDeliveredText].length} 字)${stripNote}`,
        });
      } else {
        console.warn(`[GrokFeedSync] Auto-push morning brief to group ${gid} failed: ${sendRes.error ?? "unknown"}`);
        this.activityBus?.push({
          kind: "system",
          scopeKey: `group:${gid}`,
          summary: `[每日早报自动同步失败] 群 ${gid} 早报发送未获确认：${sendRes.error ?? "unknown"}`,
        });
        await this.notifyOwnerDm(
          `【群早报发送被拦提醒】今日 (${dateStr}) 自动发往群 ${gid} 的早报在自动剔除敏感条目后仍未获 QQ 回执（${sendRes.error ?? "unknown"}），为防风控已停止重试。`,
        ).catch(() => {});
      }
    }
  }

  async syncFeedOnce(): Promise<void> {
    if (this.syncing) {
      this.pendingResync = true;
      return;
    }
    this.syncing = true;
    try {
      await this.syncFeedOnceInner();
    } finally {
      this.syncing = false;
      if (this.pendingResync) {
        this.pendingResync = false;
        void this.syncFeedOnce();
      }
    }
  }

  private async syncFeedOnceInner(): Promise<void> {
    const cfg = this.configMgr.snapshot.config;
    if (!cfg.grok_sync.enabled) return;
    const feedPath = cfg.grok_sync.feed_json_path;
    if (!feedPath || !fs.existsSync(feedPath)) return;

    let st: fs.Stats;
    try {
      st = fs.statSync(feedPath);
    } catch {
      return;
    }
    const nowMs = this.nowFn();
    const todayStr = formatBeijingDateStr(nowMs); // YYYY-MM-DD (UTC+8)
    const surfingDir = path.join(this.memoryRoot, "public", "surfing");
    const todayBriefPath = path.join(surfingDir, `group_brief_${todayStr}.md`);
    let briefNeedsRefresh = !fs.existsSync(todayBriefPath);
    if (!briefNeedsRefresh) {
      try {
        const existingLen = [...fs.readFileSync(todayBriefPath, "utf8").trim()].length;
        if (existingLen === 0 || existingLen > 1450) {
          briefNeedsRefresh = true;
        }
      } catch {
        briefNeedsRefresh = true;
      }
    }
    if (st.mtimeMs <= this.state.lastFeedMtimeMs && !briefNeedsRefresh) return;

    let feed: GrokFeedFile;
    try {
      feed = JSON.parse(fs.readFileSync(feedPath, "utf8")) as GrokFeedFile;
    } catch {
      return;
    }

    const items = Array.isArray(feed.surfing) ? feed.surfing : [];
    fs.mkdirSync(surfingDir, { recursive: true });

    let latestMorningNewsText = "";
    let latestMorningNewsDate = todayStr;
    let latestMorningCompleteness: "full" | "summary_only" = "summary_only";
    let hasFreshTodayFullDigest = false;
    const recentItems = items.slice(-16);

    for (const it of recentItems) {
      const tsNum = Number(it.ts ?? 0);
      const cat = String(it.category ?? "").trim();
      if ((cat === "今日热讯" || cat === "额度提醒") && tsNum > 0) {
        const itemDateStr = formatBeijingDateStr(tsNum * 1000);
        const isFresh = !this.state.processedNewsTs.includes(Math.floor(tsNum));
        const inlineFull = typeof it.full_content === "string" ? it.full_content.trim() : "";

        if (inlineFull) {
          const isFullDigest =
            cat === "今日热讯" &&
            (inlineFull.startsWith("# 每日热讯") ||
              inlineFull.startsWith("【每日热讯】") ||
              inlineFull.includes("今日要闻") ||
              inlineFull.length >= 350);
          if (
            isFresh &&
            isFullDigest &&
            itemDateStr === todayStr &&
            Math.abs(nowMs / 1000 - tsNum) <= 6 * 3600
          ) {
            hasFreshTodayFullDigest = true;
          }
          // 防止短条额度重置快讯把当天已捕获的完整长篇《每日热讯》顶替覆盖
          if (
            isFullDigest ||
            (!latestMorningNewsText && cat === "今日热讯") ||
            (cat === "今日热讯" && inlineFull.length >= latestMorningNewsText.length)
          ) {
            latestMorningNewsText = inlineFull;
            latestMorningNewsDate = itemDateStr;
            latestMorningCompleteness = "full";
          }
          // 私发主人模式下，将早报/额度提醒同步记入主人私聊上下文，方便直接在私聊追问细节
          this.db.insertMessage({
            scope_key: `private:${cfg.bot.owner_qq}`,
            platform_msg_id: `groknews_dm_${Math.floor(tsNum)}`,
            sender_id: cfg.bot.self_qq,
            sender_name: cfg.bot.primary_name,
            is_bot: 1,
            is_self: 1,
            raw_text: inlineFull,
            rendered_text: inlineFull,
            media_json: "[]",
            ts_ms: Math.floor(tsNum * 1000),
          });
        } else if (cat === "今日热讯") {
          const hasNewsGroups = Boolean(
            cfg.grok_sync.primary_news_group.trim() || cfg.grok_sync.fallback_news_group.trim(),
          );
          if (hasNewsGroups) {
            if (isFresh && Date.now() / 1000 - tsNum < 120) {
              await sleep(3000);
            }
            const pulled = await this.pullFullMorningNewsFromGroup(tsNum);
            if (pulled.fullText) {
              latestMorningNewsText = pulled.fullText;
              latestMorningNewsDate = itemDateStr;
              latestMorningCompleteness = pulled.completeness;
            } else if (it.summary) {
              latestMorningNewsText = String(it.summary);
              latestMorningNewsDate = itemDateStr;
              latestMorningCompleteness = "summary_only";
            }
          } else if (it.summary) {
            latestMorningNewsText = String(it.summary);
            latestMorningNewsDate = itemDateStr;
            latestMorningCompleteness = "summary_only";
          }
        }
        if (isFresh) {
          this.state.processedNewsTs = [...this.state.processedNewsTs, Math.floor(tsNum)].slice(-30);
        }
      }
    }

    const mdLines: string[] = [
      `# 每日热讯与冲浪见闻 (${todayStr})`,
      `> completeness: ${latestMorningNewsText ? latestMorningCompleteness : "feed_items"}`,
      "",
    ];

    if (latestMorningNewsText) {
      mdLines.push("## 早八点《每日热讯》完整正文", "", latestMorningNewsText, "");
    }

    if (recentItems.length > 0) {
      mdLines.push("## 近期冲浪与盯梢动态", "");
      for (const it of recentItems) {
        const cat = String(it.category ?? "综合");
        const title = String(it.title ?? "").trim();
        const summary = String(it.summary ?? "").trim();
        const url = String(it.url ?? "").trim();
        mdLines.push(`- **[${cat}] ${title}**：${summary}${url ? ` (${url})` : ""}`);
      }
    }

    const dayFile = path.join(surfingDir, `${todayStr}.md`);
    const dayTmp = `${dayFile}.tmp`;
    fs.writeFileSync(dayTmp, mdLines.join("\n") + "\n", "utf8");
    fs.renameSync(dayTmp, dayFile);

    // 同步落盘 500～650 字群聊极简版早报（保留全部条目不漏条，每条浓缩为 ~30 字一句话快讯）
    if (latestMorningNewsText) {
      const digestHash = crypto
        .createHash("sha256")
        .update(latestMorningNewsText)
        .digest("hex")
        .slice(0, 16);
      const targetDayBrief = path.join(surfingDir, `group_brief_${latestMorningNewsDate}.md`);

      let compactText = buildCompactMorningNews(latestMorningNewsText);
      const writeBriefPair = (txt: string) => {
        if (!txt) return;
        for (const targetBrief of [targetDayBrief, path.join(surfingDir, "latest_group_brief.md")]) {
          const bTmp = `${targetBrief}.tmp`;
          fs.writeFileSync(bTmp, txt + "\n", "utf8");
          fs.renameSync(bTmp, targetBrief);
        }
      };

      const alreadyDistilledSameHash =
        this.state.lastBriefDigestHash === digestHash &&
        fs.existsSync(targetDayBrief) &&
        [...fs.readFileSync(targetDayBrief, "utf8").trim()].length <= 1450;

      if (!alreadyDistilledSameHash) {
        writeBriefPair(compactText);
        this.state.lastBriefDigestHash = digestHash;
      } else if (fs.existsSync(targetDayBrief)) {
        compactText = fs.readFileSync(targetDayBrief, "utf8").trim() || compactText;
      }

      // 与私发主人的同一时间自动将精简版早报推送至 auto_brief_groups（按 日期:群号 严格每日仅发一次）
      if (hasFreshTodayFullDigest && latestMorningNewsDate === todayStr && compactText) {
        await this.autoPushBriefToConfiguredGroups(latestMorningNewsDate, compactText);
      }
    }

    // 生成 <= 280 字极简标题索引供每次唤醒低成本注入
    const indexHeadlines = recentItems
      .slice(-6)
      .map((it) => `[${String(it.category ?? "动态")}] ${String(it.title ?? "").slice(0, 32)}`)
      .join("；");
    const indexText = `${todayStr} 动态索引（详情可调 memory_read 读取 public/surfing/${todayStr}.md）：${indexHeadlines || "今日暂无新增词条"}`;
    const idxFile = path.join(surfingDir, "today_index.md");
    const idxTmp = `${idxFile}.tmp`;
    fs.writeFileSync(idxTmp, indexText.slice(0, 280) + "\n", "utf8");
    fs.renameSync(idxTmp, idxFile);

    this.state.lastFeedMtimeMs = st.mtimeMs;
    this.saveState();
  }

  private hasTodayMorningDigestAlready(todayStr: string): boolean {
    if (this.state.lastLocalBriefDate === todayStr) return true;
    if ((this.state.autoPushedBriefKeys ?? []).some((k) => k.startsWith(`${todayStr}:`))) {
      return true;
    }
    const todayBriefPath = path.join(this.memoryRoot, "public", "surfing", `group_brief_${todayStr}.md`);
    if (fs.existsSync(todayBriefPath)) {
      try {
        if (fs.readFileSync(todayBriefPath, "utf8").trim().length >= 80) return true;
      } catch {
        // ignore
      }
    }
    const feedPath = this.configMgr.snapshot.config.grok_sync.feed_json_path;
    if (feedPath && fs.existsSync(feedPath)) {
      try {
        const feed = JSON.parse(fs.readFileSync(feedPath, "utf8")) as GrokFeedFile;
        for (const it of (feed.surfing ?? []).slice(-20)) {
          const tsNum = Number(it.ts ?? 0);
          if (
            String(it.category ?? "").trim() === "今日热讯" &&
            tsNum > 0 &&
            formatBeijingDateStr(tsNum * 1000) === todayStr &&
            String(it.full_content ?? it.summary ?? "").trim().length >= 200
          ) {
            return true;
          }
        }
      } catch {
        // ignore
      }
    }
    return false;
  }

  private collectRecentHeadlinesForDedup(): string[] {
    const headlines: string[] = [];
    const latestBriefPath = path.join(this.memoryRoot, "public", "surfing", "latest_group_brief.md");
    if (fs.existsSync(latestBriefPath)) {
      try {
        const parsed = parseRenderedMorningBrief(fs.readFileSync(latestBriefPath, "utf8"));
        for (const sec of parsed.sections) {
          for (const b of sec.bullets) {
            if (b.text) headlines.push(b.text);
          }
        }
      } catch {
        // ignore
      }
    }
    return headlines.slice(0, 20);
  }

  /**
   * 本机定时自驱早报自动兜底：
   * 当北京时间已过 `local_brief_fallback_time`（默认 08:15，截止 12:30 窗口内）且云端早报仍未到达时，
   * 直接调用本机走代理的 Grok CLI 实时检索生成当日《每日热讯》，落盘至 feed.json / surfing 记忆库，
   * 私发主人完整版并自动推送精简版到配置群聊。
   */
  async maybeRunLocalMorningBriefFallback(): Promise<boolean> {
    if (this.generatingLocalBrief) return false;
    const cfg = this.configMgr.snapshot.config;
    if (
      !cfg.grok_sync.enabled ||
      !cfg.grok_sync.local_brief_fallback_enabled ||
      !cfg.network.outbound_enabled
    ) {
      return false;
    }

    const nowMs = this.nowFn();
    const todayStr = formatBeijingDateStr(nowMs);
    const minsOfDay = getBeijingMinutesOfDay(nowMs);
    const fallbackMins = parseClockToMinutes(cfg.grok_sync.local_brief_fallback_time, 8 * 60 + 15);
    const windowEndMins = Math.max(fallbackMins + 180, 12 * 60 + 30);
    if (minsOfDay < fallbackMins || minsOfDay > windowEndMins) {
      return false;
    }

    if (this.hasTodayMorningDigestAlready(todayStr)) {
      return false;
    }

    const attemptsToday =
      this.state.localBriefAttemptDate === todayStr ? (this.state.localBriefAttempts ?? 0) : 0;
    if (attemptsToday >= 3) {
      return false;
    }
    if (
      this.state.localBriefAttemptDate === todayStr &&
      nowMs - (this.state.lastLocalBriefAttemptMs ?? 0) < 15 * 60_000
    ) {
      return false;
    }

    return this.triggerLocalMorningBriefNow();
  }

  async triggerLocalMorningBriefNow(): Promise<boolean> {
    if (this.generatingLocalBrief) return false;
    const cfg = this.configMgr.snapshot.config;
    const nowMs = this.nowFn();
    const todayStr = formatBeijingDateStr(nowMs);
    if (this.hasTodayMorningDigestAlready(todayStr)) {
      return false;
    }

    this.generatingLocalBrief = true;
    const prevAttempts =
      this.state.localBriefAttemptDate === todayStr ? (this.state.localBriefAttempts ?? 0) : 0;
    this.state.localBriefAttemptDate = todayStr;
    this.state.localBriefAttempts = prevAttempts + 1;
    this.state.lastLocalBriefAttemptMs = nowMs;
    this.saveState();

    this.activityBus?.push({
      kind: "system",
      summary: `[本机早报兜底] 检测到 ${todayStr} 云端早报未送达，正在通过本机 Grok CLI 实时检索生成今日早报...`,
    });

    try {
      const generated = await this.generateMorningDigest({
        rootDir: this.configMgr.rootDir,
        network: cfg.network,
        excludeHeadlines: this.collectRecentHeadlinesForDedup(),
        now: new Date(nowMs),
      });

      const digest = generated.digestMarkdown.trim();
      const compactText = buildCompactMorningNews(digest);
      const completeMs = this.nowFn();
      const completeSec = completeMs / 1000;

      this.state.lastLocalBriefDate = todayStr;
      this.saveState();

      // 1. 私发主人简略版早报（单屏凝练快讯；完整详细正文仍落盘至 surfing 记忆库供随时追问详情）
      const dmBrief = compactText
        ? compactText.includes(todayStr)
          ? compactText
          : `【每日热讯 · ${todayStr}】\n\n${compactText}`
        : `【每日热讯 · ${todayStr}】\n\n${digest}`;
      await this.notifyOwnerDm(dmBrief).catch((err) => {
        console.warn(
          "[GrokFeedSync] Failed to send local morning brief DM:",
          err instanceof Error ? err.message : String(err),
        );
      });

      // 2. 若配置了 feed.json 且目录存在，原子追加今日热讯并复用 syncFeedOnce 全链路归档与群推送
      const feedPath = cfg.grok_sync.feed_json_path;
      const feedDir = feedPath ? path.dirname(path.resolve(feedPath)) : "";
      if (feedPath && feedDir && fs.existsSync(feedDir)) {
        let feed: GrokFeedFile = { surfing: [], deliveries: [] };
        if (fs.existsSync(feedPath)) {
          try {
            const loaded = JSON.parse(fs.readFileSync(feedPath, "utf8")) as GrokFeedFile;
            if (loaded && typeof loaded === "object") {
              feed = {
                surfing: Array.isArray(loaded.surfing) ? loaded.surfing : [],
                deliveries: Array.isArray(loaded.deliveries) ? loaded.deliveries : [],
              };
            }
          } catch {
            // preserve clean structure if unreadable
          }
        }
        feed.surfing = [
          ...(feed.surfing ?? []).filter((x) => completeSec - Number(x.ts ?? 0) <= 48 * 3600),
          {
            ts: completeSec,
            category: "今日热讯",
            title: "每日热讯播报",
            summary: digest.slice(0, 500),
            full_content: digest.slice(0, 12_000),
          },
        ].slice(-60);
        const fTmp = `${feedPath}.${process.pid}.tmp`;
        fs.writeFileSync(fTmp, JSON.stringify(feed, null, 2), "utf8");
        fs.renameSync(fTmp, feedPath);

        this.state.lastFeedMtimeMs = 0;
        this.saveState();
        await this.syncFeedOnce();
      } else {
        // 未配置外部 feed.json 的纯独立部署模式：直接落盘 surfing 记忆并执行群聊推送
        const surfingDir = path.join(this.memoryRoot, "public", "surfing");
        fs.mkdirSync(surfingDir, { recursive: true });
        const dayFile = path.join(surfingDir, `${todayStr}.md`);
        fs.writeFileSync(
          dayFile,
          `# 每日热讯与冲浪见闻 (${todayStr})\n> completeness: full\n\n## 早八点《每日热讯》完整正文\n\n${digest}\n`,
          "utf8",
        );
        const idxFile = path.join(surfingDir, "today_index.md");
        const idxTmp = `${idxFile}.${process.pid}.tmp`;
        fs.writeFileSync(
          idxTmp,
          `${todayStr} 动态索引（详情可调 memory_read 读取 public/surfing/${todayStr}.md）：[今日热讯] 每日热讯播报\n`,
          "utf8",
        );
        fs.renameSync(idxTmp, idxFile);
        this.persistSanitizedGroupBrief(todayStr, compactText);
        this.db.insertMessage({
          scope_key: `private:${cfg.bot.owner_qq}`,
          platform_msg_id: `groknews_dm_${Math.floor(completeSec)}`,
          sender_id: cfg.bot.self_qq,
          sender_name: cfg.bot.primary_name,
          is_bot: 1,
          is_self: 1,
          raw_text: dmBrief,
          rendered_text: dmBrief,
          media_json: "[]",
          ts_ms: Math.floor(completeMs),
        });
        if (compactText) {
          await this.autoPushBriefToConfiguredGroups(todayStr, compactText);
        }
      }

      this.activityBus?.push({
        kind: "system",
        summary: `[本机早报兜底完成] 已生成并同步 ${todayStr} 每日热讯（检索 ${generated.searchCount} 轮，核验来源 ${generated.verifiedUrlCount} 条）`,
      });
      return true;
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      console.warn(`[GrokFeedSync] Local morning brief fallback failed: ${errMsg}`);
      this.activityBus?.push({
        kind: "system",
        summary: `[本机早报兜底失败] ${errMsg}`,
      });
      if ((this.state.localBriefAttempts ?? 0) >= 3) {
        await this.notifyOwnerDm(
          `【本机早报兜底失败提醒】今日 (${todayStr}) 云端早报未送达，且本机 Grok CLI 连续 3 次兜底生成失败（${errMsg}），请检查本机代理或 Grok CLI 登录状态。`,
        ).catch(() => {});
      }
      return false;
    } finally {
      this.generatingLocalBrief = false;
    }
  }

  private readTunnelLogTail(tunnelLog: string, maxBytes = 262_144): string {
    const st = fs.statSync(tunnelLog);
    if (st.size <= maxBytes) {
      return fs.readFileSync(tunnelLog, "utf8");
    }
    const fd = fs.openSync(tunnelLog, "r");
    try {
      const buf = Buffer.alloc(maxBytes);
      const bytesRead = fs.readSync(fd, buf, 0, maxBytes, st.size - maxBytes);
      const slice = buf.subarray(0, bytesRead).toString("utf8");
      const firstNewline = slice.indexOf("\n");
      return firstNewline >= 0 ? slice.slice(firstNewline + 1) : slice;
    } finally {
      fs.closeSync(fd);
    }
  }

  private async checkBridgeAndTunnelOnce(): Promise<void> {
    const cfg = this.configMgr.snapshot.config;
    if (!cfg.grok_sync.enabled) return;

    // 1. 监控 tunnel.log 新 URL 与边缘连接假死（若旧版 MaiBot_TunnelSync 已同步过相同 URL 则自动去重不重发）
    const tunnelLog = cfg.grok_sync.tunnel_log_path.trim();
    if (!tunnelLog && this.state.tunnelOutageAlerted) {
      this.state.tunnelOutageAlerted = false;
      this.saveState();
    }
    if (tunnelLog && fs.existsSync(tunnelLog)) {
      try {
        const content = fs.readFileSync(tunnelLog, "utf8");
        const matches = content.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
        if (matches && matches.length > 0) {
          const currentMcpUrl = `${matches[matches.length - 1]}/mcp`;
          const legacySyncedFile = process.env.QQ_CORTEX_LEGACY_TUNNEL_SYNC_FILE ?? "";
          const legacyUrl =
            legacySyncedFile && fs.existsSync(legacySyncedFile)
              ? fs.readFileSync(legacySyncedFile, "utf8").trim()
              : "";

          if (!this.state.lastKnownTunnelUrl) {
            this.state.lastKnownTunnelUrl = currentMcpUrl;
            this.saveState();
          } else if (currentMcpUrl !== this.state.lastKnownTunnelUrl) {
            this.state.lastKnownTunnelUrl = currentMcpUrl;
            this.saveState();
            if (currentMcpUrl !== legacyUrl) {
              await this.notifyOwnerDm(
                `【隧道变动提醒】Cloudflare Quick Tunnel 地址已更新：\n${currentMcpUrl}\n请在 Grok MCP 面板同步更新。`,
              );
            }
          }
        }

        const nowMs = this.nowFn();
        const tailText = content.length <= 262_144 ? content : this.readTunnelLogTail(tunnelLog);
        const health = inspectTunnelLogHealth(tailText, nowMs);
        const staleThresholdMs = cfg.grok_sync.tunnel_stale_alert_min * 60_000;

        if (
          health.hasLogEntries &&
          !health.connected &&
          health.disconnectedDurationMs >= staleThresholdMs
        ) {
          const alertCooldownMs = 6 * 3600_000;
          if (
            !this.state.tunnelOutageAlerted ||
            nowMs - (this.state.lastTunnelAlertMs ?? 0) > alertCooldownMs
          ) {
            const mins = Math.max(1, Math.round(health.disconnectedDurationMs / 60_000));
            this.state.tunnelOutageAlerted = true;
            this.state.lastTunnelAlertMs = nowMs;
            this.saveState();
            this.activityBus?.push({
              kind: "system",
              summary: `[隧道假死告警] Cloudflare Quick Tunnel 已连续断连 ${mins} 分钟（${health.lastError || "边缘连接断开"}）`,
            });
            await this.notifyOwnerDm(
              `【隧道假死告警】检测到 Cloudflare Quick Tunnel 边缘连接已连续中断 ${mins} 分钟（${health.lastError || "边缘连接断开"}），云端 Grok MCP 回调暂时无法连入本机。\n` +
                `（若当日早报尚未送达，本机 Grok CLI 早报兜底将在 ${cfg.grok_sync.local_brief_fallback_time} 后自动接管生成，无需担心断更。）`,
            ).catch(() => {});
          }
        } else if (health.connected && this.state.tunnelOutageAlerted) {
          this.state.tunnelOutageAlerted = false;
          this.saveState();
          this.activityBus?.push({
            kind: "system",
            summary: "[隧道恢复] Cloudflare Quick Tunnel 边缘连接已恢复正常",
          });
        }
      } catch {
        // ignore transient file lock
      }
    }

    // 2. 监控 GrokBridge :8766/health 存活（纯本机模式 bridge_health_url 为空时跳过；故障告警至少间隔 1 小时）
    const bridgeHealthUrl = cfg.grok_sync.bridge_health_url.trim();
    if (bridgeHealthUrl) {
      try {
        const resp = await fetch(bridgeHealthUrl, {
          signal: AbortSignal.timeout(4000),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      } catch (err) {
        const now = Date.now();
        if (now - this.state.lastBridgeAlertMs > 3600_000) {
          this.state.lastBridgeAlertMs = now;
          this.saveState();
          await this.notifyOwnerDm(
            `【桥接健康告警】本地 GrokBridge (:8766) 健康检查无响应（${err instanceof Error ? err.message : String(err)}），每日热讯和额度盯梢可能受影响。`,
          );
        }
      }
    }
  }

  getQuotaWatchStatus() {
    const cfg = this.configMgr.snapshot.config;
    const nowMs = this.nowFn();
    const sched = resolveQuotaWatchActiveInterval(cfg.grok_sync, nowMs);
    return {
      enabled: Boolean(cfg.grok_sync.quota_reset_watch_enabled),
      intervalMin: sched.activeIntervalMin,
      offPeakIntervalMin: sched.offPeakIntervalMin,
      peakEnabled: sched.peakEnabled,
      peakWindow: sched.peakWindow,
      peakIntervalMin: sched.peakIntervalMin,
      inPeakWindow: sched.inPeakWindow,
      backoffUntilMs:
        (this.state.quotaResetBackoffUntilMs ?? 0) > nowMs
          ? (this.state.quotaResetBackoffUntilMs ?? 0)
          : 0,
      dmOwner: cfg.grok_sync.quota_reset_dm_owner !== false,
      broadcastGroups: cfg.grok_sync.quota_reset_broadcast_groups ?? [],
      checking: this.checkingQuotaResets,
      lastCheckMs: this.state.lastQuotaResetCheckMs ?? 0,
      lastHitMs: this.state.lastQuotaResetHitMs ?? 0,
      lastSummary: this.state.lastQuotaResetSummary ?? "",
      lastError: this.state.lastQuotaResetError ?? "",
      seenCount: (this.state.seenQuotaResetStatusIds ?? []).length,
    };
  }

  async maybeRunQuotaResetWatch(): Promise<boolean> {
    // 早 08:00 正在生成每日热讯期间自动错峰顺延下一分钟，避免与早报并发抢占 Grok WebSearch 通道
    if (this.checkingQuotaResets || this.generatingLocalBrief) return false;
    const cfg = this.configMgr.snapshot.config;
    const hasAnyTarget =
      cfg.grok_sync.quota_reset_dm_owner !== false ||
      (cfg.grok_sync.quota_reset_broadcast_groups?.length ?? 0) > 0;
    if (!cfg.grok_sync.quota_reset_watch_enabled || !cfg.network.outbound_enabled || !hasAnyTarget) {
      return false;
    }
    const nowMs = this.nowFn();
    if (nowMs < (this.state.quotaResetBackoffUntilMs ?? 0)) {
      return false;
    }
    const { activeIntervalMin } = resolveQuotaWatchActiveInterval(cfg.grok_sync, nowMs);
    const intervalMs = activeIntervalMin * 60_000;
    if (nowMs - (this.state.lastQuotaResetCheckMs ?? 0) < intervalMs) {
      return false;
    }
    const res = await this.checkQuotaResetsNow({ manual: false });
    return res.hitCount > 0;
  }

  async checkQuotaResetsNow(opts?: {
    manual?: boolean;
  }): Promise<{ checked: boolean; hitCount: number; items: QuotaResetTweetItem[]; error?: string }> {
    if (this.checkingQuotaResets) {
      return { checked: false, hitCount: 0, items: [], error: "巡检正在进行中，请稍候" };
    }
    const cfg = this.configMgr.snapshot.config;
    this.ensureQuotaWatchInitialized();
    this.checkingQuotaResets = true;
    const startMs = this.nowFn();
    try {
      const minTs = Math.max(
        this.state.quotaWatchInitializedAtMs ?? startMs - 2 * 3600_000,
        startMs - 18 * 3600_000,
      );
      const out = await this.checkQuotaResets({
        rootDir: this.configMgr.rootDir,
        network: cfg.network,
        seenStatusIds: this.state.seenQuotaResetStatusIds ?? [],
        seenWaveKeys: this.state.seenQuotaResetWaveKeys ?? [],
        minTimestampMs: minTs,
        now: new Date(startMs),
      });

      const doneMs = this.nowFn();
      this.state.lastQuotaResetCheckMs = doneMs;
      this.state.lastQuotaResetError = "";
      this.state.quotaResetBackoffUntilMs = 0;

      const seenSet = new Set<string>(this.state.seenQuotaResetStatusIds ?? []);
      const seenWaveSet = new Set<string>(this.state.seenQuotaResetWaveKeys ?? []);
      if (Array.isArray(out.suppressedStatusIds)) {
        for (const sid of out.suppressedStatusIds) {
          if (sid) seenSet.add(sid);
        }
      }

      if (out.items.length === 0) {
        this.state.seenQuotaResetStatusIds = [...seenSet].slice(-200);
        this.saveState();
        if (opts?.manual) {
          this.activityBus?.push({
            kind: "system",
            summary: `[额度重置手动巡检] 未发现新的反重力 / GPT 额度重置推文（核验来源 ${out.verifiedStatusCount} 条）`,
          });
        }
        return { checked: true, hitCount: 0, items: [] };
      }

      // 宁漏勿重：外发前先按 statusId + 波次阶段键 (`announce`/`complete`) 双重去重并落盘，绝不重复刷屏
      const freshItems: QuotaResetTweetItem[] = [];
      for (const it of out.items) {
        if (seenSet.has(it.statusId)) continue;
        const waveKey = buildQuotaResetWaveKey(
          it.platform,
          it.kind,
          it.waveId || it.statusId,
        );
        if (seenWaveSet.has(waveKey)) {
          seenSet.add(it.statusId);
          continue;
        }
        seenSet.add(it.statusId);
        seenWaveSet.add(waveKey);
        freshItems.push(it);
      }
      this.state.seenQuotaResetStatusIds = [...seenSet].slice(-200);
      this.state.seenQuotaResetWaveKeys = [...seenWaveSet].slice(-200);
      if (freshItems.length === 0) {
        this.saveState();
        return { checked: true, hitCount: 0, items: [] };
      }
      this.state.lastQuotaResetHitMs = doneMs;
      this.state.lastQuotaResetSummary = freshItems
        .map((it) => `@${it.handle} (${it.postedAtBj}): ${it.summaryZh}`)
        .join(" | ")
        .slice(0, 320);
      this.saveState();

      const broadcastText = formatQuotaResetBroadcast(freshItems);
      if (broadcastText && cfg.network.outbound_enabled) {
        if (cfg.grok_sync.quota_reset_dm_owner !== false) {
          await this.notifyOwnerDm(broadcastText).catch((err) => {
            console.warn(
              "[GrokFeedSync] Failed to send quota reset DM:",
              err instanceof Error ? err.message : String(err),
            );
          });
          this.db.insertMessage({
            scope_key: `private:${cfg.bot.owner_qq}`,
            platform_msg_id: `quotawatch_dm_${freshItems[freshItems.length - 1]!.statusId}`,
            sender_id: cfg.bot.self_qq,
            sender_name: cfg.bot.primary_name,
            is_bot: 1,
            is_self: 1,
            raw_text: broadcastText,
            rendered_text: broadcastText,
            media_json: "[]",
            ts_ms: Math.floor(doneMs),
          });
        }

        const blockedSet = new Set(cfg.gate.blocked_groups);
        const silentSet = new Set(cfg.gate.silent_groups);
        const targetGroups = [
          ...new Set((cfg.grok_sync.quota_reset_broadcast_groups ?? []).map((g) => String(g ?? "").trim())),
        ].filter((g) => /^\d{4,20}$/.test(g) && !blockedSet.has(g) && !silentSet.has(g));

        for (let i = 0; i < targetGroups.length; i++) {
          const gid = targetGroups[i]!;
          if (i > 0) await sleep(1000);
          const sendRes = await this.onebot.sendGroupSegments(gid, [
            { type: "text", data: { text: broadcastText } },
          ]);
          if (sendRes.ok) {
            this.db.insertMessage({
              scope_key: `group:${gid}`,
              platform_msg_id:
                sendRes.messageId ||
                `quotawatch_${gid}_${freshItems[freshItems.length - 1]!.statusId}`,
              sender_id: cfg.bot.self_qq,
              sender_name: cfg.bot.primary_name,
              is_bot: 1,
              is_self: 1,
              raw_text: broadcastText,
              rendered_text: broadcastText,
              media_json: "[]",
              ts_ms: Math.floor(doneMs),
            });
          }
        }
      }

      if (freshItems.some((it) => it.platform === "antigravity" && it.kind === "reset_now")) {
        void this.pollQuotaAndAlertOnce();
      }

      this.activityBus?.push({
        kind: "system",
        summary: `[额度重置盯梢播报] 捕获 ${freshItems.length} 条新官方重置动态：${this.state.lastQuotaResetSummary}`,
      });
      return { checked: true, hitCount: freshItems.length, items: freshItems };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      const errNow = this.nowFn();
      this.state.lastQuotaResetCheckMs = errNow;
      if (/\b429\b|限流|rate[_\s-]?limit/i.test(errMsg)) {
        // 遇到偶发 429 自动静默退避 30 分钟保护画图与早报配额
        this.state.quotaResetBackoffUntilMs = errNow + 30 * 60_000;
      }
      this.state.lastQuotaResetError = errMsg.slice(0, 200);
      this.saveState();
      console.warn(`[GrokFeedSync] Quota reset watch check failed: ${errMsg}`);
      if (opts?.manual) {
        this.activityBus?.push({
          kind: "system",
          summary: `[额度重置手动巡检失败] ${errMsg}`,
        });
      }
      return { checked: false, hitCount: 0, items: [], error: errMsg };
    } finally {
      this.checkingQuotaResets = false;
    }
  }
}
