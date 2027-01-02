import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { TurnReviewStore } from "./turn-review.ts";
import {
  computeNextRecurringFireMs,
  parseAlarmRepeatRule,
} from "./scheduler/alarm-timing.ts";
import { rankStickersForQuery, summarizeAvailableStickerMoods } from "./qq/sticker-matcher.ts";

export interface StoredMessage {
  id: number;
  scope_key: string;
  platform_msg_id: string;
  sender_id: string;
  sender_name: string;
  is_bot: number;
  is_self: number;
  raw_text: string;
  rendered_text: string;
  reply_to_msg_id?: string;
  media_json: string;
  webui_rendered_text?: string;
  webui_media_json?: string;
  is_recalled: number;
  distilled: number;
  ts_ms: number;
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 提取渲染文本中内联的 `[引用 ... (msg_id=xxx)...]` / `[回复... (msg_id=xxx)...]` 父消息 ID */
export function extractInlineQuotedMsgIds(renderedText: string): string[] {
  if (!renderedText || !renderedText.includes("msg_id=")) return [];
  const ids = new Set<string>();
  const re = /\[(?:引用[^(\]\n]*?|回复[^(\]\n]*?)\(msg_id=([^)\s"]+)\)/g;
  for (const m of renderedText.matchAll(re)) {
    const id = String(m[1] ?? "").trim();
    if (id) ids.add(id);
  }
  return [...ids];
}

/** 原地擦除子孙消息 `rendered_text` 中对已撤回父消息的内联引用原文快照（配合 `PRAGMA secure_delete = ON` 物理覆写） */
export function scrubRecalledQuoteSnippets(
  renderedText: string,
  recalledMsgIds: ReadonlySet<string>,
): { changed: boolean; text: string } {
  if (!renderedText || recalledMsgIds.size === 0 || !renderedText.includes("msg_id=")) {
    return { changed: false, text: renderedText };
  }
  let next = renderedText;
  for (const rawId of recalledMsgIds) {
    const id = String(rawId ?? "").trim();
    if (!id) continue;
    const esc = escapeRegExp(id);
    const withSnippetRe = new RegExp(
      `\\[(?:引用[^(\\]\\n]*?|回复[^(\\]\\n]*?)\\(msg_id=${esc}\\):\\s*"(?:(?!"\\]).)*"\\]`,
      "g",
    );
    const bareQuoteRe = new RegExp(
      `\\[(?:引用[^(\\]\\n]*?|回复[^(\\]\\n]*?)\\(msg_id=${esc}\\)\\]`,
      "g",
    );
    next = next.replace(withSnippetRe, "[引用消息已撤回]").replace(bareQuoteRe, "[引用消息已撤回]");
  }
  return { changed: next !== renderedText, text: next };
}

export interface ScopeSessionRow {
  scope_key: string;
  conversation_id: string;
  model_id: string;
  persona_hash: string;
  last_context_tokens: number;
  cumulative_input_tokens: number;
  last_active_ms: number;
  last_sleep_ms: number;
  last_seen_msg_id?: number;
}

export interface StickerRow {
  md5: string;
  sha256: string;
  file_path: string;
  emotion_tags: string;
  content_tags: string;
  is_nsfw: number;
  use_count: number;
  added_ms: number;
  source_scope?: string;
  source_msg_id?: string;
  is_favorite?: number;
  enabled?: number;
}

export interface MediaItemRow {
  media_id: string;
  scope_key: string;
  kind: "image" | "sticker" | "voice" | "video" | "file";
  md5: string;
  file_ref: string;
  file_name?: string;
  file_hash?: string;
  url: string;
  package_id: string;
  emoji_id: string;
  sub_type: number;
  size_bytes: number;
  duration_sec: number;
  local_path: string;
  source_msg_id?: string;
  source_forward_id?: string;
  created_ms: number;
}

export interface AlarmRow {
  alarm_id: string;
  scope_key: string;
  fire_at_ms: number;
  scheduled_at_ms?: number;
  claimed_at_ms?: number;
  note: string;
  task_prompt?: string;
  source_msg_id?: string;
  status: "pending" | "firing" | "fired" | "failed" | "cancelled";
  retry_count?: number;
  creator_id?: string;
  repeat_rule?: string;
  created_ms: number;
}

export interface GeneratedImageRow {
  gen_id: string;
  scope_key: string;
  sender_id: string;
  provider: string;
  prompt: string;
  file_path: string;
  created_ms: number;
}

export interface SocialRequestRow {
  req_id: string;
  kind: "friend" | "group_invite";
  sub_type: string;
  flag: string;
  user_id: string;
  group_id: string;
  comment: string;
  status: "pending" | "approved" | "rejected";
  notified?: number;
  created_ms: number;
  handled_ms: number;
}

export interface GroupDigestScopeStat {
  group_id: string;
  scope_key: string;
  total_msgs: number;
  human_msgs: number;
  bot_msgs: number;
  self_msgs: number;
  unique_human_speakers: number;
  window_first_ts: number;
  window_last_ts: number;
  all_time_last_ts: number;
}

export interface GroupTopSpeakerStat {
  sender_id: string;
  sender_name: string;
  msg_count: number;
}

export type HeavyTaskLedgerStatus =
  | "queued"
  | "running"
  | "delivering"
  | "completed"
  | "failed"
  | "timed_out"
  | "cancelled"
  | "interrupted";

export interface HeavyTaskLedgerRow {
  task_id: string;
  scope_key: string;
  sender_id: string;
  trigger_msg_id: string;
  task_brief: string;
  media_json: string;
  status: HeavyTaskLedgerStatus;
  tool_steps: number;
  last_tool: string;
  error_note: string;
  sealed_report?: string;
  created_ms: number;
  updated_ms: number;
}

export class RuntimeDB {
  readonly db: DatabaseSync;
  readonly reviews: TurnReviewStore;
  private readonly sessionTable: "scope_sessions" | "codex_scope_sessions";
  private nextMessageRetentionPruneMs = 0;

  constructor(dbPath: string, backend: "agy" | "codex" = "agy") {
    this.sessionTable = backend === "codex" ? "codex_scope_sessions" : "scope_sessions";
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        scope_key TEXT NOT NULL,
        platform_msg_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        is_bot INTEGER NOT NULL DEFAULT 0,
        is_self INTEGER NOT NULL DEFAULT 0,
        raw_text TEXT NOT NULL DEFAULT '',
        rendered_text TEXT NOT NULL DEFAULT '',
        reply_to_msg_id TEXT NOT NULL DEFAULT '',
        media_json TEXT NOT NULL DEFAULT '[]',
        is_recalled INTEGER NOT NULL DEFAULT 0,
        distilled INTEGER NOT NULL DEFAULT 0,
        ts_ms INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_scope_msgid ON messages(scope_key, platform_msg_id);
      CREATE INDEX IF NOT EXISTS idx_messages_scope_ts ON messages(scope_key, ts_ms);

      CREATE TABLE IF NOT EXISTS ${this.sessionTable} (
        scope_key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        persona_hash TEXT NOT NULL,
        last_context_tokens INTEGER NOT NULL DEFAULT 0,
        cumulative_input_tokens INTEGER NOT NULL DEFAULT 0,
        last_active_ms INTEGER NOT NULL,
        last_sleep_ms INTEGER NOT NULL DEFAULT 0,
        last_seen_msg_id INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS turn_sent_log (
        turn_id TEXT NOT NULL,
        segment_idx INTEGER NOT NULL,
        scope_key TEXT NOT NULL,
        status TEXT NOT NULL,
        platform_msg_id TEXT NOT NULL DEFAULT '',
        content_preview TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        PRIMARY KEY (turn_id, segment_idx)
      );

      CREATE TABLE IF NOT EXISTS alarms (
        alarm_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        fire_at_ms INTEGER NOT NULL,
        note TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_alarms_pending ON alarms(status, fire_at_ms);

      CREATE TABLE IF NOT EXISTS recall_tombstones (
        scope_key TEXT NOT NULL,
        platform_msg_id TEXT NOT NULL,
        recalled_ms INTEGER NOT NULL,
        PRIMARY KEY (scope_key, platform_msg_id)
      );
      CREATE INDEX IF NOT EXISTS idx_recall_tombstones_ts ON recall_tombstones(recalled_ms);

      CREATE TABLE IF NOT EXISTS stickers (
        md5 TEXT PRIMARY KEY,
        sha256 TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        emotion_tags TEXT NOT NULL DEFAULT '',
        content_tags TEXT NOT NULL DEFAULT '',
        is_nsfw INTEGER NOT NULL DEFAULT 0,
        use_count INTEGER NOT NULL DEFAULT 0,
        added_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS media_items (
        media_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        md5 TEXT NOT NULL DEFAULT '',
        file_ref TEXT NOT NULL DEFAULT '',
        file_name TEXT NOT NULL DEFAULT '',
        file_hash TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        package_id TEXT NOT NULL DEFAULT '',
        emoji_id TEXT NOT NULL DEFAULT '',
        sub_type INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        duration_sec INTEGER NOT NULL DEFAULT 0,
        local_path TEXT NOT NULL DEFAULT '',
        source_msg_id TEXT NOT NULL DEFAULT '',
        source_forward_id TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        PRIMARY KEY (scope_key, media_id)
      );
      CREATE INDEX IF NOT EXISTS idx_media_scope ON media_items(scope_key, created_ms);

      CREATE TABLE IF NOT EXISTS generated_images (
        gen_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT '',
        provider TEXT NOT NULL,
        prompt TEXT NOT NULL DEFAULT '',
        file_path TEXT NOT NULL,
        created_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_gen_images_created ON generated_images(created_ms DESC);

      CREATE TABLE IF NOT EXISTS social_requests (
        req_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        sub_type TEXT NOT NULL DEFAULT '',
        flag TEXT NOT NULL,
        user_id TEXT NOT NULL,
        group_id TEXT NOT NULL DEFAULT '',
        comment TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        created_ms INTEGER NOT NULL,
        handled_ms INTEGER NOT NULL DEFAULT 0,
        UNIQUE(kind, flag)
      );
      CREATE INDEX IF NOT EXISTS idx_social_requests_status ON social_requests(status, created_ms DESC);

      CREATE TABLE IF NOT EXISTS heavy_task_ledger (
        task_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        sender_id TEXT NOT NULL DEFAULT '',
        trigger_msg_id TEXT NOT NULL DEFAULT '',
        task_brief TEXT NOT NULL DEFAULT '',
        media_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL,
        tool_steps INTEGER NOT NULL DEFAULT 0,
        last_tool TEXT NOT NULL DEFAULT '',
        error_note TEXT NOT NULL DEFAULT '',
        sealed_report TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_heavy_task_ledger_scope ON heavy_task_ledger(scope_key, updated_ms DESC);
    `);
    const ledgerCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(heavy_task_ledger)`).all() as Array<{ name?: string }>
      ).map((c) => String(c.name ?? "")),
    );
    if (!ledgerCols.has("sealed_report")) {
      this.db.exec(
        `ALTER TABLE heavy_task_ledger ADD COLUMN sealed_report TEXT NOT NULL DEFAULT ''`,
      );
    }
    const mediaInfo = this.db.prepare(`PRAGMA table_info(media_items)`).all() as Array<{
      name?: string;
      pk?: number;
    }>;
    const mediaCols = new Set(mediaInfo.map((c) => String(c.name ?? "")));
    if (!mediaCols.has("file_name")) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN file_name TEXT NOT NULL DEFAULT ''`);
    }
    if (!mediaCols.has("file_hash")) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN file_hash TEXT NOT NULL DEFAULT ''`);
    }
    if (!mediaCols.has("source_msg_id")) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN source_msg_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!mediaCols.has("source_forward_id")) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN source_forward_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!mediaCols.has("is_recalled")) {
      this.db.exec(`ALTER TABLE media_items ADD COLUMN is_recalled INTEGER NOT NULL DEFAULT 0`);
    }
    // R10-G: 旧库 media_items 单列主键平滑迁移为 (scope_key, media_id) 联合主键，避免同一用户头像跨群互相覆盖缓存索引
    const mediaPkCount = mediaInfo.filter((c) => Number(c.pk ?? 0) > 0).length;
    if (mediaPkCount === 1) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE media_items_v2 (
          media_id TEXT NOT NULL,
          scope_key TEXT NOT NULL,
          kind TEXT NOT NULL,
          md5 TEXT NOT NULL DEFAULT '',
          file_ref TEXT NOT NULL DEFAULT '',
          file_name TEXT NOT NULL DEFAULT '',
          file_hash TEXT NOT NULL DEFAULT '',
          url TEXT NOT NULL DEFAULT '',
          package_id TEXT NOT NULL DEFAULT '',
          emoji_id TEXT NOT NULL DEFAULT '',
          sub_type INTEGER NOT NULL DEFAULT 0,
          size_bytes INTEGER NOT NULL DEFAULT 0,
          duration_sec INTEGER NOT NULL DEFAULT 0,
          local_path TEXT NOT NULL DEFAULT '',
          source_msg_id TEXT NOT NULL DEFAULT '',
          source_forward_id TEXT NOT NULL DEFAULT '',
          is_recalled INTEGER NOT NULL DEFAULT 0,
          created_ms INTEGER NOT NULL,
          PRIMARY KEY (scope_key, media_id)
        );
        INSERT OR IGNORE INTO media_items_v2
          (media_id, scope_key, kind, md5, file_ref, file_name, file_hash, url, package_id, emoji_id, sub_type, size_bytes, duration_sec, local_path, source_msg_id, source_forward_id, is_recalled, created_ms)
        SELECT
          media_id, scope_key, kind, md5, file_ref, file_name, file_hash, url, package_id, emoji_id, sub_type, size_bytes, duration_sec, local_path, source_msg_id, source_forward_id, is_recalled, created_ms
        FROM media_items;
        DROP TABLE media_items;
        ALTER TABLE media_items_v2 RENAME TO media_items;
        CREATE INDEX IF NOT EXISTS idx_media_scope ON media_items(scope_key, created_ms);
        COMMIT;
      `);
    }

    const alarmCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(alarms)`).all() as Array<{ name?: string }>
      ).map((c) => String(c.name ?? "")),
    );
    if (!alarmCols.has("retry_count")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0`);
    }
    if (!alarmCols.has("creator_id")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN creator_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!alarmCols.has("repeat_rule")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN repeat_rule TEXT NOT NULL DEFAULT ''`);
    }
    if (!alarmCols.has("scheduled_at_ms")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN scheduled_at_ms INTEGER NOT NULL DEFAULT 0`);
      this.db.exec(`UPDATE alarms SET scheduled_at_ms = fire_at_ms WHERE scheduled_at_ms = 0`);
    }
    if (!alarmCols.has("claimed_at_ms")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN claimed_at_ms INTEGER NOT NULL DEFAULT 0`);
    }
    if (!alarmCols.has("task_prompt")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN task_prompt TEXT NOT NULL DEFAULT ''`);
    }
    if (!alarmCols.has("source_msg_id")) {
      this.db.exec(`ALTER TABLE alarms ADD COLUMN source_msg_id TEXT NOT NULL DEFAULT ''`);
    }

    const sessCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(${this.sessionTable})`).all() as Array<{ name?: string }>
      ).map((c) => String(c.name ?? "")),
    );
    if (!sessCols.has("last_seen_msg_id")) {
      this.db.exec(
        `ALTER TABLE ${this.sessionTable} ADD COLUMN last_seen_msg_id INTEGER NOT NULL DEFAULT 0`,
      );
    }

    const stickerCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(stickers)`).all() as Array<{ name?: string }>
      ).map((c) => String(c.name ?? "")),
    );
    if (!stickerCols.has("source_scope")) {
      this.db.exec(`ALTER TABLE stickers ADD COLUMN source_scope TEXT NOT NULL DEFAULT 'global'`);
    }
    if (!stickerCols.has("source_msg_id")) {
      this.db.exec(`ALTER TABLE stickers ADD COLUMN source_msg_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!stickerCols.has("is_favorite")) {
      this.db.exec(`ALTER TABLE stickers ADD COLUMN is_favorite INTEGER NOT NULL DEFAULT 0`);
    }
    if (!stickerCols.has("enabled")) {
      this.db.exec(`ALTER TABLE stickers ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1`);
    }
    const socialCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(social_requests)`).all() as Array<{ name?: string }>
      ).map((c) => String(c.name ?? "")),
    );
    if (!socialCols.has("notified")) {
      this.db.exec(`ALTER TABLE social_requests ADD COLUMN notified INTEGER NOT NULL DEFAULT 0`);
    }
    const msgCols = new Set(
      (
        this.db.prepare(`PRAGMA table_info(messages)`).all() as Array<{ name?: string }>
      ).map((c) => String(c.name ?? "")),
    );
    if (!msgCols.has("reply_to_msg_id")) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN reply_to_msg_id TEXT NOT NULL DEFAULT ''`);
    }
    if (!msgCols.has("webui_rendered_text")) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN webui_rendered_text TEXT NOT NULL DEFAULT ''`);
    }
    if (!msgCols.has("webui_media_json")) {
      this.db.exec(`ALTER TABLE messages ADD COLUMN webui_media_json TEXT NOT NULL DEFAULT ''`);
    }
    this.db.exec(
      `CREATE INDEX IF NOT EXISTS idx_messages_scope_reply ON messages(scope_key, reply_to_msg_id)`,
    );
    this.reviews = new TurnReviewStore(this.db);
  }

  private hasRecallTombstone(scopeKey: string, platformMsgId: string): boolean {
    if (!scopeKey || !platformMsgId) return false;
    const hit = this.db
      .prepare(
        `SELECT 1 AS hit FROM recall_tombstones WHERE scope_key = ? AND platform_msg_id = ? LIMIT 1`,
      )
      .get(scopeKey, platformMsgId) as { hit?: number } | undefined;
    return Boolean(hit?.hit);
  }

  insertMessage(msg: Omit<StoredMessage, "id" | "is_recalled" | "distilled">): boolean {
    const preRecalled = this.hasRecallTombstone(msg.scope_key, msg.platform_msg_id) ? 1 : 0;
    const replyToMsgId = preRecalled ? "" : String(msg.reply_to_msg_id ?? "").trim();
    const rendered =
      !preRecalled && replyToMsgId && this.isMessageRecalled(msg.scope_key, replyToMsgId)
        ? scrubRecalledQuoteSnippets(msg.rendered_text, new Set([replyToMsgId])).text
        : msg.rendered_text;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO messages
      (scope_key, platform_msg_id, sender_id, sender_name, is_bot, is_self, raw_text, rendered_text, reply_to_msg_id, media_json, is_recalled, distilled, ts_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const res = stmt.run(
      msg.scope_key,
      msg.platform_msg_id,
      msg.sender_id,
      msg.sender_name,
      msg.is_bot,
      msg.is_self,
      preRecalled ? "" : msg.raw_text,
      preRecalled ? "[消息已撤回]" : rendered,
      replyToMsgId,
      preRecalled ? "[]" : msg.media_json,
      preRecalled,
      preRecalled,
      msg.ts_ms,
    );
    if (preRecalled) return false;
    return Number(res.changes) > 0;
  }

  /**
   * 回填通过 SnowLuma API 补拉的历史漫游消息：
   * - 使用 INSERT OR IGNORE 保留本地已存在的撤回标记 (is_recalled=1) 与原记录；
   * - 默认标记 distilled=1，避免补拉几周前的陈旧漫游记录时污染今晚增量睡眠记忆蒸馏。
   */
  insertBackfilledMessage(msg: Omit<StoredMessage, "id" | "is_recalled" | "distilled">): boolean {
    const preRecalled = this.hasRecallTombstone(msg.scope_key, msg.platform_msg_id) ? 1 : 0;
    const replyToMsgId = preRecalled ? "" : String(msg.reply_to_msg_id ?? "").trim();
    const rendered =
      !preRecalled && replyToMsgId && this.isMessageRecalled(msg.scope_key, replyToMsgId)
        ? scrubRecalledQuoteSnippets(msg.rendered_text, new Set([replyToMsgId])).text
        : msg.rendered_text;
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO messages
      (scope_key, platform_msg_id, sender_id, sender_name, is_bot, is_self, raw_text, rendered_text, reply_to_msg_id, media_json, is_recalled, distilled, ts_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
    `);
    const res = stmt.run(
      msg.scope_key,
      msg.platform_msg_id,
      msg.sender_id,
      msg.sender_name,
      msg.is_bot,
      msg.is_self,
      preRecalled ? "" : msg.raw_text,
      preRecalled ? "[消息已撤回]" : rendered,
      replyToMsgId,
      preRecalled ? "[]" : msg.media_json,
      preRecalled,
      msg.ts_ms,
    );
    if (preRecalled) return false;
    return Number(res.changes) > 0;
  }

  isMessageRecalled(scopeKey: string, platformMsgId: string): boolean {
    if (!platformMsgId) return false;
    if (this.hasRecallTombstone(scopeKey, platformMsgId)) return true;
    const row = this.db
      .prepare(`SELECT is_recalled FROM messages WHERE scope_key = ? AND platform_msg_id = ? LIMIT 1`)
      .get(scopeKey, platformMsgId) as { is_recalled: number } | undefined;
    return Number(row?.is_recalled ?? 0) === 1;
  }

  isMessageIdInAnotherScope(scopeKey: string, platformMsgId: string): boolean {
    if (!platformMsgId) return false;
    const row = this.db
      .prepare(`SELECT 1 AS hit FROM messages WHERE platform_msg_id = ? AND scope_key != ? LIMIT 1`)
      .get(platformMsgId, scopeKey) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  queryScopedMessages(opts: {
    scopeKey: string;
    limit: number;
    beforeTsMs?: number;
    beforePlatformMsgId?: string;
    sinceTsMs?: number;
    senderQq?: string;
    keywordTerms?: string[];
    excludeBots?: boolean;
  }): StoredMessage[] {
    const clauses: string[] = ["scope_key = ?", "is_recalled = 0"];
    const params: Array<string | number> = [opts.scopeKey];

    if (opts.beforePlatformMsgId) {
      const anchor = this.db
        .prepare(`SELECT ts_ms, id FROM messages WHERE scope_key = ? AND platform_msg_id = ? LIMIT 1`)
        .get(opts.scopeKey, opts.beforePlatformMsgId) as { ts_ms: number; id: number } | undefined;
      if (anchor) {
        clauses.push("(ts_ms < ? OR (ts_ms = ? AND id < ?))");
        params.push(anchor.ts_ms, anchor.ts_ms, anchor.id);
      } else if (typeof opts.beforeTsMs === "number" && opts.beforeTsMs > 0) {
        clauses.push("ts_ms < ?");
        params.push(opts.beforeTsMs);
      }
    } else if (typeof opts.beforeTsMs === "number" && opts.beforeTsMs > 0) {
      clauses.push("ts_ms < ?");
      params.push(opts.beforeTsMs);
    }

    if (typeof opts.sinceTsMs === "number" && opts.sinceTsMs > 0) {
      clauses.push("ts_ms >= ?");
      params.push(opts.sinceTsMs);
    }
    if (opts.senderQq) {
      clauses.push("sender_id = ?");
      params.push(opts.senderQq);
    }
    if (opts.excludeBots) {
      clauses.push("is_bot = 0 AND is_self = 0");
    }
    if (opts.keywordTerms && opts.keywordTerms.length > 0) {
      for (const term of opts.keywordTerms) {
        if (!term) continue;
        clauses.push("(rendered_text LIKE ? OR sender_name LIKE ?)");
        const pat = `%${term}%`;
        params.push(pat, pat);
      }
    }

    const lim = Math.min(500, Math.max(1, Math.floor(opts.limit)));
    params.push(lim);

    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY ts_ms DESC, id DESC LIMIT ?`,
      )
      .all(...params) as unknown as StoredMessage[];
    return rows.reverse();
  }

  markMessageRecalled(
    scopeKey: string,
    platformMsgId: string,
    nowMs = Date.now(),
    opts?: { preserveForWebUi?: boolean },
  ): boolean {
    return this.markMessageRecalledWithCascade(scopeKey, platformMsgId, nowMs, opts).recalled;
  }

  /**
   * 标记单条消息撤回并沿同会话引用链（`reply_to_msg_id` + 内联 `(msg_id=...)`）执行级联追踪：
   * 1. 对 AI 可见列（`raw_text` / `rendered_text` / `media_json`）始终清零覆写为 `[消息已撤回]`，自动销单未触发闹钟与自动收集的群表情包；
   *    当 `opts.preserveForWebUi === true` 时，将撤回前的渲染文本与媒体列表单独冻结至仅本机 WebUI 可读的 `webui_rendered_text` / `webui_media_json` 并将 `media_items.is_recalled` 置 `1`（对所有 AI 工具隐藏）；否则物理彻底删除；
   * 2. 顺着引用关系递归定位所有引用了该撤回消息的子孙消息（`cascadeDependentIds`），
   *    原地覆写擦除子孙消息 AI 可见 `rendered_text` 中内联缓存的被撤回引用摘要（替换为 `[引用消息已撤回]`），
   *    并返回受级联影响的子孙消息 ID 供调度器联动中止在途/排队回复与后台任务。
   */
  markMessageRecalledWithCascade(
    scopeKey: string,
    platformMsgId: string,
    nowMs = Date.now(),
    opts?: { preserveForWebUi?: boolean },
  ): { recalled: boolean; cascadeDependentIds: string[]; scrubbedCount: number } {
    const cleanScope = String(scopeKey ?? "").trim();
    const cleanId = String(platformMsgId ?? "").trim();
    const preserveForWebUi = Boolean(opts?.preserveForWebUi);
    const cascadeDependentIds: string[] = [];
    let scrubbedCount = 0;

    if (cleanScope && cleanId) {
      this.db
        .prepare(
          `INSERT OR IGNORE INTO recall_tombstones (scope_key, platform_msg_id, recalled_ms) VALUES (?, ?, ?)`,
        )
        .run(cleanScope, cleanId, nowMs);
      if (preserveForWebUi) {
        this.db
          .prepare(`UPDATE media_items SET is_recalled = 1 WHERE scope_key = ? AND source_msg_id = ?`)
          .run(cleanScope, cleanId);
      } else {
        this.db
          .prepare(`DELETE FROM media_items WHERE scope_key = ? AND source_msg_id = ?`)
          .run(cleanScope, cleanId);
      }

      // 撤回联动 1：自动取消由该已撤回消息创建且尚未触发的定时闹钟，并物理擦除提醒正文与冻结提示词
      this.db
        .prepare(
          `UPDATE alarms
           SET status = 'cancelled', note = '[原消息已撤回]', task_prompt = ''
           WHERE scope_key = ? AND source_msg_id = ? AND status = 'pending'`,
        )
        .run(cleanScope, cleanId);

      // 撤回联动 2：自动从表情包库撤下由该已撤回消息自动收集的群专属表情包并清理磁盘孤儿原图（保护手动全局/收藏素材）
      const recalledStickers = this.db
        .prepare(
          `SELECT md5, file_path FROM stickers
           WHERE source_scope = ? AND source_msg_id = ? AND source_scope != 'global'`,
        )
        .all(cleanScope, cleanId) as Array<{ md5: string; file_path: string }>;
      if (recalledStickers.length > 0) {
        this.invalidateStickerMoodCache();
      }
      for (const st of recalledStickers) {
        this.db.prepare(`DELETE FROM stickers WHERE md5 = ?`).run(st.md5);
        if (st.file_path) {
          const stillReferenced = this.db
            .prepare(`SELECT 1 AS hit FROM stickers WHERE file_path = ? LIMIT 1`)
            .get(st.file_path) as { hit?: number } | undefined;
          if (!stillReferenced?.hit && fs.existsSync(st.file_path)) {
            try {
              fs.rmSync(st.file_path, { force: true });
            } catch {
              /* ignore unlink error */
            }
          }
        }
      }
    }

    const res = preserveForWebUi
      ? this.db
          .prepare(
            `UPDATE messages
             SET webui_rendered_text = CASE
                   WHEN webui_rendered_text != '' THEN webui_rendered_text
                   WHEN is_recalled = 0 AND rendered_text != '[消息已撤回]' THEN rendered_text
                   ELSE webui_rendered_text
                 END,
                 webui_media_json = CASE
                   WHEN webui_media_json != '' THEN webui_media_json
                   WHEN is_recalled = 0 THEN media_json
                   ELSE webui_media_json
                 END,
                 is_recalled = 1,
                 raw_text = '',
                 rendered_text = '[消息已撤回]',
                 media_json = '[]'
             WHERE scope_key = ? AND platform_msg_id = ?`,
          )
          .run(cleanScope, cleanId)
      : this.db
          .prepare(
            `UPDATE messages
             SET is_recalled = 1,
                 raw_text = '',
                 rendered_text = '[消息已撤回]',
                 media_json = '[]',
                 webui_rendered_text = '',
                 webui_media_json = ''
             WHERE scope_key = ? AND platform_msg_id = ?`,
          )
          .run(cleanScope, cleanId);

    if (cleanScope && cleanId) {
      // 撤回联动 3：级联引用依赖图遍历 + 子孙消息内联引用原文快照物理覆写擦除
      const candidates = this.db
        .prepare(
          `SELECT id, platform_msg_id, reply_to_msg_id, rendered_text, webui_rendered_text
           FROM messages
           WHERE scope_key = ? AND is_recalled = 0 AND (reply_to_msg_id != '' OR rendered_text LIKE '%msg_id=%')
           ORDER BY id DESC
           LIMIT 500`,
        )
        .all(cleanScope) as Array<{
        id: number;
        platform_msg_id: string;
        reply_to_msg_id: string;
        rendered_text: string;
        webui_rendered_text?: string;
      }>;

      if (candidates.length > 0) {
        const childrenByParent = new Map<string, Set<string>>();
        for (const row of candidates) {
          const parents = new Set<string>();
          if (row.reply_to_msg_id) parents.add(row.reply_to_msg_id);
          for (const qid of extractInlineQuotedMsgIds(row.rendered_text)) {
            parents.add(qid);
          }
          for (const pid of parents) {
            if (!pid || pid === row.platform_msg_id) continue;
            let set = childrenByParent.get(pid);
            if (!set) {
              set = new Set<string>();
              childrenByParent.set(pid, set);
            }
            set.add(row.platform_msg_id);
          }
        }

        const visited = new Set<string>([cleanId]);
        for (const parent of visited) {
          for (const child of childrenByParent.get(parent) ?? []) {
            if (!visited.has(child)) {
              visited.add(child);
              cascadeDependentIds.push(child);
            }
          }
          if (visited.size >= 128) break;
        }

        const exactRecalledSet = new Set<string>([cleanId]);
        const updateRenderedStmt = preserveForWebUi
          ? this.db.prepare(
              `UPDATE messages
               SET webui_rendered_text = CASE
                     WHEN webui_rendered_text != '' THEN webui_rendered_text
                     ELSE rendered_text
                   END,
                   rendered_text = ?
               WHERE id = ?`,
            )
          : this.db.prepare(
              `UPDATE messages SET rendered_text = ?, webui_rendered_text = '' WHERE id = ?`,
            );
        for (const row of candidates) {
          const scrubbed = scrubRecalledQuoteSnippets(row.rendered_text, exactRecalledSet);
          if (scrubbed.changed) {
            updateRenderedStmt.run(scrubbed.text, row.id);
            scrubbedCount += 1;
          }
        }
      }

      // 撤回联动 4：立即销毁与该撤回消息及其全部级联引用子孙关联的重活分身账本与加密暂存成果
      const affectedIds = [cleanId, ...cascadeDependentIds];
      const delLedgerStmt = this.db.prepare(
        `DELETE FROM heavy_task_ledger WHERE scope_key = ? AND trigger_msg_id = ?`,
      );
      for (const mid of affectedIds) {
        delLedgerStmt.run(cleanScope, mid);
      }
    }

    return {
      recalled: Number(res.changes) > 0,
      cascadeDependentIds,
      scrubbedCount,
    };
  }

  getRecentMessages(scopeKey: string, limit = 20): StoredMessage[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages WHERE scope_key = ? AND is_recalled = 0 ORDER BY ts_ms DESC, id DESC LIMIT ?`,
      )
      .all(scopeKey, limit) as unknown as StoredMessage[];
    return rows.reverse();
  }

  getMessageByPlatformId(
    scopeKey: string,
    platformMsgId: string,
    opts?: { includeRecalledForWebUi?: boolean },
  ): StoredMessage | undefined {
    if (!platformMsgId) return undefined;
    if (opts?.includeRecalledForWebUi) {
      return this.db
        .prepare(
          `SELECT * FROM messages WHERE scope_key = ? AND platform_msg_id = ? LIMIT 1`,
        )
        .get(scopeKey, platformMsgId) as unknown as StoredMessage | undefined;
    }
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE scope_key = ? AND platform_msg_id = ? AND is_recalled = 0 LIMIT 1`,
      )
      .get(scopeKey, platformMsgId) as unknown as StoredMessage | undefined;
  }

  updateMessageRenderedText(scopeKey: string, platformMsgId: string, renderedText: string, mediaJson?: string): void {
    if (mediaJson !== undefined) {
      this.db
        .prepare(`UPDATE messages SET rendered_text = ?, media_json = ? WHERE scope_key = ? AND platform_msg_id = ?`)
        .run(renderedText, mediaJson, scopeKey, platformMsgId);
    } else {
      this.db
        .prepare(`UPDATE messages SET rendered_text = ? WHERE scope_key = ? AND platform_msg_id = ?`)
        .run(renderedText, scopeKey, platformMsgId);
    }
  }

  /**
   * 主人私聊临时传入远程 MCP Bearer Token / Header 联调后，立即将当前会话近期消息落库文本中的明文密钥原地掩码为 [REDACTED_MCP_TOKEN]，
   * 避免临时测试令牌长期滞留在本地 SQLite、WebUI 历史回显或后续睡眠蒸馏输入中。
   */
  redactSecretsInRecentScopeMessages(
    scopeKey: string,
    secrets: readonly string[],
    lookback = 25,
  ): number {
    const cleanSecrets = [
      ...new Set(secrets.map((s) => String(s ?? "").trim()).filter((s) => s.length >= 8)),
    ].sort((a, b) => b.length - a.length);
    if (!scopeKey || cleanSecrets.length === 0) return 0;

    const rows = this.db
      .prepare(
        `SELECT id, raw_text, rendered_text, webui_rendered_text FROM messages WHERE scope_key = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(scopeKey, Math.max(1, Math.min(100, Math.floor(lookback)))) as Array<{
      id: number;
      raw_text: string;
      rendered_text: string;
      webui_rendered_text?: string;
    }>;

    let updated = 0;
    const upd = this.db.prepare(
      `UPDATE messages SET raw_text = ?, rendered_text = ?, webui_rendered_text = ? WHERE id = ?`,
    );
    for (const row of rows) {
      let nextRaw = String(row.raw_text ?? "");
      let nextRendered = String(row.rendered_text ?? "");
      let nextWebuiRendered = String(row.webui_rendered_text ?? "");
      let changed = false;
      for (const sec of cleanSecrets) {
        if (nextRaw.includes(sec)) {
          nextRaw = nextRaw.split(sec).join("[REDACTED_MCP_TOKEN]");
          changed = true;
        }
        if (nextRendered.includes(sec)) {
          nextRendered = nextRendered.split(sec).join("[REDACTED_MCP_TOKEN]");
          changed = true;
        }
        if (nextWebuiRendered.includes(sec)) {
          nextWebuiRendered = nextWebuiRendered.split(sec).join("[REDACTED_MCP_TOKEN]");
          changed = true;
        }
      }
      if (changed) {
        upd.run(nextRaw, nextRendered, nextWebuiRendered, row.id);
        updated += 1;
      }
    }
    return updated;
  }

  countMessagesSince(scopeKey: string, sinceMs: number): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE scope_key = ? AND is_recalled = 0 AND ts_ms >= ?`)
      .get(scopeKey, sinceMs) as { cnt: number };
    return Number(row?.cnt ?? 0);
  }

  getLastSelfMessageTs(scopeKey: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(ts_ms) AS last_ts FROM messages WHERE scope_key = ? AND is_self = 1 AND is_recalled = 0`,
      )
      .get(scopeKey) as { last_ts: number | null } | undefined;
    return Number(row?.last_ts ?? 0);
  }

  getUndistilledMessages(scopeKey: string, limit = 160): StoredMessage[] {
    return this.db
      .prepare(
        `SELECT * FROM messages WHERE scope_key = ? AND is_recalled = 0 AND distilled = 0 ORDER BY ts_ms ASC, id ASC LIMIT ?`,
      )
      .all(scopeKey, limit) as unknown as StoredMessage[];
  }

  countUndistilledMessages(scopeKey: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE scope_key = ? AND is_recalled = 0 AND distilled = 0`)
      .get(scopeKey) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  markMessagesDistilled(scopeKey: string, upToId: number): void {
    this.db
      .prepare(`UPDATE messages SET distilled = 1 WHERE scope_key = ? AND id <= ?`)
      .run(scopeKey, upToId);
  }

  markMessagesDistilledByIds(scopeKey: string, ids: number[]): void {
    const clean = [...new Set(ids.filter((n) => Number.isInteger(n) && n > 0))];
    if (clean.length === 0) return;
    const placeholders = clean.map(() => "?").join(",");
    this.db
      .prepare(`UPDATE messages SET distilled = 1 WHERE scope_key = ? AND id IN (${placeholders})`)
      .run(scopeKey, ...clean);
  }

  getScopeSession(scopeKey: string): ScopeSessionRow | undefined {
    return this.db
      .prepare(`SELECT * FROM ${this.sessionTable} WHERE scope_key = ?`)
      .get(scopeKey) as unknown as ScopeSessionRow | undefined;
  }

  upsertScopeSession(row: ScopeSessionRow): void {
    this.db
      .prepare(`
        INSERT INTO ${this.sessionTable}
        (scope_key, conversation_id, model_id, persona_hash, last_context_tokens, cumulative_input_tokens, last_active_ms, last_sleep_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(scope_key) DO UPDATE SET
          conversation_id = excluded.conversation_id,
          model_id = excluded.model_id,
          persona_hash = excluded.persona_hash,
          last_context_tokens = excluded.last_context_tokens,
          cumulative_input_tokens = excluded.cumulative_input_tokens,
          last_active_ms = excluded.last_active_ms,
          last_sleep_ms = excluded.last_sleep_ms
      `)
      .run(
        row.scope_key,
        row.conversation_id,
        row.model_id,
        row.persona_hash,
        row.last_context_tokens,
        row.cumulative_input_tokens,
        row.last_active_ms,
        row.last_sleep_ms,
      );
  }

  clearScopeConversation(scopeKey: string): void {
    this.db.prepare(`DELETE FROM ${this.sessionTable} WHERE scope_key = ?`).run(scopeKey);
  }

  /** A recalled message or explicit reset must also be forgotten on rollback. */
  clearInactiveConversation(scopeKey: string): void {
    const other = this.sessionTable === "scope_sessions" ? "codex_scope_sessions" : "scope_sessions";
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(other)) {
      this.db.prepare(`DELETE FROM ${other} WHERE scope_key = ?`).run(scopeKey);
    }
  }

  listAllScopeSessions(): ScopeSessionRow[] {
    return this.db.prepare(`SELECT * FROM ${this.sessionTable}`).all() as unknown as ScopeSessionRow[];
  }

  /** 读取主会话上次已实际送入主脑阅读的最大消息行号 `messages.id`（0 表示尚未建立游标） */
  getScopeLastSeenMsgRowId(scopeKey: string): number {
    const row = this.db
      .prepare(`SELECT last_seen_msg_id FROM ${this.sessionTable} WHERE scope_key = ?`)
      .get(scopeKey) as { last_seen_msg_id?: number } | undefined;
    return Number(row?.last_seen_msg_id ?? 0);
  }

  /** 单调推进主会话已送达主脑的最大消息行号 `messages.id`（小睡轮转与常规更新不会回退该游标） */
  advanceScopeLastSeenMsgRowId(scopeKey: string, maxRowId: number): void {
    const safeId = Math.max(0, Math.trunc(maxRowId));
    if (safeId <= 0) return;
    this.db
      .prepare(`
        INSERT INTO ${this.sessionTable}
          (scope_key, conversation_id, model_id, persona_hash, last_context_tokens, cumulative_input_tokens, last_active_ms, last_sleep_ms, last_seen_msg_id)
        VALUES (?, '', '', '', 0, 0, ?, 0, ?)
        ON CONFLICT(scope_key) DO UPDATE SET
          last_seen_msg_id = CASE
            WHEN excluded.last_seen_msg_id > ${this.sessionTable}.last_seen_msg_id
            THEN excluded.last_seen_msg_id
            ELSE ${this.sessionTable}.last_seen_msg_id
          END
      `)
      .run(scopeKey, Date.now(), safeId);
  }

  /** 查询蓄水池中超出主对话即时滑窗的更早未读群消息（`afterRowId < id < beforeRowId`，排除撤回、机器人自身与漫游回填旧历史） */
  getUnreadReservoirOverflow(
    scopeKey: string,
    afterRowId: number,
    beforeRowId: number,
    limit = 32,
  ): StoredMessage[] {
    if (afterRowId <= 0 || beforeRowId <= afterRowId + 1) return [];
    const safeLimit = Math.min(80, Math.max(1, Math.trunc(limit)));
    const rows = this.db
      .prepare(`
        SELECT * FROM messages
        WHERE scope_key = ?
          AND id > ?
          AND id < ?
          AND is_recalled = 0
          AND is_self = 0
          AND distilled = 0
        ORDER BY id DESC
        LIMIT ?
      `)
      .all(scopeKey, afterRowId, beforeRowId, safeLimit) as unknown as StoredMessage[];
    return rows.reverse();
  }

  /** 宁漏勿重：发送前先登记 in_flight，同一 (turn_id, segment_idx) 若已存在则拒绝重复发送 */
  registerOutboundAttempt(turnId: string, segmentIdx: number, scopeKey: string, preview: string): boolean {
    const res = this.db
      .prepare(`
        INSERT OR IGNORE INTO turn_sent_log
        (turn_id, segment_idx, scope_key, status, platform_msg_id, content_preview, created_ms)
        VALUES (?, ?, ?, 'in_flight', '', ?, ?)
      `)
      .run(turnId, segmentIdx, scopeKey, preview.slice(0, 120), Date.now());
    return Number(res.changes) > 0;
  }

  finalizeOutboundAttempt(
    turnId: string,
    segmentIdx: number,
    status: "confirmed" | "failed" | "unknown",
    platformMsgId = "",
  ): void {
    this.db
      .prepare(`UPDATE turn_sent_log SET status = ?, platform_msg_id = ? WHERE turn_id = ? AND segment_idx = ?`)
      .run(status, platformMsgId, turnId, segmentIdx);
  }

  getOutboundCounts(turnId: string): {
    confirmed: number;
    unknown: number;
    failed: number;
    inFlight: number;
  } {
    const row = this.db.prepare(`
      SELECT COUNT(*) FILTER (WHERE status='confirmed') AS confirmed,
             COUNT(*) FILTER (WHERE status='unknown') AS unknown,
             COUNT(*) FILTER (WHERE status='failed') AS failed,
             COUNT(*) FILTER (WHERE status='in_flight') AS inFlight
      FROM turn_sent_log WHERE turn_id=?
    `).get(turnId)!;
    return {
      confirmed: Number(row.confirmed), unknown: Number(row.unknown),
      failed: Number(row.failed), inFlight: Number(row.inFlight),
    };
  }

  getTurnDeliverySummary(turnId: string): {
    confirmed: number;
    unknown: number;
    failed: number;
    inFlight: number;
  } {
    return this.getOutboundCounts(turnId);
  }

  upsertMediaItem(item: MediaItemRow): void {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO media_items
        (media_id, scope_key, kind, md5, file_ref, file_name, file_hash, url, package_id, emoji_id, sub_type, size_bytes, duration_sec, local_path, source_msg_id, source_forward_id, created_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        item.media_id,
        item.scope_key,
        item.kind,
        item.md5,
        item.file_ref,
        item.file_name ?? "",
        item.file_hash ?? "",
        item.url,
        item.package_id,
        item.emoji_id,
        item.sub_type,
        item.size_bytes,
        item.duration_sec,
        item.local_path,
        item.source_msg_id ?? "",
        item.source_forward_id ?? "",
        item.created_ms,
      );
  }

  getMediaItem(
    mediaId: string,
    scopeKey: string,
    opts?: { includeRecalledForWebUi?: boolean },
  ): MediaItemRow | undefined {
    if (opts?.includeRecalledForWebUi) {
      return this.db
        .prepare(`SELECT * FROM media_items WHERE media_id = ? AND scope_key = ?`)
        .get(mediaId, scopeKey) as unknown as MediaItemRow | undefined;
    }
    return this.db
      .prepare(`SELECT * FROM media_items WHERE media_id = ? AND scope_key = ? AND is_recalled = 0`)
      .get(mediaId, scopeKey) as unknown as MediaItemRow | undefined;
  }

  /** 当主人在配置中关闭 `webui_preserve_recalled_messages` 时，立即物理擦除历史保留的全部 WebUI 撤回快照与媒体索引 */
  purgePreservedWebUiRecalledPayloads(): void {
    this.db.exec(`
      UPDATE messages
      SET webui_rendered_text = '', webui_media_json = ''
      WHERE webui_rendered_text != '' OR webui_media_json != '';
      DELETE FROM media_items WHERE is_recalled = 1;
    `);
  }

  /** 判断某 QQ 号是否在指定会话中有过发言记录 */
  hasSenderInScope(scopeKey: string, senderId: string): boolean {
    if (!scopeKey || !senderId) return false;
    const row = this.db
      .prepare(`SELECT 1 AS hit FROM messages WHERE scope_key = ? AND sender_id = ? LIMIT 1`)
      .get(scopeKey, senderId) as { hit?: number } | undefined;
    return Boolean(row?.hit);
  }

  /** 在当前会话近期发言人中按最新一条有效消息的群名片/昵称匹配 QQ 号（精确匹配优先，其次包含匹配） */
  findRecentSenderByNameInScope(
    scopeKey: string,
    nameQuery: string,
  ): { sender_id: string; sender_name: string } | undefined {
    const q = nameQuery.replace(/^@+/, "").trim().toLowerCase();
    if (!scopeKey || !q) return undefined;
    const rows = this.db
      .prepare(
        `
        SELECT sender_id, sender_name, ts_ms AS last_ts
        FROM (
          SELECT
            sender_id,
            sender_name,
            ts_ms,
            ROW_NUMBER() OVER (PARTITION BY sender_id ORDER BY ts_ms DESC, id DESC) AS rn
          FROM messages
          WHERE scope_key = ? AND is_recalled = 0 AND sender_name != ''
        )
        WHERE rn = 1
        ORDER BY last_ts DESC
        LIMIT 200
      `,
      )
      .all(scopeKey) as Array<{ sender_id: string; sender_name: string }>;

    const exact = rows.find((r) => String(r.sender_name ?? "").trim().toLowerCase() === q);
    if (exact) {
      return { sender_id: String(exact.sender_id), sender_name: String(exact.sender_name) };
    }
    const partial = rows.find((r) => String(r.sender_name ?? "").trim().toLowerCase().includes(q));
    if (partial) {
      return { sender_id: String(partial.sender_id), sender_name: String(partial.sender_name) };
    }
    return undefined;
  }

  updateMediaLocalPath(mediaId: string, scopeKey: string, localPath: string): void {
    this.db
      .prepare(`UPDATE media_items SET local_path = ? WHERE media_id = ? AND scope_key = ?`)
      .run(localPath, mediaId, scopeKey);
  }

  updateMediaUrl(mediaId: string, scopeKey: string, url: string): void {
    this.db
      .prepare(`UPDATE media_items SET url = ? WHERE media_id = ? AND scope_key = ?`)
      .run(url, mediaId, scopeKey);
  }

  /** 为升级前入库的历史媒体项反查当前会话下关联的父消息 msg_id */
  findParentMsgIdForMedia(scopeKey: string, mediaId: string): string {
    if (!scopeKey || !mediaId) return "";
    const pat = `%${mediaId}%`;
    const row = this.db
      .prepare(
        `SELECT platform_msg_id FROM messages
         WHERE scope_key = ? AND is_recalled = 0 AND (media_json LIKE ? OR rendered_text LIKE ?)
         ORDER BY id DESC LIMIT 1`,
      )
      .get(scopeKey, pat, pat) as { platform_msg_id?: string } | undefined;
    return String(row?.platform_msg_id ?? "").trim();
  }

  getStickerByMd5(md5: string): StickerRow | undefined {
    if (!md5) return undefined;
    return this.db
      .prepare(`SELECT * FROM stickers WHERE md5 = ?`)
      .get(md5.toLowerCase()) as unknown as StickerRow | undefined;
  }

  private readonly stickerMoodCache = new Map<string, string[]>();

  invalidateStickerMoodCache(): void {
    this.stickerMoodCache.clear();
  }

  deleteSticker(md5: string): boolean {
    if (!md5) return false;
    const res = this.db.prepare(`DELETE FROM stickers WHERE md5 = ?`).run(md5.toLowerCase());
    if (Number(res.changes) > 0) {
      this.invalidateStickerMoodCache();
      return true;
    }
    return false;
  }

  getAvailableStickerMoods(scopeKey: string, allowNsfw: boolean, limit = 12): string[] {
    const cacheKey = `${scopeKey}|${allowNsfw ? 1 : 0}|${limit}`;
    const cached = this.stickerMoodCache.get(cacheKey);
    if (cached) return [...cached];
    const nsfwClause = allowNsfw ? "" : "AND is_nsfw = 0";
    const all = this.db
      .prepare(`SELECT * FROM stickers WHERE enabled != 0 ${nsfwClause}`)
      .all() as unknown as StickerRow[];
    const moods = summarizeAvailableStickerMoods(all, { allowNsfw, scopeKey, limit });
    if (this.stickerMoodCache.size >= 128) {
      const oldest = this.stickerMoodCache.keys().next().value;
      if (oldest) this.stickerMoodCache.delete(oldest);
    }
    this.stickerMoodCache.set(cacheKey, moods);
    return [...moods];
  }

  upsertSticker(row: StickerRow): void {
    this.invalidateStickerMoodCache();
    const sourceScope = String(row.source_scope ?? "global").trim() || "global";
    const sourceMsgId = sourceScope === "global" ? "" : String(row.source_msg_id ?? "").trim();
    const isFav = row.is_favorite !== undefined ? (row.is_favorite ? 1 : 0) : 0;
    const enabled = row.enabled !== undefined ? (row.enabled ? 1 : 0) : 1;
    this.db
      .prepare(`
        INSERT INTO stickers
          (md5, sha256, file_path, emotion_tags, content_tags, is_nsfw, use_count, added_ms, source_scope, source_msg_id, is_favorite, enabled)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(md5) DO UPDATE SET
          file_path = excluded.file_path,
          emotion_tags = CASE WHEN excluded.emotion_tags != '' THEN excluded.emotion_tags ELSE stickers.emotion_tags END,
          content_tags = CASE WHEN excluded.content_tags != '' THEN excluded.content_tags ELSE stickers.content_tags END,
          is_nsfw = excluded.is_nsfw,
          source_scope = excluded.source_scope,
          source_msg_id = excluded.source_msg_id,
          is_favorite = excluded.is_favorite,
          enabled = excluded.enabled
      `)
      .run(
        row.md5.toLowerCase(),
        row.sha256.toLowerCase(),
        row.file_path,
        row.emotion_tags,
        row.content_tags,
        row.is_nsfw,
        row.use_count,
        row.added_ms,
        sourceScope,
        sourceMsgId,
        isFav,
        enabled,
      );
  }

  searchStickers(
    query: string,
    allowNsfw: boolean,
    limit = 8,
    opts?: { scopeKey?: string; includeAllScopes?: boolean; recentMd5s?: readonly string[] },
  ): StickerRow[] {
    const nsfwClause = allowNsfw ? "" : "AND is_nsfw = 0";
    const all = this.db
      .prepare(`SELECT * FROM stickers WHERE enabled != 0 ${nsfwClause}`)
      .all() as unknown as StickerRow[];
    return rankStickersForQuery(all, query, {
      allowNsfw,
      scopeKey: opts?.scopeKey,
      includeAllScopes: opts?.includeAllScopes,
      recentMd5s: opts?.recentMd5s,
      limit,
    }).map((c) => c.sticker);
  }

  incrementStickerUse(md5: string): void {
    this.db.prepare(`UPDATE stickers SET use_count = use_count + 1 WHERE md5 = ?`).run(md5.toLowerCase());
  }

  insertAlarm(alarm: AlarmRow): void {
    const scheduledMs = alarm.scheduled_at_ms && alarm.scheduled_at_ms > 0 ? alarm.scheduled_at_ms : alarm.fire_at_ms;
    this.db
      .prepare(
        `INSERT INTO alarms (alarm_id, scope_key, fire_at_ms, scheduled_at_ms, claimed_at_ms, note, task_prompt, source_msg_id, status, creator_id, repeat_rule, created_ms) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        alarm.alarm_id,
        alarm.scope_key,
        alarm.fire_at_ms,
        scheduledMs,
        alarm.note,
        alarm.task_prompt ?? "",
        alarm.source_msg_id ?? "",
        alarm.status,
        alarm.creator_id ?? "",
        alarm.repeat_rule ?? "",
        alarm.created_ms,
      );
  }

  getAlarmById(alarmId: string, scopeKey?: string): AlarmRow | undefined {
    if (scopeKey) {
      return this.db
        .prepare(`SELECT * FROM alarms WHERE alarm_id = ? AND scope_key = ? LIMIT 1`)
        .get(alarmId, scopeKey) as unknown as AlarmRow | undefined;
    }
    return this.db
      .prepare(`SELECT * FROM alarms WHERE alarm_id = ? LIMIT 1`)
      .get(alarmId) as unknown as AlarmRow | undefined;
  }

  updatePendingAlarm(
    alarmId: string,
    scopeKey: string,
    patch: { fire_at_ms?: number; note?: string; task_prompt?: string; repeat_rule?: string },
  ): boolean {
    const cur = this.getAlarmById(alarmId, scopeKey);
    if (!cur || cur.status !== "pending") return false;
    const nextFire = patch.fire_at_ms ?? cur.fire_at_ms;
    const nextScheduled =
      patch.fire_at_ms !== undefined
        ? patch.fire_at_ms
        : (cur.scheduled_at_ms && cur.scheduled_at_ms > 0 ? cur.scheduled_at_ms : cur.fire_at_ms);
    const nextNote = patch.note ?? cur.note;
    const nextTaskPrompt =
      patch.task_prompt !== undefined ? patch.task_prompt : (cur.task_prompt ?? "");
    const nextRule = patch.repeat_rule !== undefined ? patch.repeat_rule : (cur.repeat_rule ?? "");
    const res = this.db
      .prepare(
        `UPDATE alarms SET fire_at_ms = ?, scheduled_at_ms = ?, claimed_at_ms = 0, note = ?, task_prompt = ?, repeat_rule = ?, retry_count = 0 WHERE alarm_id = ? AND scope_key = ? AND status = 'pending'`,
      )
      .run(nextFire, nextScheduled, nextNote, nextTaskPrompt, nextRule, alarmId, scopeKey);
    return Number(res.changes ?? 0) > 0;
  }

  listPendingAlarms(scopeKey?: string): AlarmRow[] {
    if (scopeKey) {
      return this.db
        .prepare(`SELECT * FROM alarms WHERE status = 'pending' AND scope_key = ? ORDER BY fire_at_ms ASC`)
        .all(scopeKey) as unknown as AlarmRow[];
    }
    return this.db
      .prepare(`SELECT * FROM alarms WHERE status = 'pending' ORDER BY fire_at_ms ASC`)
      .all() as unknown as AlarmRow[];
  }

  popDueAlarms(nowMs: number): AlarmRow[] {
    const due = this.db
      .prepare(`SELECT * FROM alarms WHERE status = 'pending' AND fire_at_ms <= ? ORDER BY fire_at_ms ASC`)
      .all(nowMs) as unknown as AlarmRow[];
    for (const a of due) {
      this.db.prepare(`UPDATE alarms SET status = 'fired' WHERE alarm_id = ?`).run(a.alarm_id);
    }
    return due;
  }

  /**
   * 启动时恢复上次异常退出时卡在 'firing' 状态的提醒：
   * - 若该闹钟认领后已有已确认或未明出站记录（防止崩溃前已送达但尚未写回 alarms 终态导致跨重启重复响铃），直接结算本轮履约；
   * - 否则尚未执行任何出站动作，恢复为 'pending' 继续履约。
   */
  recoverInterruptedAlarms(nowMs = Date.now()): number {
    const firingRows = this.db
      .prepare(`SELECT * FROM alarms WHERE status = 'firing'`)
      .all() as unknown as AlarmRow[];
    let recovered = 0;
    for (const row of firingRows) {
      const claimFloor = row.claimed_at_ms && row.claimed_at_ms > 0 ? row.claimed_at_ms : row.fire_at_ms;
      const delivered = this.db
        .prepare(
          `SELECT 1 AS hit FROM turn_sent_log
           WHERE scope_key = ?
             AND status IN ('confirmed', 'unknown')
             AND (turn_id LIKE ? OR created_ms >= ?)
           LIMIT 1`,
        )
        .get(row.scope_key, `almturn_${row.alarm_id}_%`, claimFloor) as { hit?: number } | undefined;
      if (delivered?.hit) {
        this.completeAlarm(row.alarm_id, nowMs);
      } else {
        this.db
          .prepare(`UPDATE alarms SET status = 'pending', claimed_at_ms = 0 WHERE alarm_id = ? AND status = 'firing'`)
          .run(row.alarm_id);
        recovered += 1;
      }
    }
    return recovered;
  }

  /** 逐条原子认领到期闹钟（pending -> firing），避免批量预标 fired 后单条失败或重启丢失后续提醒 */
  claimNextDueAlarm(nowMs: number): AlarmRow | undefined {
    const candidate = this.db
      .prepare(`SELECT * FROM alarms WHERE status = 'pending' AND fire_at_ms <= ? ORDER BY fire_at_ms ASC LIMIT 1`)
      .get(nowMs) as unknown as AlarmRow | undefined;
    if (!candidate) return undefined;
    const claimTs = Math.min(nowMs, Date.now());
    const res = this.db
      .prepare(`UPDATE alarms SET status = 'firing', claimed_at_ms = ? WHERE alarm_id = ? AND status = 'pending'`)
      .run(claimTs, candidate.alarm_id);
    if (Number(res.changes ?? 0) === 0) return undefined;
    return { ...candidate, status: "firing", claimed_at_ms: claimTs };
  }

  deferBusyAlarm(alarmId: string, nextFireAtMs: number): void {
    this.db
      .prepare(`UPDATE alarms SET status = 'pending', claimed_at_ms = 0, fire_at_ms = ? WHERE alarm_id = ?`)
      .run(nextFireAtMs, alarmId);
  }

  completeAlarm(alarmId: string, nowMs = Date.now()): void {
    const row = this.db
      .prepare(`SELECT fire_at_ms, scheduled_at_ms, repeat_rule FROM alarms WHERE alarm_id = ? LIMIT 1`)
      .get(alarmId) as { fire_at_ms?: number; scheduled_at_ms?: number; repeat_rule?: string } | undefined;
    const rule = parseAlarmRepeatRule(row?.repeat_rule);
    if (rule) {
      const anchorMs =
        row?.scheduled_at_ms && row.scheduled_at_ms > 0 ? row.scheduled_at_ms : row?.fire_at_ms;
      const nextFireMs = computeNextRecurringFireMs(rule, nowMs, anchorMs);
      this.db
        .prepare(
          `UPDATE alarms SET status = 'pending', retry_count = 0, claimed_at_ms = 0, fire_at_ms = ?, scheduled_at_ms = ? WHERE alarm_id = ?`,
        )
        .run(nextFireMs, nextFireMs, alarmId);
      return;
    }
    this.db
      .prepare(`UPDATE alarms SET status = 'fired', claimed_at_ms = 0 WHERE alarm_id = ?`)
      .run(alarmId);
  }

  rescheduleAlarmRetry(
    alarmId: string,
    nextFireAtMs: number,
    maxRetries = 2,
    nowMs = Date.now(),
  ): "retried" | "exhausted" | "advanced_next_cycle" {
    const row = this.db
      .prepare(`SELECT retry_count, fire_at_ms, scheduled_at_ms, repeat_rule FROM alarms WHERE alarm_id = ? LIMIT 1`)
      .get(alarmId) as {
      retry_count?: number;
      fire_at_ms?: number;
      scheduled_at_ms?: number;
      repeat_rule?: string;
    } | undefined;
    const nextCount = Number(row?.retry_count ?? 0) + 1;
    if (nextCount <= maxRetries) {
      this.db
        .prepare(`UPDATE alarms SET status = 'pending', claimed_at_ms = 0, retry_count = ?, fire_at_ms = ? WHERE alarm_id = ?`)
        .run(nextCount, nextFireAtMs, alarmId);
      return "retried";
    }
    const rule = parseAlarmRepeatRule(row?.repeat_rule);
    if (rule) {
      const anchorMs =
        row?.scheduled_at_ms && row.scheduled_at_ms > 0 ? row.scheduled_at_ms : row?.fire_at_ms;
      const nextCycleMs = computeNextRecurringFireMs(rule, nowMs, anchorMs);
      this.db
        .prepare(
          `UPDATE alarms SET status = 'pending', claimed_at_ms = 0, retry_count = 0, fire_at_ms = ?, scheduled_at_ms = ? WHERE alarm_id = ?`,
        )
        .run(nextCycleMs, nextCycleMs, alarmId);
      return "advanced_next_cycle";
    }
    this.db
      .prepare(`UPDATE alarms SET status = 'failed', claimed_at_ms = 0, retry_count = ? WHERE alarm_id = ?`)
      .run(nextCount, alarmId);
    return "exhausted";
  }

  cancelAlarm(alarmId: string, scopeKey: string): boolean {
    const res = this.db
      .prepare(`UPDATE alarms SET status = 'cancelled', claimed_at_ms = 0 WHERE alarm_id = ? AND scope_key = ? AND status IN ('pending', 'firing')`)
      .run(alarmId, scopeKey);
    return Number(res.changes) > 0;
  }

  insertGeneratedImage(row: GeneratedImageRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO generated_images (gen_id, scope_key, sender_id, provider, prompt, file_path, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(row.gen_id, row.scope_key, row.sender_id, row.provider, row.prompt, row.file_path, row.created_ms);
  }

  listGeneratedImages(limit = 36): GeneratedImageRow[] {
    return this.db
      .prepare(`SELECT * FROM generated_images ORDER BY created_ms DESC LIMIT ?`)
      .all(limit) as unknown as GeneratedImageRow[];
  }

  getGeneratedImageById(genId: string): GeneratedImageRow | undefined {
    return this.db
      .prepare(`SELECT * FROM generated_images WHERE gen_id = ?`)
      .get(genId) as unknown as GeneratedImageRow | undefined;
  }

  getLatestGeneratedImageInScope(scopeKey: string, sinceMs = 0): GeneratedImageRow | undefined {
    if (!scopeKey) return undefined;
    return this.db
      .prepare(
        `SELECT * FROM generated_images
         WHERE scope_key = ? AND created_ms >= ?
         ORDER BY created_ms DESC
         LIMIT 1`,
      )
      .get(scopeKey, sinceMs) as unknown as GeneratedImageRow | undefined;
  }

  /** 只读跨群统计：仅查询 group:* 且未撤回消息，绝不触碰任何 private:* 会话 */
  listGroupDigestStats(
    sinceMs: number,
    excludedGroups: ReadonlySet<string> = new Set(),
  ): GroupDigestScopeStat[] {
    const rawRows = this.db
      .prepare(
        `
        SELECT
          scope_key,
          SUM(CASE WHEN ts_ms >= ? THEN 1 ELSE 0 END) AS total_msgs,
          SUM(CASE WHEN ts_ms >= ? AND is_bot = 0 AND is_self = 0 THEN 1 ELSE 0 END) AS human_msgs,
          SUM(CASE WHEN ts_ms >= ? AND is_bot = 1 AND is_self = 0 THEN 1 ELSE 0 END) AS bot_msgs,
          SUM(CASE WHEN ts_ms >= ? AND is_self = 1 THEN 1 ELSE 0 END) AS self_msgs,
          COUNT(DISTINCT CASE WHEN ts_ms >= ? AND is_bot = 0 AND is_self = 0 THEN sender_id END) AS unique_human_speakers,
          MIN(CASE WHEN ts_ms >= ? THEN ts_ms END) AS window_first_ts,
          MAX(CASE WHEN ts_ms >= ? THEN ts_ms END) AS window_last_ts,
          MAX(ts_ms) AS all_time_last_ts
        FROM messages
        WHERE scope_key LIKE 'group:%' AND is_recalled = 0
        GROUP BY scope_key
      `,
      )
      .all(
        sinceMs,
        sinceMs,
        sinceMs,
        sinceMs,
        sinceMs,
        sinceMs,
        sinceMs,
      ) as Array<Record<string, unknown>>;

    const out: GroupDigestScopeStat[] = [];
    for (const r of rawRows) {
      const scopeKey = String(r.scope_key ?? "");
      if (!scopeKey.startsWith("group:")) continue;
      const gid = scopeKey.slice("group:".length).trim();
      if (!/^\d{4,20}$/.test(gid) || excludedGroups.has(gid)) continue;
      out.push({
        group_id: gid,
        scope_key: scopeKey,
        total_msgs: Number(r.total_msgs ?? 0),
        human_msgs: Number(r.human_msgs ?? 0),
        bot_msgs: Number(r.bot_msgs ?? 0),
        self_msgs: Number(r.self_msgs ?? 0),
        unique_human_speakers: Number(r.unique_human_speakers ?? 0),
        window_first_ts: Number(r.window_first_ts ?? 0),
        window_last_ts: Number(r.window_last_ts ?? 0),
        all_time_last_ts: Number(r.all_time_last_ts ?? 0),
      });
    }

    out.sort(
      (a, b) =>
        b.window_last_ts - a.window_last_ts ||
        b.total_msgs - a.total_msgs ||
        b.all_time_last_ts - a.all_time_last_ts,
    );
    return out;
  }

  /** 只读查询单群时段内活跃人类发言人排行 */
  getTopGroupHumanSpeakers(groupId: string, sinceMs: number, limit = 5): GroupTopSpeakerStat[] {
    if (!/^\d{4,20}$/.test(groupId)) return [];
    const safeLimit = Math.min(15, Math.max(1, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `
        SELECT
          sender_id,
          MAX(sender_name) AS sender_name,
          COUNT(*) AS msg_count
        FROM messages
        WHERE scope_key = ?
          AND is_recalled = 0
          AND is_bot = 0
          AND is_self = 0
          AND ts_ms >= ?
        GROUP BY sender_id
        ORDER BY msg_count DESC, MAX(ts_ms) DESC
        LIMIT ?
      `,
      )
      .all(`group:${groupId}`, sinceMs, safeLimit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      sender_id: String(r.sender_id ?? ""),
      sender_name: String(r.sender_name ?? ""),
      msg_count: Number(r.msg_count ?? 0),
    }));
  }

  /** 只读拉取指定群时段内未撤回消息（支持按发言人、排除 Bot、关键词过滤） */
  queryGroupMessagesForDigest(opts: {
    groupId: string;
    sinceMs: number;
    senderQq?: string;
    excludeBots?: boolean;
    keywordTerms?: string[];
    maxScan?: number;
  }): StoredMessage[] {
    if (!/^\d{4,20}$/.test(opts.groupId)) return [];
    const maxScan = Math.min(3000, Math.max(20, Math.floor(opts.maxScan ?? 1500)));
    const clauses: string[] = ["scope_key = ?", "is_recalled = 0", "ts_ms >= ?"];
    const params: Array<string | number> = [`group:${opts.groupId}`, opts.sinceMs];

    if (opts.senderQq && /^\d{4,20}$/.test(opts.senderQq)) {
      clauses.push("sender_id = ?");
      params.push(opts.senderQq);
    }
    if (opts.excludeBots) {
      clauses.push("is_bot = 0 AND is_self = 0");
    }

    params.push(maxScan);
    const rows = (
      this.db
        .prepare(
          `SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY ts_ms DESC, id DESC LIMIT ?`,
        )
        .all(...params) as unknown as StoredMessage[]
    ).reverse();

    const terms = (opts.keywordTerms ?? [])
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean);
    if (terms.length === 0) {
      return rows;
    }
    return rows.filter((m) => {
      const hay = `${m.sender_name} ${m.sender_id} ${m.rendered_text} ${m.raw_text}`.toLowerCase();
      return terms.every((t) => hay.includes(t));
    });
  }

  insertSocialRequestIfNew(
    row: Omit<SocialRequestRow, "status" | "handled_ms">,
  ): { inserted: boolean; record: SocialRequestRow } {
    const existing = this.db
      .prepare(`SELECT * FROM social_requests WHERE kind = ? AND flag = ? LIMIT 1`)
      .get(row.kind, row.flag) as unknown as SocialRequestRow | undefined;
    if (existing) {
      return { inserted: false, record: existing };
    }
    this.db
      .prepare(
        `INSERT INTO social_requests
         (req_id, kind, sub_type, flag, user_id, group_id, comment, status, created_ms, handled_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, 0)`,
      )
      .run(
        row.req_id,
        row.kind,
        row.sub_type,
        row.flag,
        row.user_id,
        row.group_id,
        row.comment,
        row.created_ms,
      );
    const saved = this.getSocialRequestById(row.req_id)!;
    return { inserted: true, record: saved };
  }

  getSocialRequestById(reqId: string): SocialRequestRow | undefined {
    if (!reqId) return undefined;
    return this.db
      .prepare(`SELECT * FROM social_requests WHERE req_id = ? LIMIT 1`)
      .get(reqId) as unknown as SocialRequestRow | undefined;
  }

  listSocialRequests(status: "pending" | "all" = "pending", limit = 30): SocialRequestRow[] {
    const n = Math.max(1, Math.min(100, Math.floor(limit)));
    if (status === "pending") {
      return this.db
        .prepare(`SELECT * FROM social_requests WHERE status = 'pending' ORDER BY created_ms DESC LIMIT ?`)
        .all(n) as unknown as SocialRequestRow[];
    }
    return this.db
      .prepare(`SELECT * FROM social_requests ORDER BY created_ms DESC LIMIT ?`)
      .all(n) as unknown as SocialRequestRow[];
  }

  markSocialRequestHandled(
    reqId: string,
    status: "approved" | "rejected",
    handledMs = Date.now(),
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE social_requests SET status = ?, handled_ms = ? WHERE req_id = ? AND status = 'pending'`,
      )
      .run(status, handledMs, reqId);
    return Number(res.changes) > 0;
  }

  markSocialRequestNotified(reqId: string): void {
    this.db
      .prepare(`UPDATE social_requests SET notified = 1 WHERE req_id = ?`)
      .run(reqId);
  }

  listUnnotifiedSocialRequests(limit = 20): SocialRequestRow[] {
    const n = Math.max(1, Math.min(50, Math.floor(limit)));
    return this.db
      .prepare(
        `SELECT * FROM social_requests WHERE status = 'pending' AND notified = 0 ORDER BY created_ms ASC LIMIT ?`,
      )
      .all(n) as unknown as SocialRequestRow[];
  }

  /** 定期清理历史幂等账本、已结束闹钟与陈旧媒体索引记录，防止长稳运行无限膨胀 */
  pruneExpiredRuntimeData(nowMs = Date.now()): void {
    const sentLogCutoff = nowMs - 14 * 86_400_000;
    const alarmCutoff = nowMs - 30 * 86_400_000;
    const mediaCutoff = nowMs - 30 * 86_400_000;
    try {
      this.db.prepare(`DELETE FROM turn_sent_log WHERE created_ms < ?`).run(sentLogCutoff);
      this.db.prepare(`DELETE FROM recall_tombstones WHERE recalled_ms < ?`).run(sentLogCutoff);
      this.db
        .prepare(`DELETE FROM alarms WHERE status IN ('fired', 'cancelled', 'failed') AND fire_at_ms < ?`)
        .run(alarmCutoff);
      this.db.prepare(`DELETE FROM media_items WHERE created_ms < ?`).run(mediaCutoff);
    } catch {
      // ignore transient busy error
    }
  }

  /**
   * 渐进式无锁老化清理（单步最多清理 batchLimit=256 条）：
   * - 默认 retentionDays=0 时完全不清理（永久保留历史消息）；
   * - 仅清理已超过保留天数且已完成睡眠蒸馏 (distilled=1) 或已被撤回 (is_recalled=1) 的陈旧记录，绝不误删待蒸馏新消息。
   */
  pruneExpiredMessagesStep(
    retentionDays: number,
    nowMs = Date.now(),
    batchLimit = 256,
  ): { deleted: number; hasMore: boolean } {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) {
      return { deleted: 0, hasMore: false };
    }
    const cutoffMs = nowMs - Math.floor(retentionDays * 86_400_000);
    const limit = Math.min(1024, Math.max(1, Math.floor(batchLimit)));
    try {
      const res = this.db
        .prepare(
          `
          DELETE FROM messages
          WHERE id IN (
            SELECT id FROM messages
            WHERE ts_ms < ? AND (distilled = 1 OR is_recalled = 1)
            ORDER BY ts_ms ASC, id ASC
            LIMIT ?
          )
        `,
        )
        .run(cutoffMs, limit);
      const deleted = Number(res.changes ?? 0);
      return { deleted, hasMore: deleted >= limit };
    } catch {
      return { deleted: 0, hasMore: false };
    }
  }

  /** 带自适应退避节流的渐进式老消息清理：单批满 256 条时 5s 后继续小步推进，空闲时休眠 1 小时 */
  maybePruneExpiredMessages(retentionDays: number, nowMs = Date.now()): number {
    if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
    if (nowMs < this.nextMessageRetentionPruneMs) return 0;
    const { deleted, hasMore } = this.pruneExpiredMessagesStep(retentionDays, nowMs, 256);
    this.nextMessageRetentionPruneMs = nowMs + (hasMore ? 5_000 : 3_600_000);
    return deleted;
  }

  /**
   * 游标有界的会话历史消息关键词检索（防空命中全表扫描阻塞主线程）：
   * - 每次最多向前扫描 scanWindow（默认 2000）条同会话记录；
   * - 若当前扫描窗口内命中不足 limit 条但仍有更早记录，返回 nextBeforeId = floorId + 1 供前端无损继续向前搜索。
   */
  searchScopeMessagesBounded(opts: {
    scopeKey: string;
    query: string;
    beforeId?: number;
    selfOnly?: boolean;
    limit?: number;
    scanWindow?: number;
    includeWebUiRecalled?: boolean;
  }): {
    rows: Array<Record<string, unknown>>;
    hasMore: boolean;
    nextBeforeId: number;
    scannedWindow: number;
  } {
    const scopeKey = String(opts.scopeKey ?? "").trim();
    const q = String(opts.query ?? "").trim();
    const limit = Math.min(300, Math.max(1, Math.floor(opts.limit ?? 80)));
    const scanWindow = Math.min(10_000, Math.max(limit + 16, Math.floor(opts.scanWindow ?? 2000)));
    const beforeId = Number(opts.beforeId ?? 0);
    const includeWebUiRecalled = Boolean(opts.includeWebUiRecalled);

    const baseClauses = includeWebUiRecalled
      ? ["scope_key = ?"]
      : ["scope_key = ?", "is_recalled = 0"];
    const baseParams: Array<string | number> = [scopeKey];
    if (opts.selfOnly) {
      baseClauses.push("is_self = 1");
    }
    if (Number.isInteger(beforeId) && beforeId > 0) {
      baseClauses.push("id < ?");
      baseParams.push(beforeId);
    }

    const boundaryRow = this.db
      .prepare(
        `SELECT id FROM messages WHERE ${baseClauses.join(" AND ")} ORDER BY id DESC LIMIT 1 OFFSET ?`,
      )
      .get(...baseParams, scanWindow) as { id?: number } | undefined;
    const floorId = boundaryRow && Number.isFinite(Number(boundaryRow.id)) ? Number(boundaryRow.id) : 0;

    const searchClauses = [...baseClauses];
    const searchParams: Array<string | number> = [...baseParams];
    if (floorId > 0) {
      searchClauses.push("id > ?");
      searchParams.push(floorId);
    }
    if (q) {
      if (includeWebUiRecalled) {
        searchClauses.push(
          "(instr(lower(CASE WHEN is_recalled = 1 AND webui_rendered_text != '' THEN webui_rendered_text ELSE rendered_text END), lower(?)) > 0 OR instr(lower(raw_text), lower(?)) > 0 OR instr(lower(sender_name), lower(?)) > 0 OR sender_id = ? OR platform_msg_id = ?)",
        );
      } else {
        searchClauses.push(
          "(instr(lower(rendered_text), lower(?)) > 0 OR instr(lower(raw_text), lower(?)) > 0 OR instr(lower(sender_name), lower(?)) > 0 OR sender_id = ? OR platform_msg_id = ?)",
        );
      }
      searchParams.push(q, q, q, q, q);
    }
    searchParams.push(limit + 1);

    const fetched = this.db
      .prepare(
        `SELECT * FROM messages WHERE ${searchClauses.join(" AND ")} ORDER BY id DESC LIMIT ?`,
      )
      .all(...searchParams) as Array<Record<string, unknown>>;

    if (fetched.length > limit) {
      const pageDesc = fetched.slice(0, limit);
      const rows = pageDesc.reverse();
      return {
        rows,
        hasMore: true,
        nextBeforeId: rows.length > 0 ? Number(rows[0]!.id ?? 0) : 0,
        scannedWindow: scanWindow,
      };
    }

    const rows = fetched.reverse();
    return {
      rows,
      hasMore: floorId > 0,
      nextBeforeId: floorId > 0 ? floorId + 1 : 0,
      scannedWindow: scanWindow,
    };
  }

  upsertHeavyTaskLedger(row: HeavyTaskLedgerRow): void {
    this.db
      .prepare(
        `
        INSERT INTO heavy_task_ledger
        (task_id, scope_key, sender_id, trigger_msg_id, task_brief, media_json, status, tool_steps, last_tool, error_note, created_ms, updated_ms)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(task_id) DO UPDATE SET
          status = excluded.status,
          tool_steps = excluded.tool_steps,
          last_tool = excluded.last_tool,
          error_note = excluded.error_note,
          updated_ms = excluded.updated_ms
      `,
      )
      .run(
        row.task_id,
        row.scope_key,
        row.sender_id,
        row.trigger_msg_id,
        row.task_brief,
        row.media_json,
        row.status,
        row.tool_steps,
        row.last_tool,
        row.error_note,
        row.created_ms,
        row.updated_ms,
      );
  }

  updateHeavyTaskLedgerProgress(
    taskId: string,
    status: HeavyTaskLedgerStatus,
    toolSteps: number,
    lastTool: string,
    errorNote = "",
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE heavy_task_ledger
         SET status = ?, tool_steps = ?, last_tool = ?, error_note = ?, updated_ms = ?
         WHERE task_id = ?`,
      )
      .run(status, toolSteps, lastTool, errorNote, nowMs, taskId);
  }

  updateHeavyTaskLedgerStatus(
    taskId: string,
    status: HeavyTaskLedgerStatus,
    errorNote = "",
    nowMs = Date.now(),
  ): void {
    this.db
      .prepare(
        `UPDATE heavy_task_ledger
         SET status = ?, error_note = CASE WHEN ? != '' THEN ? ELSE error_note END, updated_ms = ?
         WHERE task_id = ?`,
      )
      .run(status, errorNote, errorNote, nowMs, taskId);
  }

  saveSealedHeavyTaskReport(taskId: string, sealedEnvelopeJson: string, nowMs = Date.now()): void {
    if (!taskId) return;
    this.db
      .prepare(
        `UPDATE heavy_task_ledger SET sealed_report = ?, updated_ms = ? WHERE task_id = ?`,
      )
      .run(sealedEnvelopeJson, nowMs, taskId);
  }

  clearHeavyTaskSealedReport(taskId: string, nowMs = Date.now()): void {
    if (!taskId) return;
    this.db
      .prepare(
        `UPDATE heavy_task_ledger SET sealed_report = '', updated_ms = ? WHERE task_id = ? AND sealed_report != ''`,
      )
      .run(nowMs, taskId);
  }

  markHeavyTaskReportClaimed(taskId: string, nowMs = Date.now()): void {
    if (!taskId) return;
    this.db
      .prepare(
        `UPDATE heavy_task_ledger
         SET status = CASE WHEN status IN ('delivering', 'interrupted', 'failed') THEN 'completed' ELSE status END,
             error_note = '',
             sealed_report = '',
             updated_ms = ?
         WHERE task_id = ?`,
      )
      .run(nowMs, taskId);
  }

  getHeavyTaskLedgerById(taskId: string): HeavyTaskLedgerRow | undefined {
    if (!taskId) return undefined;
    return this.db
      .prepare(`SELECT * FROM heavy_task_ledger WHERE task_id = ? LIMIT 1`)
      .get(taskId) as unknown as HeavyTaskLedgerRow | undefined;
  }

  /**
   * 守护进程启动自检：将上次进程被重启、强杀或回调尚未完成投递的后台分身统一标记为 interrupted，
   * 让主会话在下次唤醒或调用 qq_list_tasks 时能准确识别“服务重启打断了前序分身”而非盲猜仍在运行；
   * 超过 24 小时的未确认加密暂存报告自动擦除。
   */
  markInterruptedHeavyTasks(nowMs = Date.now()): number {
    const pruneBeforeMs = nowMs - 7 * 24 * 3600_000;
    const expireSealedBeforeMs = nowMs - 24 * 3600_000;
    this.db.prepare(`DELETE FROM heavy_task_ledger WHERE updated_ms < ?`).run(pruneBeforeMs);
    this.db
      .prepare(
        `UPDATE heavy_task_ledger SET sealed_report = '' WHERE sealed_report != '' AND updated_ms < ?`,
      )
      .run(expireSealedBeforeMs);
    const res = this.db
      .prepare(
        `UPDATE heavy_task_ledger
         SET status = 'interrupted',
             error_note = CASE
               WHEN status = 'delivering' THEN '分身已跑完，但在唤醒主会话回传结果期间遇服务重启中断未送达'
               WHEN error_note != '' THEN error_note
               ELSE '守护进程重启或异常退出导致后台分身中断未回传'
             END,
             updated_ms = ?
         WHERE status IN ('queued', 'running', 'delivering')`,
      )
      .run(nowMs);
    return Number(res.changes);
  }

  listRecentHeavyTaskLedger(
    scopeKey: string | undefined,
    sinceMs: number,
    limit = 6,
  ): HeavyTaskLedgerRow[] {
    const safeLimit = Math.max(1, Math.min(30, Math.floor(limit)));
    if (scopeKey) {
      return this.db
        .prepare(
          `SELECT * FROM heavy_task_ledger
           WHERE scope_key = ? AND updated_ms >= ?
           ORDER BY updated_ms DESC, created_ms DESC
           LIMIT ?`,
        )
        .all(scopeKey, sinceMs, safeLimit) as unknown as HeavyTaskLedgerRow[];
    }
    return this.db
      .prepare(
        `SELECT * FROM heavy_task_ledger
         WHERE updated_ms >= ?
         ORDER BY updated_ms DESC, created_ms DESC
         LIMIT ?`,
      )
      .all(sinceMs, safeLimit) as unknown as HeavyTaskLedgerRow[];
  }

  deleteHeavyTaskLedgerByTriggerMsg(scopeKey: string, triggerMsgId: string): void {
    if (!scopeKey || !triggerMsgId) return;
    this.db
      .prepare(`DELETE FROM heavy_task_ledger WHERE scope_key = ? AND trigger_msg_id = ?`)
      .run(scopeKey, triggerMsgId);
  }

  close(): void {
    this.db.close();
  }
}
