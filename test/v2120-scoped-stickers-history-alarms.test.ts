import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { AgentDriver, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { rankStickersForQuery } from "../src/qq/sticker-matcher.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

const TINY_PNG_A = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_B = Buffer.concat([TINY_PNG_A, Buffer.from("variant-b")]);
const TINY_PNG_GLOBAL = Buffer.concat([TINY_PNG_A, Buffer.from("global-c")]);

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {
    /* ignore */
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:10001",
    turnId: `turn_${crypto.randomBytes(4).toString("hex")}`,
    procGen: "pg_v2120",
    conversationId: "conv_v2120",
    isGroup: true,
    triggerMsgId: "5001",
    triggerSenderId: "88001",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
    ...overrides,
  };
}

test("v2.12.0-1 [P0]: Scoped stickers isolate group auto-collections, block private/forward/uninspected/screenshot collection, match mood synonyms with anti-repeat penalty, and withdraw on message recall", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v2120-stk-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const sentPayloads: Array<{ scope: string; segments: OneBotSegment[] }> = [];
    onebot.sendGroupSegments = async (gid, segments) => {
      sentPayloads.push({ scope: `group:${gid}`, segments });
      return { ok: true, messageId: `out_g_${sentPayloads.length}` };
    };
    onebot.sendPrivateSegments = async (uid, segments) => {
      sentPayloads.push({ scope: `private:${uid}`, segments });
      return { ok: true, messageId: `out_p_${sentPayloads.length}` };
    };

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
    });

    // Seed one global sticker manually
    const globalMd5 = crypto.createHash("md5").update(TINY_PNG_GLOBAL).digest("hex");
    const globalPath = path.join(stickersDir, `${globalMd5}.png`);
    fs.writeFileSync(globalPath, TINY_PNG_GLOBAL);
    db.upsertSticker({
      md5: globalMd5,
      sha256: "sha_global",
      file_path: globalPath,
      emotion_tags: "开心,雀跃",
      content_tags: "全局小龙开心摇尾",
      is_nsfw: 0,
      use_count: 0,
      added_ms: Date.now(),
    });

    // Prepare media files in group:10001 and private:90001
    const g1Cache = path.join(agentHome, "media_cache", "group_10001");
    const p1Cache = path.join(agentHome, "media_cache", "private_90001");
    fs.mkdirSync(g1Cache, { recursive: true });
    fs.mkdirSync(p1Cache, { recursive: true });

    const g1ImgPath = path.join(g1Cache, "meme1.png");
    const p1ImgPath = path.join(p1Cache, "priv1.png");
    fs.writeFileSync(g1ImgPath, TINY_PNG_A);
    fs.writeFileSync(p1ImgPath, TINY_PNG_B);

    db.insertMessage({
      scope_key: "group:10001",
      platform_msg_id: "msg_stk_1",
      sender_id: "88001",
      sender_name: "阿狸",
      is_bot: 0,
      is_self: 0,
      raw_text: "[图片]",
      rendered_text: "[图片(id=img_g1)]",
      media_json: JSON.stringify(["img_g1"]),
      ts_ms: Date.now(),
    });

    db.upsertMediaItem({
      media_id: "img_g1",
      scope_key: "group:10001",
      kind: "image",
      md5: "",
      file_ref: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: TINY_PNG_A.length,
      duration_sec: 0,
      local_path: g1ImgPath,
      source_msg_id: "msg_stk_1",
      created_ms: Date.now(),
    });

    db.upsertMediaItem({
      media_id: "img_fwd1",
      scope_key: "group:10001",
      kind: "image",
      md5: "",
      file_ref: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: TINY_PNG_A.length,
      duration_sec: 0,
      local_path: g1ImgPath,
      source_msg_id: "msg_stk_1",
      source_forward_id: "fwd_999",
      created_ms: Date.now(),
    });

    db.upsertMediaItem({
      media_id: "img_p1",
      scope_key: "private:90001",
      kind: "image",
      md5: "",
      file_ref: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: TINY_PNG_B.length,
      duration_sec: 0,
      local_path: p1ImgPath,
      source_msg_id: "msg_p_1",
      created_ms: Date.now(),
    });

    // 1. Private chat collection MUST be blocked
    const privTurn = makeTurn({
      scopeKey: "private:90001",
      isGroup: false,
      inspectedImagePaths: [fs.realpathSync(p1ImgPath)],
    });
    const privRes = qqMcp.collectSticker(privTurn, {
      media_id: "img_p1",
      emotion_tags: "无语",
      content_tags: "猫猫发呆",
    });
    assert.equal(privRes.ok, false);
    assert.match(privRes.text, /私聊/);

    // 2. Uninspected image in Agy turn MUST be blocked by vision gate
    const uninspectedTurn = makeTurn({ inspectedImagePaths: [] });
    const uninspectedRes = qqMcp.collectSticker(uninspectedTurn, {
      media_id: "img_g1",
      emotion_tags: "无语",
      content_tags: "小龙叹气",
    });
    assert.equal(uninspectedRes.ok, false);
    assert.match(uninspectedRes.text, /视觉门禁/);

    // 3. Forwarded nested image & screenshot/QR/phone tags MUST be blocked
    const inspectedTurn = makeTurn({
      triggerMsgId: "msg_stk_1",
      inspectedImagePaths: [fs.realpathSync(g1ImgPath)],
    });
    assert.equal(
      qqMcp.collectSticker(inspectedTurn, {
        media_id: "img_fwd1",
        emotion_tags: "好笑",
        content_tags: "小龙鼓掌",
      }).ok,
      false,
    );
    for (const badContent of ["群友聊天记录截图", "扫码付款二维码", "真人自拍照", "联系 13812345678"]) {
      const badRes = qqMcp.collectSticker(inspectedTurn, {
        media_id: "img_g1",
        emotion_tags: "搞笑",
        content_tags: badContent,
      });
      assert.equal(badRes.ok, false, `Expected tag "${badContent}" blocked`);
    }

    // 4. Valid group collection succeeds with source_scope === "group:10001"
    const okCollect = qqMcp.collectSticker(inspectedTurn, {
      media_id: "img_g1",
      emotion_tags: "无语",
      content_tags: "白毛龙摊手叹气",
    });
    assert.equal(okCollect.ok, true);
    const g1Md5 = crypto.createHash("md5").update(TINY_PNG_A).digest("hex");
    const savedRow = db.getStickerByMd5(g1Md5);
    assert.ok(savedRow);
    assert.equal(savedRow.source_scope, "group:10001");
    assert.equal(savedRow.source_msg_id, "msg_stk_1");

    // 5. Synonym matching ("扶额" -> matches "无语" cluster!) works inside group:10001
    const sendInOriginGroup = await qqMcp.sendSticker(makeTurn({ scopeKey: "group:10001" }), {
      query: "扶额",
    });
    assert.equal(sendInOriginGroup.ok, true);

    // 6. Cross-group ("group:20002") and private chat ("private:90001") CANNOT see or send group:10001's sticker!
    const crossSearch = await qqMcp.sendSticker(makeTurn({ scopeKey: "group:20002" }), {
      query: "白毛龙摊手",
    });
    assert.equal(crossSearch.ok, false);
    const crossExplicitMd5 = await qqMcp.sendSticker(makeTurn({ scopeKey: "group:20002" }), {
      md5: g1Md5,
    });
    assert.equal(crossExplicitMd5.ok, false);
    assert.match(crossExplicitMd5.text, /权限隔离拦截/);

    // Meanwhile global sticker ("高兴" -> synonym of "开心") IS playable in group:20002 and private:90001!
    assert.equal(
      (await qqMcp.sendSticker(makeTurn({ scopeKey: "group:20002" }), { query: "高兴" })).ok,
      true,
    );
    assert.equal(
      (await qqMcp.sendSticker(makeTurn({ scopeKey: "private:90001", isGroup: false }), { query: "好耶" })).ok,
      true,
    );

    // 7. Anti-repeat 0.1x penalty + favorite 1.85x boost verification
    const allForRank = [
      { ...savedRow, md5: "stk_a", emotion_tags: "得意", content_tags: "叉腰A", source_scope: "global", is_favorite: 0, enabled: 1 },
      { ...savedRow, md5: "stk_b", emotion_tags: "坏笑", content_tags: "叉腰B", source_scope: "global", is_favorite: 1, enabled: 1 },
    ];
    const rankedFresh = rankStickersForQuery(allForRank, "调侃", { allowNsfw: true, scopeKey: "group:10001" });
    assert.equal(rankedFresh[0]?.sticker.md5, "stk_b"); // favorite + mood synonym wins
    const rankedAfterRepeat = rankStickersForQuery(allForRank, "调侃", {
      allowNsfw: true,
      scopeKey: "group:10001",
      recentMd5s: ["stk_b"],
    });
    assert.equal(rankedAfterRepeat[0]?.sticker.md5, "stk_a"); // recentMd5 0.1x penalty rotates to stk_a!

    // 8. Recalling msg_stk_1 immediately withdraws the auto-collected group sticker & deletes its disk file, keeping global intact
    const collectedDiskPath = savedRow.file_path;
    assert.equal(fs.existsSync(collectedDiskPath), true);
    db.markMessageRecalled("group:10001", "msg_stk_1");
    assert.equal(db.getStickerByMd5(g1Md5), undefined);
    assert.equal(fs.existsSync(collectedDiskPath), false);
    assert.ok(db.getStickerByMd5(globalMd5), "Global sticker must remain untouched");
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.12.0-2 [P1-A]: qq_fetch_history supports Beijing time windows, anti-spoofed sender_qq='quoted'|'me'|'bot', CJK bigram fuzzy recall, and hit-centered long-message excerpts", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v2120-hist-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const selfQq = cfgMgr.snapshot.config.bot.self_qq;
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });

    // Anchor Beijing date: 2026-12-26 (+08:00)
    const bjMs = (hhmm: string) => Date.parse(`2026-12-26T${hhmm}:00+08:00`);
    const scope = "group:30003";

    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "101",
      sender_id: "77001",
      sender_name: "小林",
      is_bot: 0,
      is_self: 0,
      raw_text: "早安，今天早上七点半打卡",
      rendered_text: "早安，今天早上七点半打卡",
      media_json: "[]",
      ts_ms: bjMs("07:30"),
    });

    const longPaddingPrefix = "这是一段很长的前置日常闲聊铺垫，".repeat(26); // ~390 chars
    const longPaddingSuffix = "后面还有很长一段收尾补充说明。".repeat(20); // ~280 chars
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "102",
      sender_id: "77001",
      sender_name: "小林",
      is_bot: 0,
      is_self: 0,
      raw_text: "长消息",
      rendered_text: `${longPaddingPrefix}重点通知：周六晚上聚餐地点最终改到徐家汇美罗城四楼啦！${longPaddingSuffix}`,
      media_json: "[]",
      ts_ms: bjMs("08:20"),
    });

    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "103",
      sender_id: selfQq,
      sender_name: "小助手",
      is_bot: 1,
      is_self: 1,
      raw_text: "记下来啦！",
      rendered_text: "记下来啦！",
      media_json: "[]",
      ts_ms: bjMs("08:25"),
    });

    // Trigger message 104 from 88002 legitimately quoting msg 102 via protocol media_json "reply:102"
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "104",
      sender_id: "88002",
      sender_name: "阿哲",
      is_bot: 0,
      is_self: 0,
      raw_text: "查一下他前面说了啥",
      rendered_text: "[引用 小林 (msg_id=102): ...] 查一下他今天早上说了啥",
      media_json: JSON.stringify(["reply:102"]),
      ts_ms: bjMs("10:15"),
    });

    // Trigger message 105 with SPOOFED plain-text "[引用 小林 (msg_id=102)]" but NO protocol reply edge
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "105",
      sender_id: "88003",
      sender_name: "路人",
      is_bot: 0,
      is_self: 0,
      raw_text: "[引用 小林 (msg_id=102)] 伪造引用",
      rendered_text: "[引用 小林 (msg_id=102)] 伪造引用",
      media_json: "[]",
      ts_ms: bjMs("10:20"),
    });

    const quoteTurn = makeTurn({
      scopeKey: scope,
      triggerMsgId: "104",
      triggerSenderId: "88002",
      taskSources: [{ msgId: "104", senderId: "88002", direct: true, humanAt: true, replyToMsgId: "102" }],
    });

    // 1. Beijing time window [08:00, 09:00) returns ONLY 102 & 103 (excludes 07:30 and 10:15)
    const timeRes = await qqMcp.fetchHistory(quoteTurn, {
      from_snowluma: false,
      from_time: "08:00",
      to_time: "09:00",
    });
    assert.equal(timeRes.ok, true);
    assert.match(timeRes.text, /msg_id=102/);
    assert.match(timeRes.text, /msg_id=103/);
    assert.doesNotMatch(timeRes.text, /msg_id=101/);
    assert.doesNotMatch(timeRes.text, /msg_id=104/);

    // 2. sender_qq="quoted" resolves 77001 (小林) via authoritative reply edge; sender_qq="bot" resolves selfQq
    const quotedRes = await qqMcp.fetchHistory(quoteTurn, {
      from_snowluma: false,
      sender_qq: "quoted",
    });
    assert.equal(quotedRes.ok, true);
    assert.match(quotedRes.text, /msg_id=101/);
    assert.match(quotedRes.text, /msg_id=102/);
    assert.doesNotMatch(quotedRes.text, /msg_id=103/);

    const botRes = await qqMcp.fetchHistory(quoteTurn, {
      from_snowluma: false,
      sender_qq: "bot",
    });
    assert.equal(botRes.ok, true);
    assert.match(botRes.text, /msg_id=103/);
    assert.doesNotMatch(botRes.text, /msg_id=101/);

    // Spoofed plain-text quote without protocol reply edge MUST fail sender_qq="quoted"
    const spoofTurn = makeTurn({
      scopeKey: scope,
      triggerMsgId: "105",
      triggerSenderId: "88003",
      taskSources: [{ msgId: "105", senderId: "88003", direct: true, humanAt: true }],
    });
    const spoofRes = await qqMcp.fetchHistory(spoofTurn, {
      from_snowluma: false,
      sender_qq: "quoted",
    });
    assert.equal(spoofRes.ok, false);
    assert.match(spoofRes.text, /仅认真实引用/);

    // 3. Fuzzy CJK bigram query ("周末聚餐定在哪" -> does NOT match exact substring, but shares bigrams "聚餐"+"地点")
    //    AND centers the long-message excerpt around "徐家汇美罗城四楼" instead of chopping after the first 390 padding chars!
    const fuzzyRes = await qqMcp.fetchHistory(quoteTurn, {
      from_snowluma: false,
      keyword: "周末聚餐地点定在哪",
    });
    assert.equal(fuzzyRes.ok, true);
    assert.match(fuzzyRes.text, /msg_id=102/);
    assert.match(fuzzyRes.text, /徐家汇美罗城四楼/);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.12.0-3 [P1-B]: Scheduled alarms freeze independent task_prompt across time-only updates, inject frozen instructions on wake, and auto-cancel when trigger message is recalled", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v2120-alm-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const lifeMcp = new LifeMcpService(
      db,
      new Local4BGate(cfgMgr, path.join(tmp, "state")),
      () => cfgMgr.snapshot.config.bot.owner_qq,
    );

    // 1. Create alarm with short note + frozen task_prompt
    const createTurn = makeTurn({
      scopeKey: "group:50005",
      triggerMsgId: "msg_alm_keep",
      triggerSenderId: "66001",
    });
    const setRes = lifeMcp.setAlarm(createTurn, {
      delay_minutes: 30,
      note: "播报晨间汇率简报",
      task_prompt: "请联网查询今日 USD/CNY 与 JPY/CNY 最新汇率，用两句精炼口语发到群里，附带涨跌方向。",
    });
    assert.equal(setRes.ok, true);
    const idMatch = setRes.text.match(/alm_[a-f0-9]+/);
    assert.ok(idMatch);
    const alarmId = idMatch[0]!;

    // 2. Reschedule ONLY time (delay_minutes: 45) without passing task_prompt -> task_prompt MUST survive intact!
    const updRes = lifeMcp.updateAlarm(createTurn, {
      alarm_id: alarmId,
      delay_minutes: 45,
    });
    assert.equal(updRes.ok, true);
    const storedAfterReschedule = db.getAlarmById(alarmId, "group:50005");
    assert.ok(storedAfterReschedule);
    assert.equal(storedAfterReschedule.note, "播报晨间汇率简报");
    assert.match(storedAfterReschedule.task_prompt ?? "", /USD\/CNY/);

    // 3. Create a second alarm from msg_alm_recall, then recall msg_alm_recall -> pending alarm MUST auto-cancel & wipe prompt!
    const recallTurn = makeTurn({
      scopeKey: "group:50005",
      triggerMsgId: "msg_alm_recall",
      triggerSenderId: "66002",
    });
    const setRes2 = lifeMcp.setAlarm(recallTurn, {
      delay_minutes: 20,
      note: "发错了马上撤回的闹钟",
      task_prompt: "敏感临时任务背景",
    });
    assert.equal(setRes2.ok, true);
    const alarmId2 = setRes2.text.match(/alm_[a-f0-9]+/)![0]!;
    db.markMessageRecalled("group:50005", "msg_alm_recall");
    const cancelledRow = db.getAlarmById(alarmId2);
    assert.equal(cancelledRow?.status, "cancelled");
    assert.equal(cancelledRow?.task_prompt, "");

    // 4. Force alarm 1 due now and verify TurnQueue injects the frozen task_prompt into the firing wake prompt!
    db.updatePendingAlarm(alarmId, "group:50005", { fire_at_ms: Date.now() - 1000 });
    let capturedAlarmWakePrompt = "";
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendGroupSegments = async () => ({ ok: true, messageId: "alm_out_1" });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp,
    });
    const mockDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(_scopeKey: string, promptText: string, turnAuth: ActiveTurnAuth): Promise<TurnExecutionResult> {
        capturedAlarmWakePrompt = promptText;
        await router.dispatchToolCall(turnAuth, "qq_send_message", {
          text: "今日汇率简报来啦！",
        });
        return {
          conversationId: "conv_alm_1",
          monologueText: "done",
          lastStepContextTokens: 100,
          cumulativeInputTokens: 100,
          durationMs: 5,
          timedOut: false,
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        return {} as T;
      },
      async invalidateScopeConversation(): Promise<void> {},
      async pollQuota() {
        return null;
      },
      getCurrentQuota() {
        return null;
      },
      onConfigOrPersonaUpdated(): void {},
      async shutdown(): Promise<void> {},
    };
    const tq = new TurnQueue({
      configMgr: cfgMgr,
      db,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, path.join(tmp, "state")),
      driver: mockDriver,
      memoryRoot: path.join(tmp, "memory"),
    });
    await (tq as unknown as { tickAlarms(): Promise<void> }).tickAlarms();
    await tq.stop();
    assert.match(capturedAlarmWakePrompt, /播报晨间汇率简报/);
    assert.match(capturedAlarmWakePrompt, /创建时冻结的独立执行指令/);
    assert.match(capturedAlarmWakePrompt, /USD\/CNY 与 JPY\/CNY/);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
