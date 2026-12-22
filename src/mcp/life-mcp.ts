import crypto from "node:crypto";
import type { RuntimeDB } from "../db.ts";
import type { Local4BGate } from "../gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";

export class LifeMcpService {
  private readonly db: RuntimeDB;
  private readonly gate4b: Local4BGate;

  constructor(db: RuntimeDB, gate4b: Local4BGate) {
    this.db = db;
    this.gate4b = gate4b;
  }

  setAlarm(
    turn: ActiveTurnAuth,
    args: { delay_minutes?: number; fire_at_iso?: string; note: string },
  ): { ok: boolean; text: string } {
    const note = String(args.note ?? "").trim();
    if (!note) return { ok: false, text: "提醒事项 note 不能为空" };

    let fireAtMs = 0;
    if (typeof args.delay_minutes === "number" && args.delay_minutes > 0) {
      fireAtMs = Date.now() + Math.round(args.delay_minutes * 60_000);
    } else if (typeof args.fire_at_iso === "string" && args.fire_at_iso.trim()) {
      const parsed = Date.parse(args.fire_at_iso.trim());
      if (!Number.isNaN(parsed)) fireAtMs = parsed;
    }

    if (fireAtMs <= Date.now() + 10_000) {
      return { ok: false, text: "闹钟触发时间必须至少晚于当前时间 10 秒" };
    }
    if (fireAtMs > Date.now() + 30 * 86_400_000) {
      return { ok: false, text: "闹钟跨度不可超过 30 天" };
    }

    const existing = this.db.listPendingAlarms(turn.scopeKey);
    if (existing.length >= 10) {
      return { ok: false, text: "当前会话待触发闹钟已达上限 10 个，请先取消旧闹钟" };
    }

    const alarmId = `alm_${crypto.randomBytes(4).toString("hex")}`;
    this.db.insertAlarm({
      alarm_id: alarmId,
      scope_key: turn.scopeKey,
      fire_at_ms: fireAtMs,
      note: note.slice(0, 240),
      status: "pending",
      created_ms: Date.now(),
    });

    return {
      ok: true,
      text: `已设定闹钟 ${alarmId}，将在 ${new Date(fireAtMs).toLocaleString("zh-CN", { hour12: false })} 唤醒当前会话：${note}`,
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
        .map(
          (a) =>
            `- ${a.alarm_id} | ${new Date(a.fire_at_ms).toLocaleString("zh-CN", { hour12: false })} | ${a.note}`,
        )
        .join("\n"),
    };
  }

  cancelAlarm(turn: ActiveTurnAuth, args: { alarm_id: string }): { ok: boolean; text: string } {
    const id = String(args.alarm_id ?? "").trim();
    if (!id) return { ok: false, text: "缺少 alarm_id" };
    const ok = this.db.cancelAlarm(id, turn.scopeKey);
    return ok
      ? { ok: true, text: `已取消闹钟 ${id}` }
      : { ok: false, text: `未找到当前会话下处于待触发状态的闹钟 ${id}` };
  }

  updateInterests(_turn: ActiveTurnAuth, args: { keywords: string[] }): { ok: boolean; text: string } {
    const list = Array.isArray(args.keywords) ? args.keywords.map(String) : [];
    const saved = this.gate4b.setDynamicInterests(list);
    return {
      ok: true,
      text: `已更新本地注意力门控近期兴趣话题词：${saved.join("、") || "（已清空）"}`,
    };
  }
}
