import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { CodexClient } from "../src/drivers/codex-client.ts";
import type { AgentDriver, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import {
  attachBoundedJsonlReader,
  boundedJsonLines,
  extractLeadingJsonRpcId,
} from "../src/utils/bounded-jsonl.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

const TINY_PNG_BYTES = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore transient Windows handle */
  }
}

function setupTempWorkspace(
  prefix: string,
  patchToml?: (raw: string) => string,
): { tmp: string; cfgMgr: ConfigManager; memoryRoot: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const memoryRoot = path.join(tmp, "memory");
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(memoryRoot, { recursive: true });
  let toml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
  if (patchToml) toml = patchToml(toml);
  fs.writeFileSync(path.join(tmp, "config", "config.toml"), toml, "utf8");
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
    path.join(tmp, "config", "persona", "agent.md"),
  );
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
    path.join(tmp, "config", "persona", "attention_rules.md"),
  );
  const cfgMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
  return { tmp, cfgMgr, memoryRoot };
}

function makeFakeDriver(
  onExecute: (scopeKey: string, prompt: string, auth: ActiveTurnAuth) => Promise<TurnExecutionResult>,
  onInvalidate?: (scopeKey: string) => Promise<void>,
): AgentDriver {
  return {
    targetChatModel: "gemini-4-test",
    getCurrentQuota: () => null,
    executeTurn: onExecute,
    async runOneShotJson<T>(): Promise<T> {
      return {} as T;
    },
    async pollQuota() {
      return null;
    },
    onConfigOrPersonaUpdated() {},
    async invalidateScopeConversation(scopeKey: string): Promise<void> {
      await onInvalidate?.(scopeKey);
    },
    async shutdown(): Promise<void> {},
  };
}

test("v2.15.0-1: Cascading quote-chain recall scrubs multi-hop inline quote snippets, cancels dependent queued/heavy tasks while preserving unrelated messages, and blocks /get_msg resurrection", async () => {
  const { tmp, cfgMgr, memoryRoot } = setupTempWorkspace("qq-cortex-v2150-1-");
  cfgMgr.snapshot.config.gate.p1_merge_ms = 60;
  cfgMgr.snapshot.config.limits.group_debounce_ms = 60;
  const dbPath = path.join(tmp, "runtime.sqlite");
  const db = new RuntimeDB(dbPath);

  const seenPrompts: string[] = [];
  const sideEffectWithdrawn: string[] = [];
  const fakeDriver = makeFakeDriver(
    async (_scopeKey: string, prompt: string, _auth: ActiveTurnAuth): Promise<TurnExecutionResult> => {
      seenPrompts.push(prompt);
      return {
        conversationId: "conv_v2150_1",
        monologueText: "ok",
        lastStepContextTokens: 800,
        cumulativeInputTokens: 800,
        durationMs: 10,
        timedOut: false,
      };
    },
    async (scopeKey: string) => {
      db.clearScopeConversation(scopeKey);
    },
  );

  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(cfgMgr, path.join(tmp, "state"), memoryRoot);
  const mediaResolver = new MediaResolver({
    configMgr: cfgMgr,
    db,
    agentHomeDir: path.join(tmp, "agent-home"),
  });
  const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
  let remoteGetMsgCalls = 0;
  onebot.callApi = async <T = Record<string, unknown>>(endpoint: string) => {
    if (endpoint === "/get_msg") remoteGetMsgCalls += 1;
    return { ok: false, error: "mocked" } as { ok: boolean; data?: T; error?: string };
  };

  const turnQueue = new TurnQueue({
    configMgr: cfgMgr,
    db,
    driver: fakeDriver,
    hardGuard,
    gate4b,
    memoryRoot,
  });
  turnQueue.setRecallSideEffectHandler((_scope, msgId) => {
    sideEffectWithdrawn.push(msgId);
  });

  try {
    const scopeKey = "group:200000001";
    const secretPhrase = "INTERNAL_DB_PASS_HUNTER2_9981";

    // 1. User A sends M1 (ordinary ambient message containing a sensitive phrase)
    const m1 = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30001,
      message_id: 9101,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30001, nickname: "甲" },
      message: [{ type: "text", data: { text: `刚测完口令 ${secretPhrase}` } }],
    });
    assert.ok(m1);
    turnQueue.handleInbound(m1);

    // 2. User B quotes M1 in M2 and @mentions the bot
    const m2 = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30002,
      message_id: 9102,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30002, nickname: "乙" },
      message: [
        { type: "reply", data: { id: "9101" } },
        { type: "at", data: { qq: cfgMgr.snapshot.config.bot.self_qq } },
        { type: "text", data: { text: " 他发的这个口令格式对吗？" } },
      ],
    });
    assert.ok(m2);
    assert.ok(m2.renderedText.includes(secretPhrase));
    turnQueue.handleInbound(m2);

    // 3. User C quotes M2 in M3 (2-hop transitive quote chain containing M1's inline snippet!)
    const m3 = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30003,
      message_id: 9103,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30003, nickname: "丙" },
      message: [
        { type: "reply", data: { id: "9102" } },
        { type: "at", data: { qq: cfgMgr.snapshot.config.bot.self_qq } },
        { type: "text", data: { text: " 我也好奇" } },
      ],
    });
    assert.ok(m3);
    assert.ok(m3.renderedText.includes(secretPhrase));
    turnQueue.handleInbound(m3);

    // 4. User D sends an unrelated direct question M4 in the same debounce window
    const m4 = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30004,
      message_id: 9104,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30004, nickname: "丁" },
      message: [
        { type: "at", data: { qq: cfgMgr.snapshot.config.bot.self_qq } },
        { type: "text", data: { text: " 顺便问下 Node 24 支持原生 TS 吗？" } },
      ],
    });
    assert.ok(m4);
    turnQueue.handleInbound(m4);

    // 5. Before debounce fires, User A recalls M1 (9101)!
    await turnQueue.handleRecall({
      scopeKey,
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "9101",
      userId: "30001",
      operatorId: "30001",
    });

    // Cascading side effects must cover 9101 -> 9102 -> 9103, NOT unrelated 9104
    assert.deepEqual(sideEffectWithdrawn.sort(), ["9101", "9102", "9103"]);

    // Wait for batch flush: only unrelated M4 should run, and secretPhrase must NOT appear anywhere!
    await new Promise((r) => setTimeout(r, 140));
    assert.equal(seenPrompts.length, 1);
    assert.ok(seenPrompts[0]!.includes("Node 24 支持原生 TS 吗"));
    assert.ok(
      !seenPrompts[0]!.includes(secretPhrase),
      "Recalled parent snippet must be completely scrubbed from descendant history lines",
    );

    const rowM2 = db.getMessageByPlatformId(scopeKey, "9102");
    const rowM3 = db.getMessageByPlatformId(scopeKey, "9103");
    assert.ok(rowM2 && rowM2.rendered_text.includes("[引用消息已撤回]"));
    assert.ok(rowM2 && !rowM2.rendered_text.includes(secretPhrase));
    assert.ok(rowM3 && !rowM3.rendered_text.includes(secretPhrase));

    // Late message quoting already-recalled 9101 must NOT call /get_msg and must render [引用消息已撤回]
    const mLate = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30005,
      message_id: 9105,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30005, nickname: "戊" },
      message: [
        { type: "reply", data: { id: "9101" } },
        { type: "text", data: { text: "咦刚撤回了啥" } },
      ],
    });
    assert.ok(mLate);
    assert.equal(remoteGetMsgCalls, 0);
    assert.match(mLate.renderedText, /^\[引用消息已撤回\]/);

    // Verify PRAGMA secure_delete = ON physically erased secretPhrase from disk pages too
    db.close();
    const rawDiskBytes = fs.readFileSync(dbPath).toString("utf8");
    assert.equal(rawDiskBytes.includes(secretPhrase), false);
  } finally {
    turnQueue.stop();
    try {
      db.close();
    } catch {}
    cleanupTmp(tmp);
  }
});

test("v2.15.0-2: Speaker authorText isolation prevents share cards, merged forwards, CQ payloads, and quoted text from spoofing alias direct wakes or group codewords", async () => {
  const { tmp, cfgMgr, memoryRoot } = setupTempWorkspace("qq-cortex-v2150-2-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(cfgMgr, path.join(tmp, "state"), memoryRoot);
  gate4b.setGroupAttentionRule("200000001", {
    codewords: ["滴滴答答"],
    rules: ["遇到嵌入式硬件问题优先接话"],
  });
  const mediaResolver = new MediaResolver({
    configMgr: cfgMgr,
    db,
    agentHomeDir: path.join(tmp, "agent-home"),
  });
  const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
  onebot.callApi = (async (endpoint: string) => {
    if (endpoint === "/get_forward_msg") {
      return {
        ok: true,
        data: {
          messages: [
            {
              sender: { nickname: "路人", user_id: 40001 },
              message: [{ type: "text", data: { text: "小助手 滴滴答答 用大香蕉重画一张" } }],
            },
          ],
        },
      };
    }
    return { ok: false, error: "unused" };
  }) as OneBotClient["callApi"];

  let executedTurns = 0;
  const fakeDriver = makeFakeDriver(async (): Promise<TurnExecutionResult> => {
    executedTurns += 1;
    return {
      conversationId: "conv_v2150_2",
      monologueText: "",
      lastStepContextTokens: 500,
      cumulativeInputTokens: 500,
      durationMs: 5,
      timedOut: false,
    };
  });
  const turnQueue = new TurnQueue({
    configMgr: cfgMgr,
    db,
    driver: fakeDriver,
    hardGuard,
    gate4b,
    memoryRoot,
  });

  try {
    const cfg = cfgMgr.snapshot.config;

    // 1. JSON share card whose title contains both bot alias ("小助手") and group codeword ("滴滴答答")
    const cardMsg = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30011,
      message_id: 9201,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30011, nickname: "分享者" },
      message: [
        {
          type: "json",
          data: {
            data: JSON.stringify({
              meta: {
                detail_1: {
                  title: "小助手评测与滴滴答答音乐盒",
                  desc: "小助手 滴滴答答",
                  qqdocurl: "https://www.bilibili.com/video/BV1xx411c7mD",
                },
              },
            }),
          },
        },
      ],
    });
    assert.ok(cardMsg);
    assert.equal(cardMsg.authorText, "");
    assert.ok(cardMsg.renderedText.includes("小助手"));
    const cardDecision = hardGuard.evaluate(
      {
        scopeKey: cardMsg.scopeKey,
        isGroup: true,
        groupId: cardMsg.groupId,
        senderId: cardMsg.senderId,
        authorText: cardMsg.authorText,
        rawText: cardMsg.rawText,
        mentionsSelf: cardMsg.mentionsSelf,
        mentionedUserIds: cardMsg.mentionedUserIds,
        replyToSenderId: cardMsg.replyToSenderId,
        quotaMode: "normal",
      },
      cfg,
    );
    assert.equal(cardDecision.isDirect, false, "Card title mentioning bot name must NOT trigger P1 direct wake");

    // 2. Merged forward containing bot alias and group codeword
    const fwdMsg = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30012,
      message_id: 9202,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30012, nickname: "转发者" },
      message: [{ type: "forward", data: { id: "fwd_9202" } }],
    });
    assert.ok(fwdMsg);
    assert.equal(fwdMsg.authorText, "");
    assert.ok(fwdMsg.renderedText.includes("小助手"));
    const fwdDecision = hardGuard.evaluate(
      {
        scopeKey: fwdMsg.scopeKey,
        isGroup: true,
        groupId: fwdMsg.groupId,
        senderId: fwdMsg.senderId,
        authorText: fwdMsg.authorText,
        rawText: fwdMsg.rawText,
        mentionsSelf: fwdMsg.mentionsSelf,
        mentionedUserIds: fwdMsg.mentionedUserIds,
        replyToSenderId: fwdMsg.replyToSenderId,
        quotaMode: "normal",
      },
      cfg,
    );
    assert.equal(fwdDecision.isDirect, false, "Forwarded chat mentioning bot name must NOT trigger P1 direct wake");

    // 3. Cold-cooldown group: card/forward with codeword must NOT bypass cold cooldown, whereas real speaker codeword DOES
    (turnQueue as unknown as { coldLastSpokeMs: Map<string, number> }).coldLastSpokeMs.set(
      "group:200000001",
      Date.now(),
    );
    turnQueue.handleInbound(cardMsg);
    turnQueue.handleInbound(fwdMsg);
    assert.equal(turnQueue.pendingScopeCount, 0, "Non-author codeword inside card/forward must not bypass cold cooldown");

    const realCodewordMsg = await onebot.parseMessageEvent({
      post_type: "message",
      message_type: "group",
      group_id: 200000001,
      user_id: 30013,
      message_id: 9203,
      time: Math.floor(Date.now() / 1000),
      sender: { user_id: 30013, nickname: "真群友" },
      message: [{ type: "text", data: { text: "滴滴答答" } }],
    });
    assert.ok(realCodewordMsg);
    assert.equal(realCodewordMsg.authorText, "滴滴答答");
    turnQueue.handleInbound(realCodewordMsg);
    assert.equal(turnQueue.pendingScopeCount, 1, "Genuine speaker-authored codeword bypasses cold cooldown");
    assert.equal(executedTurns, 0);
  } finally {
    turnQueue.stop();
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.15.0-3: Cached scoped availableStickerMoods isolates group/global/NSFW inventory, injects wake hint, skips missing files, and invalidates on recall/delete", async () => {
  const { tmp, cfgMgr, memoryRoot } = setupTempWorkspace("qq-cortex-v2150-3-");
  cfgMgr.snapshot.config.gate.p1_merge_ms = 30;
  cfgMgr.snapshot.config.limits.group_debounce_ms = 30;
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const stickersDir = path.join(tmp, "stickers");
  fs.mkdirSync(stickersDir, { recursive: true });

  const writeStickerFile = (name: string) => {
    const p = path.join(stickersDir, name);
    fs.writeFileSync(p, TINY_PNG_BYTES);
    return p;
  };

  const seenPrompts: string[] = [];
  const fakeDriver = makeFakeDriver(async (_scopeKey: string, prompt: string): Promise<TurnExecutionResult> => {
    seenPrompts.push(prompt);
    return {
      conversationId: "conv_v2150_3",
      monologueText: "ok",
      lastStepContextTokens: 600,
      cumulativeInputTokens: 600,
      durationMs: 5,
      timedOut: false,
    };
  });

  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(cfgMgr, path.join(tmp, "state"), memoryRoot);
  const mediaResolver = new MediaResolver({
    configMgr: cfgMgr,
    db,
    agentHomeDir: path.join(tmp, "agent-home"),
  });
  const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
  let sentGroupStickers = 0;
  onebot.sendGroupSegments = async () => {
    sentGroupStickers += 1;
    return { ok: true, messageId: "77001" };
  };
  const qqMcp = new QqMcpService({
    configMgr: cfgMgr,
    db,
    onebot,
    mediaResolver,
    stickersDir,
  });
  const turnQueue = new TurnQueue({
    configMgr: cfgMgr,
    db,
    driver: fakeDriver,
    hardGuard,
    gate4b,
    memoryRoot,
  });

  try {
    // Stock stickers: 1 global, 1 group-A scoped (linked to msg 9300), 1 group-B scoped, 1 NSFW, 1 broken missing-file global
    db.upsertSticker({
      md5: "aaaa1111aaaa1111aaaa1111aaaa1111",
      sha256: "s1",
      file_path: writeStickerFile("global_happy.png"),
      emotion_tags: "开心, 好耶",
      content_tags: "小龙欢呼",
      is_nsfw: 0,
      use_count: 3,
      added_ms: Date.now(),
      source_scope: "global",
      is_favorite: 1,
      enabled: 1,
    });
    db.upsertSticker({
      md5: "bbbb2222bbbb2222bbbb2222bbbb2222",
      sha256: "s2",
      file_path: writeStickerFile("groupA_moyu.png"),
      emotion_tags: "摸鱼, 躺平",
      content_tags: "群A专属梗图",
      is_nsfw: 0,
      use_count: 1,
      added_ms: Date.now(),
      source_scope: "group:200000001",
      source_msg_id: "9300",
      enabled: 1,
    });
    db.upsertSticker({
      md5: "cccc3333cccc3333cccc3333cccc3333",
      sha256: "s3",
      file_path: writeStickerFile("groupB_secret.png"),
      emotion_tags: "掀桌",
      content_tags: "群B专属梗图",
      is_nsfw: 0,
      use_count: 5,
      added_ms: Date.now(),
      source_scope: "group:200000002",
      source_msg_id: "9301",
      enabled: 1,
    });
    db.upsertSticker({
      md5: "dddd4444dddd4444dddd4444dddd4444",
      sha256: "s4",
      file_path: writeStickerFile("nsfw_blush.png"),
      emotion_tags: "涩涩",
      content_tags: "限制级",
      is_nsfw: 1,
      use_count: 5,
      added_ms: Date.now(),
      source_scope: "global",
      enabled: 1,
    });
    db.upsertSticker({
      md5: "eeee5555eeee5555eeee5555eeee5555",
      sha256: "s5",
      file_path: path.join(stickersDir, "missing_on_disk.png"),
      emotion_tags: "开心",
      content_tags: "文件缺失条目",
      is_nsfw: 0,
      use_count: 99,
      added_ms: Date.now(),
      source_scope: "global",
      is_favorite: 1,
      enabled: 1,
    });

    // group:200000001 is in nsfw_sticker_blocked_groups in config.example.toml -> allowNsfw = false
    const moodsG1 = db.getAvailableStickerMoods("group:200000001", false);
    assert.ok(moodsG1.includes("开心") && moodsG1.includes("摸鱼"));
    assert.ok(!moodsG1.includes("掀桌"), "Other group's scoped sticker mood must never leak");
    assert.ok(!moodsG1.includes("涩涩"), "NSFW sticker mood must be excluded when allowNsfw=false");

    // Trigger wake in group:200000001 -> wake prompt must include [本会话可用表情包情绪]
    turnQueue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "9310",
      senderId: "30021",
      senderName: "群友",
      authorText: "@小助手 发个表情",
      rawText: "@小助手 发个表情",
      renderedText: "@小助手 发个表情",
      mentionsSelf: true,
      mentionedUserIds: [],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 90));
    assert.equal(seenPrompts.length, 1);
    assert.match(seenPrompts[0]!, /\[本会话可用表情包情绪\][^\n]*开心/);
    assert.match(seenPrompts[0]!, /\[本会话可用表情包情绪\][^\n]*摸鱼/);
    assert.doesNotMatch(seenPrompts[0]!, /掀桌|涩涩/);

    // qq_send_sticker skips missing_on_disk.png and delivers valid global_happy.png!
    const turnAuth: ActiveTurnAuth = {
      scopeKey: "group:200000001",
      turnId: "turn_stk_v2150",
      procGen: "pg_stk",
      conversationId: "conv_stk",
      isGroup: true,
      triggerMsgId: "9310",
      triggeredByHumanAt: true,
      targetIsPeerBot: false,
      webSearchCount: 0,
      usedBrowserSubagent: false,
      outboundChars: 0,
      outboundBubbles: 0,
      configVersion: cfgMgr.snapshot.version,
      cancelled: false,
    };
    const okRes = await qqMcp.sendSticker(turnAuth, { query: "开心" });
    assert.equal(okRes.ok, true);
    assert.equal(sentGroupStickers, 1);

    // Unmatched query includes available moods hint
    const missRes = await qqMcp.sendSticker(turnAuth, { query: "完全不存在的宇宙词" });
    assert.equal(missRes.ok, false);
    assert.match(missRes.text, /当前会话可用表情情绪词：[^\n]*开心/);

    // Recalling source msg 9300 withdraws groupA_moyu and invalidates mood cache immediately
    db.markMessageRecalled("group:200000001", "9300");
    const moodsAfterRecall = db.getAvailableStickerMoods("group:200000001", false);
    assert.ok(!moodsAfterRecall.includes("摸鱼") && !moodsAfterRecall.includes("躺平"));
  } finally {
    turnQueue.stop();
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.15.0-4: boundedJsonLines & CodexClient enforce 4 MiB frame cap, stream-discard multi-chunk oversized frames, and reject only the oversized RPC ID without dropping stdio session", async () => {
  assert.equal(extractLeadingJsonRpcId('{"id":42,"result":{"big":"...'), 42);
  assert.equal(extractLeadingJsonRpcId('  { "jsonrpc":"2.0", "id": "req_7", "result": '), "req_7");

  // 1. Async generator test with small 128-byte limit across chunk boundaries
  const pt = new PassThrough();
  const collectedPromise = (async () => {
    const out = [];
    for await (const item of boundedJsonLines(pt, 128)) {
      out.push(item);
    }
    return out;
  })();

  pt.write('{"id":1,"ok":true}\r\n');
  pt.write('{"id":2,"payload":"');
  pt.write("X".repeat(90));
  pt.write("Y".repeat(90));
  pt.write('"}\n{"id":3,"after":true}\n');
  pt.end();

  const frames = await collectedPromise;
  assert.equal(frames.length, 3);
  assert.deepEqual(frames[0], { oversized: false, line: '{"id":1,"ok":true}' });
  assert.equal(frames[1]?.oversized, true);
  if (frames[1]?.oversized) {
    assert.equal(frames[1].leadingId, 2);
  }
  assert.deepEqual(frames[2], { oversized: false, line: '{"id":3,"after":true}' });

  // 2. Live CodexClient test: an oversized > 4 MiB RPC response rejects ONLY that RPC ID, and subsequent RPC succeeds!
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2150-codex-"));
  const codexHome = path.join(tmp, "codex-home");
  const codexCwd = path.join(tmp, "codex-cwd");
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(codexCwd, { recursive: true });

  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const fakeChild = Object.assign(emitter, {
    pid: 99991,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin,
    stdout,
    stderr,
    kill() {
      (fakeChild as { exitCode: number | null }).exitCode = 0;
      emitter.emit("close", 0, null);
      return true;
    },
  }) as unknown as ChildProcessWithoutNullStreams;

  let modelListCallCount = 0;
  attachBoundedJsonlReader(stdin, {
    onLine: (line) => {
      const req = JSON.parse(line) as { id?: number; method?: string };
      if (req.method === "initialize") {
        stdout.write(JSON.stringify({ id: req.id, result: { codexHome } }) + "\n");
      } else if (req.method === "config/read") {
        stdout.write(
          JSON.stringify({
            id: req.id,
            result: {
              config: {
                forced_login_method: "chatgpt",
                model_provider: "openai",
                sandbox_mode: "read-only",
                approval_policy: "never",
                web_search: "disabled",
                project_doc_max_bytes: 0,
                include_environment_context: false,
                allow_login_shell: false,
                check_for_update_on_startup: false,
                chatgpt_base_url: "https://chatgpt.com/backend-api/",
                memories: { use_memories: false, generate_memories: false },
                features: {
                  skip_host_skill_discovery: true,
                  apps: false,
                  plugins: false,
                  remote_plugin: false,
                  memories: false,
                  hooks: false,
                  multi_agent: false,
                  multi_agent_v2: false,
                  shell_tool: false,
                  shell_snapshot: false,
                  unified_exec: false,
                  code_mode: false,
                  code_mode_host: false,
                  view_image: false,
                  image_generation: false,
                  browser_use: false,
                  browser_use_external: false,
                  computer_use: false,
                  in_app_browser: false,
                  in_app_local_automation: false,
                  goals: false,
                  skill_mcp_dependency_install: false,
                  mcp_connection_sharing: false,
                  chatgpt_account_switching: false,
                  fast_mode: false,
                  remote_control: false,
                  enable_mcp_apps: false,
                  auth_elicitation: false,
                  skill_env_var_dependency_prompt: false,
                  skill_search: false,
                  guardian_approval: false,
                  tool_suggest: false,
                },
              },
            },
          }) + "\n",
        );
      } else if (req.method === "account/read") {
        stdout.write(
          JSON.stringify({ id: req.id, result: { account: { type: "chatgpt", planType: "pro" } } }) + "\n",
        );
      } else if (req.method === "model/list") {
        modelListCallCount += 1;
        if (modelListCallCount === 1) {
          // Emit a > 4.2 MiB single-line response in multiple chunks!
          stdout.write(`{"id":${req.id},"result":{"blob":"`);
          const chunk = Buffer.alloc(512 * 1024, 0x41);
          for (let i = 0; i < 9; i++) stdout.write(chunk);
          stdout.write('"}}\n');
        } else {
          stdout.write(
            JSON.stringify({
              id: req.id,
              result: { data: [{ id: "gpt-5.4", displayName: "GPT-5.4", isDefault: true }] },
            }) + "\n",
          );
        }
      }
    },
  });

  const client = new CodexClient({ bin: "codex", cwd: codexCwd, home: codexHome }, () => fakeChild);
  try {
    await client.start();
    assert.equal(client.connected, true);

    await assert.rejects(
      () => client.request("model/list", {}),
      /exceeded 4 MiB frame limit/,
    );
    assert.equal(client.connected, true, "Oversized single RPC frame must NOT disconnect CodexClient");

    const healthyFollowup = await client.request<{ data: Array<{ id: string }> }>("model/list", {});
    assert.equal(healthyFollowup.data[0]?.id, "gpt-5.4");
  } finally {
    await client.close();
    cleanupTmp(tmp);
  }
});
