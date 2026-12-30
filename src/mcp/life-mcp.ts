import crypto from "node:crypto";
import type { AlarmRow, RuntimeDB } from "../db.ts";
import type { Local4BGate } from "../gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import {
  computeNextClockOnceFireMs,
  computeNextRecurringFireMs,
  formatAlarmRepeatLabel,
  formatBeijingDateTime,
  normalizeClockTime,
  normalizeWeekdays,
  parseAlarmRepeatRule,
  resolveMidnightMorningFireMs,
  type AlarmRepeatRule,
} from "../scheduler/alarm-timing.ts";

export interface SetAlarmArgs {
  delay_minutes?: number;
  fire_at_iso?: string;
  time_of_day?: string;
  repeat?: "once" | "daily" | "weekly" | "interval";
  weekdays?: number[] | string;
  every_minutes?: number;
  note: string;
  task_prompt?: string;
}

export interface UpdateAlarmArgs {
  alarm_id: string;
  delay_minutes?: number;
  fire_at_iso?: string;
  time_of_day?: string;
  repeat?: "once" | "daily" | "weekly" | "interval";
  weekdays?: number[] | string;
  every_minutes?: number;
  note?: string;
  task_prompt?: string;
}

export class LifeMcpService {
  private readonly db: RuntimeDB;
  private readonly gate4b: Local4BGate;
  private readonly getOwnerQq?: () => string;

  constructor(db: RuntimeDB, gate4b: Local4BGate, getOwnerQq?: () => string) {
    this.db = db;
    this.gate4b = gate4b;
    this.getOwnerQq = getOwnerQq;
  }

  private lookupTriggerUtterance(turn: ActiveTurnAuth): { text: string; tsMs: number } {
    const nowMs = Date.now();
    if (turn.triggerMsgId) {
      const hit = this.db.getMessageByPlatformId(turn.scopeKey, turn.triggerMsgId);
      if (hit) {
        return { text: hit.raw_text || hit.rendered_text || "", tsMs: hit.ts_ms || nowMs };
      }
    }
    return { text: "", tsMs: nowMs };
  }

  private checkCreatorPermission(turn: ActiveTurnAuth, alarm: AlarmRow): string | null {
    if (!turn.isGroup || !alarm.creator_id) return null;
    const caller = String(turn.triggerSenderId ?? "").trim();
    if (!caller || caller === alarm.creator_id) return null;
    const ownerQq = String(this.getOwnerQq?.() ?? "").trim();
    if (ownerQq && caller === ownerQq) return null;
    return `权限不足：群聊闹钟 ${alarm.alarm_id} 由群友 (${alarm.creator_id}) 创建，仅创建者本人或机器人主人可修改或取消`;
  }

  private resolveAlarmSchedule(
    turn: ActiveTurnAuth,
    args: Omit<SetAlarmArgs, "note">,
    nowMs: number,
  ):
    | { ok: true; fireAtMs: number; repeatRuleJson: string; repeatLabel: string; midnightAdjusted: boolean }
    | { ok: false; error: string } {
    const repeatKind = args.repeat ?? "once";

    // 1. 周期性闹钟：daily / weekly / interval
    if (repeatKind === "daily" || repeatKind === "weekly" || repeatKind === "interval") {
      let rule: AlarmRepeatRule;
      if (repeatKind === "interval") {
        const mins = Math.floor(Number(args.every_minutes ?? args.delay_minutes ?? 0));
        if (!Number.isFinite(mins) || mins < 15 || mins > 10_080) {
          return { ok: false, error: "周期轮询闹钟的间隔分钟数 every_minutes 需在 15 ～ 10080 分钟（7天）之间" };
        }
        rule = { kind: "interval", everyMinutes: mins };
      } else {
        let clock = normalizeClockTime(args.time_of_day);
        if (!clock && typeof args.fire_at_iso === "string" && args.fire_at_iso.trim()) {
          const parsedIso = Date.parse(args.fire_at_iso.trim());
          if (!Number.isNaN(parsedIso)) {
            clock = formatBeijingDateTime(parsedIso).slice(11, 16);
          }
        }
        if (!clock) {
          return {
            ok: false,
            error: `${repeatKind === "daily" ? "每日" : "每周"}闹钟请传入北京时间 time_of_day（格式如 "08:00" 或 "21:30"）`,
          };
        }
        if (repeatKind === "weekly") {
          const wds = normalizeWeekdays(args.weekdays);
          if (wds.length === 0) {
            return { ok: false, error: "每周闹钟 (repeat='weekly') 请传入 weekdays 数组（1=周一 ... 7=周日，如工作日传 [1,2,3,4,5]）" };
          }
          rule = wds.length === 7 ? { kind: "daily", time: clock } : { kind: "weekly", time: clock, weekdays: wds };
        } else {
          rule = { kind: "daily", time: clock };
        }
      }

      const fireAtMs = computeNextRecurringFireMs(rule, nowMs);
      return {
        ok: true,
        fireAtMs,
        repeatRuleJson: JSON.stringify(rule),
        repeatLabel: formatAlarmRepeatLabel(rule),
        midnightAdjusted: false,
      };
    }

    // 2. 单次闹钟：delay_minutes / fire_at_iso / time_of_day
    let fireAtMs = 0;
    let usedAbsoluteTime = false;
    if (typeof args.delay_minutes === "number" && args.delay_minutes > 0) {
      fireAtMs = nowMs + Math.round(args.delay_minutes * 60_000);
    } else if (typeof args.fire_at_iso === "string" && args.fire_at_iso.trim()) {
      const parsed = Date.parse(args.fire_at_iso.trim());
      if (!Number.isNaN(parsed)) {
        fireAtMs = parsed;
        usedAbsoluteTime = true;
      }
    } else if (typeof args.time_of_day === "string" && args.time_of_day.trim()) {
      try {
        fireAtMs = computeNextClockOnceFireMs(args.time_of_day, nowMs);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    }

    let midnightAdjusted = false;
    if (usedAbsoluteTime && fireAtMs > 0) {
      const { text: utterance, tsMs } = this.lookupTriggerUtterance(turn);
      const corrected = resolveMidnightMorningFireMs(fireAtMs, utterance, tsMs || nowMs);
      if (corrected.adjusted) {
        fireAtMs = corrected.fireAtMs;
        midnightAdjusted = true;
      }
    }

    if (fireAtMs <= nowMs + 10_000) {
      return { ok: false, error: "闹钟触发时间必须至少晚于当前时间 10 秒" };
    }
    if (fireAtMs > nowMs + 90 * 86_400_000) {
      return { ok: false, error: "单次闹钟跨度不可超过 90 天" };
    }

    return {
      ok: true,
      fireAtMs,
      repeatRuleJson: "",
      repeatLabel: "单次",
      midnightAdjusted,
    };
  }

  setAlarm(turn: ActiveTurnAuth, args: SetAlarmArgs): { ok: boolean; text: string } {
    const note = String(args.note ?? "").trim();
    if (!note) return { ok: false, text: "提醒事项 note 不能为空" };

    const nowMs = Date.now();
    const existing = this.db.listPendingAlarms(turn.scopeKey);
    if (existing.length >= 15) {
      return { ok: false, text: "当前会话待触发闹钟已达上限 15 个，请先取消旧闹钟" };
    }

    const sched = this.resolveAlarmSchedule(turn, args, nowMs);
    if (!sched.ok) {
      return { ok: false, text: sched.error };
    }

    const alarmId = `alm_${crypto.randomBytes(4).toString("hex")}`;
    const cleanTaskPrompt = String(args.task_prompt ?? "").trim().slice(0, 1200);
    const sourceMsgId = String(turn.triggerMsgId ?? "").trim();
    this.db.insertAlarm({
      alarm_id: alarmId,
      scope_key: turn.scopeKey,
      fire_at_ms: sched.fireAtMs,
      note: note.slice(0, 300),
      task_prompt: cleanTaskPrompt,
      source_msg_id: sourceMsgId,
      status: "pending",
      creator_id: String(turn.triggerSenderId ?? "").trim(),
      repeat_rule: sched.repeatRuleJson,
      created_ms: nowMs,
    });

    const bjStr = formatBeijingDateTime(sched.fireAtMs).slice(0, 16);
    const midnightHint = sched.midnightAdjusted
      ? `（检测到当前处于凌晨熬夜时段，已按作息习惯将“明早”自动对齐为即将天亮的今天早晨 ${bjStr}）`
      : "";
    const promptHint = cleanTaskPrompt ? "（已独立冻结保存完整执行指令）" : "";
    return {
      ok: true,
      text: `已设定闹钟 ${alarmId} [${sched.repeatLabel}]，下次将在北京时间 ${bjStr} 唤醒当前会话${midnightHint}${promptHint}：${note.slice(0, 300)}`,
    };
  }

  updateAlarm(turn: ActiveTurnAuth, args: UpdateAlarmArgs): { ok: boolean; text: string } {
    const id = String(args.alarm_id ?? "").trim();
    if (!id) return { ok: false, text: "缺少 alarm_id" };

    const cur = this.db.getAlarmById(id, turn.scopeKey);
    if (!cur || cur.status !== "pending") {
      return { ok: false, text: `未找到当前会话下处于待触发状态的闹钟 ${id}` };
    }
    const permErr = this.checkCreatorPermission(turn, cur);
    if (permErr) return { ok: false, text: permErr };

    const hasTimingChange =
      args.delay_minutes !== undefined ||
      args.fire_at_iso !== undefined ||
      args.time_of_day !== undefined ||
      args.repeat !== undefined ||
      args.weekdays !== undefined ||
      args.every_minutes !== undefined;

    const nextNote = args.note !== undefined ? String(args.note).trim().slice(0, 300) : cur.note;
    if (!nextNote) return { ok: false, text: "修改后的提醒事项 note 不能为空" };
    const nextTaskPrompt =
      args.task_prompt !== undefined
        ? String(args.task_prompt).trim().slice(0, 1200)
        : (cur.task_prompt ?? "");
    const hasPromptChange = nextTaskPrompt !== (cur.task_prompt ?? "");
    if (!hasTimingChange && nextNote === cur.note && !hasPromptChange) {
      return { ok: false, text: "未提供需要修改的时间、周期或提醒内容" };
    }

    let nextFireMs = cur.fire_at_ms;
    let nextRepeatJson = cur.repeat_rule ?? "";
    let repeatLabel = formatAlarmRepeatLabel(parseAlarmRepeatRule(nextRepeatJson));
    let midnightAdjusted = false;

    if (hasTimingChange) {
      const prevRule = parseAlarmRepeatRule(cur.repeat_rule);
      const effectiveRepeat =
        args.repeat ??
        (args.delay_minutes !== undefined || args.fire_at_iso !== undefined
          ? "once"
          : (prevRule?.kind ?? "once"));
      const sched = this.resolveAlarmSchedule(
        turn,
        {
          ...args,
          repeat: effectiveRepeat,
          time_of_day:
            args.time_of_day ??
            (prevRule && "time" in prevRule ? prevRule.time : undefined),
          weekdays:
            args.weekdays ??
            (prevRule && prevRule.kind === "weekly" ? prevRule.weekdays : undefined),
          every_minutes:
            args.every_minutes ??
            (prevRule && prevRule.kind === "interval" ? prevRule.everyMinutes : undefined),
        },
        Date.now(),
      );
      if (!sched.ok) return { ok: false, text: sched.error };
      nextFireMs = sched.fireAtMs;
      nextRepeatJson = sched.repeatRuleJson;
      repeatLabel = sched.repeatLabel;
      midnightAdjusted = sched.midnightAdjusted;
    }

    const updated = this.db.updatePendingAlarm(id, turn.scopeKey, {
      fire_at_ms: nextFireMs,
      note: nextNote,
      task_prompt: args.task_prompt !== undefined ? nextTaskPrompt : undefined,
      repeat_rule: nextRepeatJson,
    });
    if (!updated) {
      return { ok: false, text: `闹钟 ${id} 状态已变化，请重新查看列表` };
    }
    const bjStr = formatBeijingDateTime(nextFireMs).slice(0, 16);
    const midnightHint = midnightAdjusted
      ? `（凌晨“明早”已自动对齐为今天早晨 ${bjStr}）`
      : "";
    return {
      ok: true,
      text: `已更新闹钟 ${id} [${repeatLabel}]，下次触发时间：北京时间 ${bjStr}${midnightHint}，内容：${nextNote}`,
    };
  }

  listAlarms(turn: ActiveTurnAuth): { ok: boolean; text: string } {
    const rows = this.db.listPendingAlarms(turn.scopeKey);
    if (rows.length === 0) {
      return { ok: true, text: "当前会话没有待触发的闹钟" };
    }
    return {
      ok: true,
      text: rows
        .map((a) => {
          const ruleLabel = formatAlarmRepeatLabel(parseAlarmRepeatRule(a.repeat_rule));
          const bjStr = formatBeijingDateTime(a.fire_at_ms).slice(0, 16);
          const who = turn.isGroup && a.creator_id ? ` | 创建人:${a.creator_id}` : "";
          const promptBadge = a.task_prompt ? " [含冻结执行指令]" : "";
          return `- ${a.alarm_id} | [${ruleLabel}] 下次: ${bjStr}${who}${promptBadge} | ${a.note}`;
        })
        .join("\n"),
    };
  }

  cancelAlarm(turn: ActiveTurnAuth, args: { alarm_id: string }): { ok: boolean; text: string } {
    const id = String(args.alarm_id ?? "").trim();
    if (!id) return { ok: false, text: "缺少 alarm_id" };
    const cur = this.db.getAlarmById(id, turn.scopeKey);
    if (!cur || cur.status !== "pending") {
      return { ok: false, text: `未找到当前会话下处于待触发状态的闹钟 ${id}` };
    }
    const permErr = this.checkCreatorPermission(turn, cur);
    if (permErr) return { ok: false, text: permErr };

    const ok = this.db.cancelAlarm(id, turn.scopeKey);
    return ok
      ? { ok: true, text: `已取消闹钟 ${id}` }
      : { ok: false, text: `未找到当前会话下处于待触发状态的闹钟 ${id}` };
  }

  updateInterests(
    turn: ActiveTurnAuth,
    args: {
      action?: "set" | "get" | "clear";
      group_id?: string;
      codewords?: string[];
      group_rules?: string;
      keywords?: string[];
    },
  ): { ok: boolean; text: string } {
    const ownerQq = String(this.getOwnerQq?.() || this.gate4b.ownerQq || "").trim();
    const isOwnerPrivate =
      Boolean(ownerQq) &&
      !turn.isGroup &&
      !turn.mixedNonOwner &&
      turn.scopeKey === `private:${ownerQq}` &&
      (!turn.triggerSenderId || turn.triggerSenderId === ownerQq);

    const verifyOwnerInGroupTurn = (): boolean => {
      if (!ownerQq || !turn.isGroup || turn.mixedNonOwner) return false;
      if (turn.triggerSenderId !== ownerQq) return false;
      if (
        Array.isArray(turn.taskSources) &&
        turn.taskSources.length > 0 &&
        !turn.taskSources.every((s) => s.senderId === ownerQq)
      ) {
        return false;
      }
      if (!turn.triggerMsgId) return true;
      const row = this.db.getMessageByPlatformId?.(turn.scopeKey, turn.triggerMsgId);
      if (!row) return true;
      return !row.is_recalled && row.sender_id === ownerQq;
    };

    const requestedGid = String(args.group_id ?? "").trim();
    const hasPerGroupFields =
      args.action === "get" ||
      args.action === "clear" ||
      Boolean(requestedGid) ||
      args.codewords !== undefined ||
      args.group_rules !== undefined;

    // 兼容纯全局动态兴趣词更新（严格要求主人身份，拦截任何非主人私聊或混批群轮次）
    if (!hasPerGroupFields && Array.isArray(args.keywords)) {
      if (!isOwnerPrivate && !verifyOwnerInGroupTurn()) {
        return {
          ok: false,
          text: "权限拦截：注意力门控关注话题与规则仅限机器人主人修改",
        };
      }
      const saved = this.gate4b.setDynamicInterests(args.keywords.map(String));
      return {
        ok: true,
        text: `已更新全局注意力门控近期关注话题词：${saved.join("、") || "（已清空）"}`,
      };
    }

    // 解析目标群号（群内默认锁定当前群、禁止跨群；主人私聊需显式传 group_id）
    let targetGroupId = "";
    if (turn.isGroup && turn.scopeKey.startsWith("group:")) {
      const currentGid = turn.scopeKey.slice("group:".length);
      if (requestedGid && requestedGid !== currentGid) {
        return {
          ok: false,
          text: `会话隔离拦截：当前在群 ${currentGid} 内仅允许查看或修改本群注意力规则，不可跨群操作 "${requestedGid}"`,
        };
      }
      targetGroupId = currentGid;
    } else if (isOwnerPrivate) {
      if (!/^[1-9]\d{4,19}$/.test(requestedGid)) {
        return {
          ok: false,
          text: "私聊操作群专属注意力规则时，请传入目标群的纯数字 group_id（或仅传 keywords 更新全局关注词）",
        };
      }
      targetGroupId = requestedGid;
    } else {
      return {
        ok: false,
        text: "权限拦截：普通好友私聊不支持配置群聊注意力门控规则",
      };
    }

    const effectiveAction: "set" | "get" | "clear" =
      args.action === "get" || args.action === "clear"
        ? args.action
        : args.codewords === undefined && args.group_rules === undefined && args.keywords === undefined
          ? "get"
          : "set";

    if (effectiveAction === "get") {
      const cur = this.gate4b.getGroupAttentionRule(targetGroupId);
      if (cur.codewords.length === 0 && !cur.rules) {
        return {
          ok: true,
          text: `群 ${targetGroupId} 当前未设置专属注意力补充规则与唤醒暗号（沿用全局默认门控规则）`,
        };
      }
      return {
        ok: true,
        text: [
          `群 ${targetGroupId} 当前生效的专属注意力配置（热更新免重启）：`,
          `- 唤醒暗号: ${cur.codewords.length > 0 ? cur.codewords.join("、") : "（未设置）"}`,
          `- 专属规则: ${cur.rules || "（未设置）"}`,
        ].join("\n"),
      };
    }

    // 写入或清空按群专属注意力规则：严格校验主人身份
    if (!isOwnerPrivate && !verifyOwnerInGroupTurn()) {
      return {
        ok: false,
        text: "权限拦截：群专属注意力门控规则与唤醒暗号仅限机器人主人设置或修改",
      };
    }

    if (effectiveAction === "clear") {
      this.gate4b.clearGroupAttentionRule(targetGroupId);
      return {
        ok: true,
        text: `已清空群 ${targetGroupId} 的专属注意力规则与唤醒暗号，已即时回退至全局默认门控规则`,
      };
    }

    // Partial update support: omitting codewords or group_rules preserves existing value on that group unless explicitly passed
    const prev = this.gate4b.getGroupAttentionRule(targetGroupId);
    const nextCodewords =
      args.codewords !== undefined ? args.codewords : prev.codewords;
    let nextRules =
      args.group_rules !== undefined ? String(args.group_rules) : prev.rules;
    if (args.group_rules === undefined && Array.isArray(args.keywords) && args.keywords.length > 0) {
      const kwClean = args.keywords.map((s) => String(s).trim()).filter(Boolean).slice(0, 15);
      if (kwClean.length > 0) {
        const kwLine = `重点关注话题：${kwClean.join("、")}`;
        nextRules = prev.rules ? `${prev.rules}\n${kwLine}` : kwLine;
      }
    }

    const res = this.gate4b.setGroupAttentionRule(targetGroupId, {
      codewords: nextCodewords,
      rules: nextRules,
    });
    if (!res.ok) {
      return { ok: false, text: res.error };
    }
    if (res.entry.codewords.length === 0 && !res.entry.rules) {
      return {
        ok: true,
        text: `群 ${targetGroupId} 的专属注意力规则已置空，回退至全局默认门控规则`,
      };
    }
    return {
      ok: true,
      text: [
        `已热更新群 ${targetGroupId} 的专属注意力规则（立即生效，无需重启）：`,
        `- 唤醒暗号: ${res.entry.codewords.length > 0 ? res.entry.codewords.join("、") : "（无）"}`,
        `- 专属规则: ${res.entry.rules || "（无）"}`,
      ].join("\n"),
    };
  }
}
