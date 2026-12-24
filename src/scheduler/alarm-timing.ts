/**
 * 定时闹钟周期推算与熬夜党“明早”语义自动纠偏工具（北京时间 UTC+8 基准）
 */

export type AlarmRepeatRule =
  | { kind: "daily"; time: string }
  | { kind: "weekly"; time: string; weekdays: number[] }
  | { kind: "interval"; everyMinutes: number };

const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const BEIJING_OFFSET_MS = 8 * 3_600_000;
const CLOCK_RE = /^([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/;

const WEEKDAY_NAMES = ["一", "二", "三", "四", "五", "六", "日"] as const;

/** 将时间戳格式化为北京时间 "YYYY-MM-DD HH:mm:ss" */
export function formatBeijingDateTime(ms: number): string {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 19).replace("T", " ");
}

/** 校验并规范化 "HH:mm" 或 "HH:mm:ss" 时间字符串 */
export function normalizeClockTime(raw: unknown): string | null {
  const s = String(raw ?? "").trim();
  const m = CLOCK_RE.exec(s);
  if (!m) return null;
  const sec = m[3] ? `:${m[3]}` : "";
  return `${m[1]}:${m[2]}${sec}`;
}

/** 将北京时间 "YYYY-MM-DD HH:mm[:ss]" 解析为 UTC 毫秒时间戳（严格校验防非法日期溢出） */
export function parseBeijingDateTimeMs(dateTimeStr: string): number {
  const clean = dateTimeStr.trim().replace("T", " ");
  const normalized = clean.length === 16 ? `${clean}:00` : clean;
  const ms = Date.parse(`${normalized.replace(" ", "T")}+08:00`);
  if (!Number.isFinite(ms) || formatBeijingDateTime(ms) !== normalized) {
    throw new RangeError(`无效的北京时间字符串: "${dateTimeStr}"`);
  }
  return ms;
}

/** 规范化星期列表 (1=周一 .. 7=周日) */
export function normalizeWeekdays(raw: unknown): number[] {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[\s,，、;；]+/).filter(Boolean)
      : [];
  const nums = new Set<number>();
  for (const item of list) {
    const n = Number(item);
    if (Number.isInteger(n) && n >= 1 && n <= 7) {
      nums.add(n);
    }
  }
  return [...nums].sort((a, b) => a - b);
}

/** 安全反序列化存储于 SQLite 的 repeat_rule JSON 字符串 */
export function parseAlarmRepeatRule(rawJson?: string | null): AlarmRepeatRule | null {
  const trimmed = String(rawJson ?? "").trim();
  if (!trimmed) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj.kind === "daily") {
      const t = normalizeClockTime(obj.time);
      return t ? { kind: "daily", time: t } : null;
    }
    if (obj.kind === "weekly") {
      const t = normalizeClockTime(obj.time);
      const wds = normalizeWeekdays(obj.weekdays);
      if (!t || wds.length === 0) return null;
      return wds.length === 7 ? { kind: "daily", time: t } : { kind: "weekly", time: t, weekdays: wds };
    }
    if (obj.kind === "interval") {
      const mins = Number(obj.everyMinutes);
      if (Number.isInteger(mins) && mins >= 15 && mins <= 10_080) {
        return { kind: "interval", everyMinutes: mins };
      }
      return null;
    }
    return null;
  } catch {
    return null;
  }
}

/** 渲染人类可读的周期描述（如 "单次"、"每天 08:00"、"每周一、三、五 09:30"、"每 60 分钟"） */
export function formatAlarmRepeatLabel(rule: AlarmRepeatRule | null): string {
  if (!rule) return "单次";
  if (rule.kind === "daily") return `每天 ${rule.time}`;
  if (rule.kind === "weekly") {
    if (
      rule.weekdays.length === 5 &&
      rule.weekdays[0] === 1 &&
      rule.weekdays[4] === 5
    ) {
      return `工作日(周一至周五) ${rule.time}`;
    }
    return `每周${rule.weekdays.map((n) => WEEKDAY_NAMES[n - 1]).join("、")} ${rule.time}`;
  }
  return `每 ${rule.everyMinutes} 分钟`;
}

/**
 * 计算单次或周期闹钟的下一次触发毫秒时间戳：
 * - 基于原定计划边界推算，离线期间若错过多次触发，自动合并为即将到来的单次未来触发（绝不连环补炸群聊）。
 */
export function computeNextRecurringFireMs(
  rule: AlarmRepeatRule,
  nowMs: number,
  previousScheduledMs?: number,
): number {
  const anchorMs =
    previousScheduledMs !== undefined && Number.isFinite(previousScheduledMs)
      ? Math.max(nowMs, previousScheduledMs)
      : nowMs;

  if (rule.kind === "daily" || rule.kind === "weekly") {
    const todayDateStr = formatBeijingDateTime(anchorMs).slice(0, 10);
    const todayCandidateMs = parseBeijingDateTimeMs(`${todayDateStr} ${rule.time}`);
    const allowedDays = rule.kind === "weekly" ? rule.weekdays : null;

    for (let d = 0; d <= 8; d++) {
      const candidateMs = todayCandidateMs + d * DAY_MS;
      if (candidateMs <= anchorMs) continue;
      const bjWeekday = new Date(candidateMs + BEIJING_OFFSET_MS).getUTCDay() || 7;
      if (!allowedDays || allowedDays.includes(bjWeekday)) {
        return candidateMs;
      }
    }
    throw new RangeError("未能匹配到有效的星期触发点");
  }

  // interval
  const stepMs = rule.everyMinutes * MINUTE_MS;
  if (previousScheduledMs !== undefined && Number.isFinite(previousScheduledMs)) {
    const elapsed = Math.max(0, nowMs - previousScheduledMs);
    return previousScheduledMs + (Math.floor(elapsed / stepMs) + 1) * stepMs;
  }
  return nowMs + stepMs;
}

/** 计算当天（若已过则顺延次日）指定北京时间 "HH:mm[:ss]" 的单次触发时间戳 */
export function computeNextClockOnceFireMs(clockTime: string, nowMs: number): number {
  const norm = normalizeClockTime(clockTime);
  if (!norm) {
    throw new RangeError(`无效的时间格式 "${clockTime}"（请使用 HH:mm，如 "08:00"）`);
  }
  const todayDateStr = formatBeijingDateTime(nowMs).slice(0, 10);
  const todayAt = parseBeijingDateTimeMs(`${todayDateStr} ${norm}`);
  return todayAt > nowMs + 10_000 ? todayAt : todayAt + DAY_MS;
}

const MIDNIGHT_MORNING_PHRASE_RE = /明(?:早|晨|天(?:一早|早上|上午|清晨)|儿(?:个)?早)/u;
const EXPLICIT_CALENDAR_OVERRIDE_RE =
  /(?:\d{1,4}[-/.年]\d{1,2}|[零〇一二三四五六七八九十\d]{1,4}\s*[年月号日]|周[一二三四五六日天1-7]|星期|礼拜|后天|大后天|下个?月|隔天|次日|过了今天|每天|每日|每早|每隔|工作日)/u;

/**
 * 熬夜党“明早”语义纠偏（借鉴 Gaphis/Pot `resolveMorning`）：
 * - 当群友/用户在北京时间凌晨 `00:00 ～ 05:59` 还没睡、说“明早 8 点提醒我…”时，
 *   大模型按日历字面“明天”常会加 1 天定到 28 小时后的次日早上；
 * - 若原话未显式指定具体日期/星期/次日，且目标时刻为次日上午（04:00~11:59），
 *   自动校准为即将天亮的“今天早晨”同一时刻！
 */
export function resolveMidnightMorningFireMs(
  requestedFireMs: number,
  utterance: string,
  sentAtMs: number,
): { fireAtMs: number; adjusted: boolean } {
  if (!Number.isFinite(requestedFireMs) || !utterance) {
    return { fireAtMs: requestedFireMs, adjusted: false };
  }
  const sentBj = formatBeijingDateTime(sentAtMs);
  const sentHour = Number(sentBj.slice(11, 13));
  if (sentHour < 0 || sentHour >= 6) {
    return { fireAtMs: requestedFireMs, adjusted: false };
  }
  if (!MIDNIGHT_MORNING_PHRASE_RE.test(utterance) || EXPLICIT_CALENDAR_OVERRIDE_RE.test(utterance)) {
    return { fireAtMs: requestedFireMs, adjusted: false };
  }

  const reqBj = formatBeijingDateTime(requestedFireMs);
  const tomorrowBjDate = formatBeijingDateTime(sentAtMs + DAY_MS).slice(0, 10);
  const reqHour = Number(reqBj.slice(11, 13));
  if (reqBj.slice(0, 10) !== tomorrowBjDate || reqHour < 4 || reqHour >= 12) {
    return { fireAtMs: requestedFireMs, adjusted: false };
  }

  const candidateTodayMs = parseBeijingDateTimeMs(`${sentBj.slice(0, 10)}${reqBj.slice(10)}`);
  if (candidateTodayMs > sentAtMs + 15_000) {
    return { fireAtMs: candidateTodayMs, adjusted: true };
  }
  return { fireAtMs: requestedFireMs, adjusted: false };
}
