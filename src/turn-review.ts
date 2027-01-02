import type { DatabaseSync } from "node:sqlite";

const statuses = [
  "running", "sent", "silent", "error", "timeout", "pending", "blocked",
  "canceled", "unknown", "task_failed", "compose_failed", "stale", "skipped", "send_failed",
] as const;
export type ReviewStatus = typeof statuses[number];
export type ReviewStage = string;
export const JSON_PARSE_FAILURE_STAGE = "参数解析失败";
export const TOOL_FAILURE_STAGE = "工具未恢复失败";

function extractFailedToolsFromEvents(
  events: ReadonlyArray<{ stage: string; note: string }>,
): string[] {
  const seen = new Set<string>();
  for (const ev of events) {
    if (ev.stage !== TOOL_FAILURE_STAGE || !ev.note) continue;
    const raw = ev.note.replace(/^未恢复工具:\s*/, "");
    for (const part of raw.split(",")) {
      const name = part.trim();
      if (/^[a-zA-Z0-9_.:-]{1,80}$/.test(name)) {
        seen.add(name);
      }
    }
  }
  return [...seen];
}

export interface ReviewEvent {
  turnId: string;
  scopeKey: string;
  tier?: number;
  messageIds?: string[];
  /** 同批内可混有直接呼叫和旁听消息，以单条来源为准。 */
  direct?: boolean;
  status?: ReviewStatus;
  /** 仅使用程序生成的简短说明，不传入提示词、模型原文、工具参数或原始异常。 */
  stage: ReviewStage;
  note: string;
  backend?: string;
  model?: string;
  durationMs?: number;
  /** 本次事件新增的确认发送数，含后续分身回传。 */
  sent?: number;
  taskId?: string;
}

interface ReviewFilter {
  scope?: string;
  status?: string;
  tier?: number;
  q?: string;
  msgId?: string;
  turnId?: string;
  limit?: number;
  offset?: number;
  /** 仅本机已鉴权 WebUI 开启撤回存档时传 true，用于复盘面板展示撤回前摘要 */
  preserveRecalledForWebUi?: boolean;
}

interface ReviewRow {
  turnId: string;
  scopeKey: string;
  tier: number;
  status: ReviewStatus;
  startedMs: number;
  updatedMs: number;
  backend: string;
  model: string;
  durationMs: number;
  sent: number;
}

const maxTurns = 5000;
const maxAgeMs = 30 * 86_400_000;

export class TurnReviewStore {
  private readonly db: DatabaseSync;
  private writes = 0;
  private warned = false;

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS turn_reviews (
        turn_id TEXT PRIMARY KEY, scope_key TEXT NOT NULL, tier INTEGER NOT NULL,
        started_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL, status TEXT NOT NULL,
        backend TEXT NOT NULL, model TEXT NOT NULL, duration_ms INTEGER NOT NULL, sent INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_recent ON turn_reviews(updated_ms);
      CREATE INDEX IF NOT EXISTS review_scope ON turn_reviews(scope_key, updated_ms);
      CREATE TABLE IF NOT EXISTS turn_review_sources (
        turn_id TEXT NOT NULL REFERENCES turn_reviews(turn_id) ON DELETE CASCADE,
        msg_id TEXT NOT NULL, is_direct INTEGER NOT NULL,
        PRIMARY KEY (turn_id, msg_id)
      );
      CREATE INDEX IF NOT EXISTS review_source_msg ON turn_review_sources(msg_id);
      CREATE TABLE IF NOT EXISTS turn_review_events (
        turn_id TEXT NOT NULL REFERENCES turn_reviews(turn_id) ON DELETE CASCADE,
        ts INTEGER NOT NULL, stage TEXT NOT NULL, note TEXT NOT NULL,
        status TEXT NOT NULL, task_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS review_timeline ON turn_review_events(turn_id);
    `);
  }

  /** 复盘失败不得改变调度结果，特别是不能触发重发。 */
  private write(fn: () => void): void {
    try {
      this.db.exec("SAVEPOINT record_review");
      fn();
      this.db.exec("RELEASE record_review");
      this.warned = false;
    } catch {
      try { this.db.exec("ROLLBACK TO record_review; RELEASE record_review"); } catch { /* 已关闭 */ }
      if (!this.warned) console.warn("[Review] 对话复盘写入失败，请检查 SQLite 数据库。");
      this.warned = true;
    }
  }

  private prune(now: number): void {
    this.db.prepare("DELETE FROM turn_reviews WHERE updated_ms < ?").run(now - maxAgeMs);
    this.db.prepare(`
      DELETE FROM turn_reviews WHERE rowid IN (
        SELECT rowid FROM turn_reviews ORDER BY updated_ms DESC, rowid DESC LIMIT -1 OFFSET ?
      )
    `).run(maxTurns);
  }

  /** 仅在守护进程取得独占运行权后调用，不回放任何任务或发送请求。 */
  markInterrupted(): void {
    this.write(() => {
      const now = Date.now();
      this.prune(now);
      this.db.prepare(`
        INSERT INTO turn_review_events (turn_id, ts, stage, note, status, task_id)
        SELECT turn_id, ?, '服务重启', '未确认上一次处理结果，未自动重发', 'unknown', ''
        FROM turn_reviews WHERE status IN ('running', 'pending')
      `).run(now);
      this.db.prepare(`
        UPDATE turn_reviews SET status='unknown', updated_ms=? WHERE status IN ('running', 'pending')
      `).run(now);
    });
  }

  record(event: ReviewEvent): void {
    this.write(() => {
      const now = Date.now();
      const { turnId, scopeKey, status, tier } = event;
      const saved = this.db.prepare(`
        INSERT INTO turn_reviews (turn_id, scope_key, started_ms, updated_ms, tier, status, backend, model, duration_ms, sent)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(turn_id) DO UPDATE SET
          updated_ms=excluded.updated_ms, tier=COALESCE(?, tier), status=COALESCE(?, status),
          backend=COALESCE(NULLIF(excluded.backend,''), backend), model=COALESCE(NULLIF(excluded.model,''), model),
          duration_ms=COALESCE(?, duration_ms), sent=sent + excluded.sent
        WHERE scope_key = excluded.scope_key
      `).run(
        turnId, scopeKey, now, now, tier ?? 0, status ?? "running",
        event.backend ?? "", event.model ?? "", event.durationMs ?? 0, event.sent ?? 0,
        tier ?? null, status ?? null, event.durationMs ?? null,
      );
      if (!saved.changes) return; // 同名轮次也不能跨会话串联。
      if (event.messageIds?.length) {
        const link = this.db.prepare("INSERT OR IGNORE INTO turn_review_sources (turn_id, msg_id, is_direct) VALUES (?, ?, ?)");
        const direct = Number(event.direct ?? (tier === 1));
        for (const id of event.messageIds) if (id) link.run(turnId, id, direct);
      }
      this.db.prepare(`
        INSERT INTO turn_review_events (turn_id, ts, stage, note, status, task_id) VALUES (?, ?, ?, ?, ?, ?)
      `).run(turnId, now, event.stage.slice(0, 48), event.note.slice(0, 240), status ?? "", event.taskId ?? "");
      if (++this.writes % 100 === 0) this.prune(now);
    });
  }

  list(filter: ReviewFilter = {}) {
    const clauses = ["r.updated_ms >= ?"];
    const params: (string | number)[] = [Date.now() - maxAgeMs];
    const add = (condition: string, ...values: (string | number)[]) => {
      clauses.push(condition);
      params.push(...values);
    };
    if (filter.scope) add("r.scope_key = ?", filter.scope);
    if (filter.turnId) add("r.turn_id = ?", filter.turnId);
    const byMsg = "r.turn_id IN (SELECT turn_id FROM turn_review_sources WHERE msg_id = ?)";
    if (filter.msgId) add(byMsg, filter.msgId);
    if (filter.q) add(`(r.turn_id = ? OR ${byMsg})`, filter.q, filter.q);
    if (filter.tier !== undefined) {
      if (![0, 1, 2, 3].includes(filter.tier)) throw new Error("唤醒层级无效");
      add("r.tier = ?", filter.tier);
    }
    const status = filter.status;
    if (status === "unanswered") {
      add(`r.tier=1 AND r.sent=0 AND r.status NOT IN ('running','pending','canceled')
        AND EXISTS (
          SELECT 1 FROM turn_review_sources s JOIN messages m
          ON m.scope_key=r.scope_key AND m.platform_msg_id=s.msg_id
          WHERE s.turn_id=r.turn_id AND s.is_direct=1 AND m.is_recalled=0
        )`);
    } else if (status === "format_error") {
      add("EXISTS (SELECT 1 FROM turn_review_events e WHERE e.turn_id=r.turn_id AND e.stage=?)", JSON_PARSE_FAILURE_STAGE);
    } else if (status === "tool_failed") {
      add("EXISTS (SELECT 1 FROM turn_review_events e WHERE e.turn_id=r.turn_id AND e.stage=?)", TOOL_FAILURE_STAGE);
    } else if (status) {
      if (!statuses.includes(status as ReviewStatus)) throw new Error("复盘状态无效");
      if (["task_failed", "compose_failed", "stale", "send_failed", "timeout", "blocked"].includes(status)) {
        // 即使随后发出兜底、重试成功或另一分身回传，仍能按当时的事件筛选整轮。
        add("EXISTS (SELECT 1 FROM turn_review_events e WHERE e.turn_id=r.turn_id AND e.status=?)", status);
      } else {
        add("r.status = ?", status);
      }
    }
    const limit = Math.min(50, Math.max(1, filter.limit ?? 20));
    const offset = Math.max(0, filter.offset ?? 0);
    if (!Number.isSafeInteger(limit) || !Number.isSafeInteger(offset)) throw new Error("复盘分页参数无效");
    const from = `FROM turn_reviews r WHERE ${clauses.join(" AND ")}`;
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS total ${from}`).get(...params)!.total);
    const models = this.db.prepare(`
      SELECT backend, model, COUNT(*) AS count, ROUND(AVG(duration_ms)) AS avgDurationMs
      ${from} AND model != '' AND duration_ms > 0 GROUP BY backend, model ORDER BY count DESC
    `).all(...params) as Array<{ backend: string; model: string; count: number; avgDurationMs: number }>;
    const rows = this.db.prepare(`
      SELECT turn_id AS turnId, scope_key AS scopeKey, tier, status, started_ms AS startedMs,
        updated_ms AS updatedMs, backend, model, duration_ms AS durationMs, sent
      ${from} ORDER BY updated_ms DESC, rowid DESC LIMIT ? OFFSET ?
    `).all(...params, limit, offset) as unknown as ReviewRow[];
    const timeline = this.db.prepare(`
      SELECT ts, stage, note, status, task_id AS taskId FROM turn_review_events WHERE turn_id=? ORDER BY rowid
    `);
    const preserveRecalled = Boolean(filter.preserveRecalledForWebUi);
    const sources = preserveRecalled
      ? this.db.prepare(`
          SELECT s.msg_id AS msgId, s.is_direct AS direct, m.is_recalled AS recalled,
            CASE
              WHEN m.is_recalled=0 OR m.webui_rendered_text != '' THEN substr(m.sender_name, 1, 60)
              ELSE ''
            END AS senderName,
            CASE
              WHEN m.is_recalled=0 THEN substr(m.rendered_text, 1, 160)
              WHEN m.webui_rendered_text != '' THEN substr(m.webui_rendered_text, 1, 160)
              ELSE ''
            END AS preview
          FROM turn_review_sources s LEFT JOIN messages m ON m.scope_key=? AND m.platform_msg_id=s.msg_id
          WHERE s.turn_id=? ORDER BY s.rowid
        `)
      : this.db.prepare(`
          SELECT s.msg_id AS msgId, s.is_direct AS direct, m.is_recalled AS recalled,
            CASE WHEN m.is_recalled=0 THEN substr(m.sender_name, 1, 60) ELSE '' END AS senderName,
            CASE WHEN m.is_recalled=0 THEN substr(m.rendered_text, 1, 160) ELSE '' END AS preview
          FROM turn_review_sources s LEFT JOIN messages m ON m.scope_key=? AND m.platform_msg_id=s.msg_id
          WHERE s.turn_id=? ORDER BY s.rowid
        `);
    const items = rows.map(row => {
      const events = timeline.all(row.turnId) as Array<{ ts: number; stage: string; note: string; status: ReviewStatus | ""; taskId: string }>;
      return {
        ...row,
        failedTools: extractFailedToolsFromEvents(events),
        events,
        messages: sources.all(row.scopeKey, row.turnId).map(m => ({
          msgId: String(m.msgId), direct: Boolean(m.direct), recalled: Boolean(m.recalled),
          senderName: String(m.senderName), preview: String(m.preview),
        })),
      };
    });
    return { total, items, models };
  }
}
