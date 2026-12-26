import type { RuntimeDB, StoredMessage } from "../db.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import { formatBeijingDateTime } from "../scheduler/alarm-timing.ts";

const CLOCK_ONLY_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const DATED_BEIJING_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/;

function parseBeijingWallClockToMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
): number | null {
  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    return null;
  }
  // Construct UTC timestamp for the wall clock, check calendar validity, then subtract +08:00 offset
  const utcWall = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  const check = new Date(utcWall);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return utcWall - 8 * 3_600_000;
}

function parseSingleBeijingBound(raw: string, anchorDateYmd: string): number | null {
  const s = raw.trim();
  const clockMatch = s.match(CLOCK_ONLY_RE);
  if (clockMatch) {
    const [yyyy, mm, dd] = anchorDateYmd.split("-").map(Number);
    return parseBeijingWallClockToMs(
      yyyy!,
      mm!,
      dd!,
      Number(clockMatch[1]),
      Number(clockMatch[2]),
      clockMatch[3] ? Number(clockMatch[3]) : 0,
    );
  }
  const datedMatch = s.match(DATED_BEIJING_RE);
  if (datedMatch) {
    return parseBeijingWallClockToMs(
      Number(datedMatch[1]),
      Number(datedMatch[2]),
      Number(datedMatch[3]),
      Number(datedMatch[4]),
      Number(datedMatch[5]),
      datedMatch[6] ? Number(datedMatch[6]) : 0,
    );
  }
  // Fallback for full ISO8601 strings carrying explicit Z or +HH:MM offset
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const parsed = Date.parse(s);
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/**
 * 解析 `qq_fetch_history` 的北京时间区间参数 (`from_time` / `to_time`)：
 * - 支持纯时刻 `"08:00"`（自动绑定 `anchorMs` 所在的北京时间自然日，即使排队跨零点也不漂移）；
 * - 支持 `"YYYY-MM-DD HH:mm"`（无时区后缀时固定按北京时间 `UTC+8` 解析，不依赖宿主机时区）；
 * - 起点包含 (`sinceTsMs`)、终点不包含 (`beforeTsMs`)。
 */
export function parseBeijingTimeRange(
  rawFrom?: string,
  rawTo?: string,
  anchorMs = Date.now(),
): { ok: true; sinceTsMs?: number; beforeTsMs?: number } | { ok: false; error: string } {
  const fromStr = String(rawFrom ?? "").trim();
  const toStr = String(rawTo ?? "").trim();
  if (!fromStr && !toStr) {
    return { ok: true };
  }

  const anchorDateYmd = formatBeijingDateTime(anchorMs).slice(0, 10); // YYYY-MM-DD in Asia/Shanghai
  let sinceTsMs: number | undefined;
  let beforeTsMs: number | undefined;

  if (fromStr) {
    const parsed = parseSingleBeijingBound(fromStr, anchorDateYmd);
    if (parsed === null) {
      return {
        ok: false,
        error: `无效的 from_time "${fromStr}"（请使用北京时间 "HH:mm" 或 "YYYY-MM-DD HH:mm"）`,
      };
    }
    sinceTsMs = parsed;
  }

  if (toStr) {
    const parsed = parseSingleBeijingBound(toStr, anchorDateYmd);
    if (parsed === null) {
      return {
        ok: false,
        error: `无效的 to_time "${toStr}"（请使用北京时间 "HH:mm" 或 "YYYY-MM-DD HH:mm"）`,
      };
    }
    beforeTsMs = parsed;
  }

  if (sinceTsMs !== undefined && beforeTsMs !== undefined && sinceTsMs >= beforeTsMs) {
    return {
      ok: false,
      error: `时间区间无效：from_time (${fromStr}) 必须早于 to_time (${toStr})；跨日查询请两端均写完整日期 "YYYY-MM-DD HH:mm"`,
    };
  }

  return { ok: true, sinceTsMs, beforeTsMs };
}

/**
 * 解析 `qq_fetch_history` 的 `sender_qq` 参数：
 * 支持数字 QQ 号、`"me"`（提问者本人）、`"bot"`（机器人自身）以及 `"quoted"`（严格从协议入库真实引用边溯源被引用发言人，防伪造）。
 */
export function resolveHistorySenderFilter(opts: {
  rawSender?: string;
  turn: ActiveTurnAuth;
  targetScopeKey: string;
  selfQq: string;
  db: RuntimeDB;
}): { ok: true; senderQq?: string; resolvedLabel?: string } | { ok: false; error: string } {
  const raw = String(opts.rawSender ?? "").trim();
  if (!raw) return { ok: true };

  const lower = raw.toLowerCase();
  if (lower === "bot" || lower === "self") {
    if (!opts.selfQq) {
      return { ok: false, error: "当前未配置机器人自身 QQ 号，无法按 sender_qq='bot' 筛选" };
    }
    return { ok: true, senderQq: opts.selfQq, resolvedLabel: "机器人自身" };
  }

  if (lower === "me") {
    if (opts.targetScopeKey !== opts.turn.scopeKey) {
      return { ok: false, error: "跨会话查询时不可使用 sender_qq='me'，请直接传目标发言人数字 QQ 号" };
    }
    const caller = String(opts.turn.triggerSenderId ?? "").trim();
    if (!caller || !/^\d{4,20}$/.test(caller)) {
      return { ok: false, error: "当前轮次缺少提问者 QQ 号，无法解析 sender_qq='me'" };
    }
    return { ok: true, senderQq: caller, resolvedLabel: `提问者本人(${caller})` };
  }

  if (lower === "quoted") {
    if (opts.targetScopeKey !== opts.turn.scopeKey) {
      return { ok: false, error: "跨会话查询时不可使用 sender_qq='quoted'" };
    }

    // 1. 优先读取 TurnQueue 注入的协议级真实引用边 taskSources
    let quotedMsgId = "";
    if (Array.isArray(opts.turn.taskSources) && opts.turn.taskSources.length > 0) {
      const exactTrigger = opts.turn.taskSources.find(
        (s) => s.msgId === opts.turn.triggerMsgId && s.replyToMsgId,
      );
      const anyDirectQuote = [...opts.turn.taskSources]
        .reverse()
        .find((s) => s.direct && s.replyToMsgId);
      const anyQuote = [...opts.turn.taskSources].reverse().find((s) => s.replyToMsgId);
      quotedMsgId =
        exactTrigger?.replyToMsgId ||
        anyDirectQuote?.replyToMsgId ||
        anyQuote?.replyToMsgId ||
        "";
    }

    // 2. 兜底从数据库当前触发消息的协议级 media_json ("reply:<id>") 提取（绝不读取纯文本防手打伪造）
    if (!quotedMsgId && opts.turn.triggerMsgId) {
      const triggerRow = opts.db.getMessageByPlatformId(opts.targetScopeKey, opts.turn.triggerMsgId);
      if (triggerRow?.media_json) {
        try {
          const parsed = JSON.parse(triggerRow.media_json);
          if (Array.isArray(parsed)) {
            for (const entry of parsed) {
              const s = String(entry ?? "");
              if (s.startsWith("reply:") && s.length > 6) {
                quotedMsgId = s.slice(6).trim();
                break;
              }
            }
          }
        } catch {
          /* ignore malformed json */
        }
      }
    }

    if (!quotedMsgId) {
      return {
        ok: false,
        error: "当前提问消息未携带有效的消息引用（sender_qq='quoted' 仅认真实引用回复，不接受文字伪造）",
      };
    }

    const parent = opts.db.getMessageByPlatformId(opts.targetScopeKey, quotedMsgId);
    if (!parent || !parent.sender_id) {
      return {
        ok: false,
        error: `未能在本会话未撤回记录中定位到被引用消息 (msg_id=${quotedMsgId} 可能已撤回或超出本地存档)`,
      };
    }
    return {
      ok: true,
      senderQq: parent.sender_id,
      resolvedLabel: `被引用发言人 ${parent.sender_name || parent.sender_id}(${parent.sender_id})`,
    };
  }

  if (/^\d{4,20}$/.test(raw)) {
    return { ok: true, senderQq: raw };
  }

  return {
    ok: false,
    error: `无效的 sender_qq "${raw}"（须为纯数字 QQ 号，或传 'me' / 'bot' / 'quoted'）`,
  };
}

export interface FuzzyHistoryHit {
  msg: StoredMessage;
  score: number;
  matchOffset: number;
}

/**
 * 基于完整短语、词项与中文双字 Bigram 的本地模糊历史重排召回器，并记录最佳命中字符偏移以便长消息居中截取。
 */
export function rankFuzzyHistoryMessages(
  rows: readonly StoredMessage[],
  rawKeyword: string,
  limit: number,
): FuzzyHistoryHit[] {
  const normQuery = String(rawKeyword ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  if (!normQuery) return [];

  const exactWords = normQuery.split(" ").filter((w) => w.length > 0).slice(0, 8);
  const bigrams = new Set<string>();
  for (const part of normQuery.match(/[a-z0-9]{2,}|\p{Script=Han}+/gu) ?? []) {
    if (/\p{Script=Han}/u.test(part)) {
      if (part.length === 2) {
        bigrams.add(part);
      } else if (part.length > 2) {
        for (let i = 0; i < part.length - 1; i++) {
          bigrams.add(part.slice(i, i + 2));
        }
      }
    } else if (part.length >= 2) {
      bigrams.add(part);
    }
  }
  const bigramList = [...bigrams].slice(0, 32);
  const minBigramHitsWhenNoWord = bigramList.length >= 3 ? 2 : 1;

  const hits: FuzzyHistoryHit[] = [];
  for (const m of rows) {
    const bodyLower = String(m.rendered_text ?? "").normalize("NFKC").toLowerCase();
    const senderLower = String(m.sender_name ?? "").normalize("NFKC").toLowerCase();
    if (!bodyLower && !senderLower) continue;

    let score = 0;
    let bestOffset = -1;
    let bestLen = 0;

    const fullIdx = bodyLower.indexOf(normQuery);
    if (fullIdx >= 0) {
      score += 100;
      bestOffset = fullIdx;
      bestLen = normQuery.length;
    }

    let wordHits = 0;
    for (const w of exactWords) {
      const idx = bodyLower.indexOf(w);
      if (idx >= 0) {
        wordHits += 1;
        score += 24;
        if (w.length > bestLen) {
          bestLen = w.length;
          bestOffset = idx;
        }
      } else if (senderLower.includes(w)) {
        wordHits += 1;
        score += 16;
      }
    }

    let bgHits = 0;
    for (const bg of bigramList) {
      const idx = bodyLower.indexOf(bg);
      if (idx >= 0) {
        bgHits += 1;
        score += 6;
        if (bestOffset < 0 || bg.length > bestLen) {
          bestLen = bg.length;
          bestOffset = idx;
        }
      } else if (senderLower.includes(bg)) {
        bgHits += 1;
        score += 4;
      }
    }

    if (fullIdx < 0 && wordHits === 0 && bgHits < minBigramHitsWhenNoWord) {
      continue;
    }
    if (score <= 0) continue;

    hits.push({
      msg: m,
      score,
      matchOffset: Math.max(0, bestOffset),
    });
  }

  // 取最高分 top-limit，随后恢复按消息时间从旧到新排列，方便模型顺畅阅读上下文时间线
  hits.sort((a, b) => b.score - a.score || b.msg.ts_ms - a.msg.ts_ms || b.msg.id - a.msg.id);
  const top = hits.slice(0, Math.max(1, limit));
  top.sort((a, b) => a.msg.ts_ms - b.msg.ts_ms || a.msg.id - b.msg.id);
  return top;
}

/**
 * 在长消息折叠时围绕关键词命中位置居中截取（码点安全，绝不劈裂 Emoji 代理对）。
 */
export function sliceMessageAroundKeywordHit(
  safeBody: string,
  maxCodePoints: number,
  rawKeyword?: string,
  hintUtf16Offset?: number,
): string {
  if (maxCodePoints <= 0) return safeBody;
  const chars = [...safeBody];
  if (chars.length <= maxCodePoints) return safeBody;

  let utf16Offset = typeof hintUtf16Offset === "number" && hintUtf16Offset >= 0 ? hintUtf16Offset : -1;
  if (utf16Offset < 0 && rawKeyword) {
    const lower = safeBody.toLowerCase();
    const terms = rawKeyword
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    for (const t of terms) {
      const idx = lower.indexOf(t);
      if (idx >= 0) {
        utf16Offset = idx;
        break;
      }
    }
  }

  if (utf16Offset <= 0) {
    return `${chars.slice(0, maxCodePoints).join("")}…[长消息已折叠]`;
  }

  // Convert UTF-16 index to Unicode code-point index safely
  const cpIndex = [...safeBody.slice(0, utf16Offset)].length;
  const halfBefore = Math.floor(maxCodePoints * 0.35);
  if (cpIndex <= halfBefore) {
    return `${chars.slice(0, maxCodePoints).join("")}…[长消息已折叠]`;
  }

  const start = Math.max(0, Math.min(chars.length - maxCodePoints, cpIndex - halfBefore));
  const end = Math.min(chars.length, start + maxCodePoints);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < chars.length ? "…[长消息已截取命中片段]" : "";
  return `${prefix}${chars.slice(start, end).join("")}${suffix}`;
}
