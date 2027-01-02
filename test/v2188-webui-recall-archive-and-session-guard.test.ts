import assert from "node:assert/strict";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import { ActivityBus } from "../src/webui/activity-bus.ts";
import { WebUiController } from "../src/webui/webui-server.ts";

function makeMinimalPngBuffer(): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = zlib.deflateSync(Buffer.alloc(4 * (1 + 4 * 3)));
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", raw), chunk("IEND", Buffer.alloc(0))]);
}

function setupTempWorkspace(preserveRecalled: boolean): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2188-"));
  fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmpRoot, "memory", "stickers"), { recursive: true });

  let rawToml = fs.readFileSync(path.resolve("config", "config.example.toml"), "utf8");
  rawToml = rawToml.replace(
    /webui_preserve_recalled_messages\s*=\s*(?:true|false)/,
    `webui_preserve_recalled_messages = ${preserveRecalled ? "true" : "false"}`,
  );
  rawToml = rawToml.replace(/p1_merge_ms\s*=\s*\d+/, "p1_merge_ms = 200");
  rawToml = rawToml.replace(/group_debounce_ms\s*=\s*\d+/, "group_debounce_ms = 200");
  fs.writeFileSync(path.join(tmpRoot, "config", "config.toml"), rawToml, "utf8");
  fs.cpSync(
    path.resolve("config", "persona", "agent.example.md"),
    path.join(tmpRoot, "config", "persona", "agent.md"),
  );
  fs.cpSync(
    path.resolve("config", "persona", "attention_rules.example.md"),
    path.join(tmpRoot, "config", "persona", "attention_rules.md"),
  );
  return tmpRoot;
}

async function callWebUi(
  webui: WebUiController,
  urlPath: string,
  opts?: { method?: string; body?: unknown; csrf?: string },
): Promise<{ status: number; bodyBuf: Buffer; json<T = unknown>(): T }> {
  const method = opts?.method ?? (opts?.body !== undefined ? "POST" : "GET");
  const csrf = opts?.csrf ?? webui.csrfToken;
  const req = Object.assign(
    Readable.from(opts?.body !== undefined ? [JSON.stringify(opts.body)] : []),
    {
      method,
      url: urlPath,
      headers: {
        host: "127.0.0.1:18790",
        "x-botagy-token": csrf,
      },
    },
  ) as unknown as http.IncomingMessage;

  let status = 200;
  const chunks: Buffer[] = [];
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    write(chunk: string | Buffer) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      return true;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      return this;
    },
  } as unknown as http.ServerResponse;

  await webui.handleRequest(req, res);
  const bodyBuf = Buffer.concat(chunks);
  return {
    status,
    bodyBuf,
    json<T = unknown>(): T {
      return JSON.parse(bodyBuf.toString("utf8")) as T;
    },
  };
}

test("v2.18.8: Dual-track recall archive preserves text/image/quote/review in Owner WebUI while strictly isolating AI views, and purges on toggle-off", async (t) => {
  const tmpRoot = setupTempWorkspace(true);
  const configMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
  const pngBytes = makeMinimalPngBuffer();

  const mediaResolver = new MediaResolver({
    configMgr,
    db,
    agentHomeDir: path.join(tmpRoot, "agent-home"),
    fetchImpl: (async (urlInput: string | URL | Request) => {
      if (String(urlInput).includes("cdn.example.invalid/recalled_pic.png")) {
        return new Response(new Uint8Array(pngBytes), {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Not Found", { status: 404 });
    }) as typeof fetch,
  });

  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(configMgr, tmpRoot);
  const invalidated: string[] = [];
  const fakeDriver: AgentDriver = {
    backend: "agy",
    targetChatModel: "gemini-4-neon-low",
    async executeTurn(): Promise<TurnExecutionResult> {
      return {
        conversationId: "conv_x",
        monologueText: "ok",
        lastStepContextTokens: 100,
        cumulativeInputTokens: 100,
        durationMs: 20,
        timedOut: false,
      };
    },
    async runOneShotJson<T>(): Promise<T> {
      return {} as T;
    },
    async invalidateScopeConversation(scopeKey: string, reason: string): Promise<void> {
      invalidated.push(`${scopeKey}:${reason}`);
      db.clearScopeConversation(scopeKey);
    },
    async pollQuota(): Promise<QuotaStatus | null> {
      return null;
    },
    getCurrentQuota(): QuotaStatus | null {
      return null;
    },
    onConfigOrPersonaUpdated(): void {},
    async shutdown(): Promise<void> {},
  };

  const turnQueue = new TurnQueue({
    configMgr,
    db,
    driver: fakeDriver,
    hardGuard,
    gate4b,
    memoryRoot: path.join(tmpRoot, "memory"),
  });
  turnQueue.setWebUiRecallMediaSnapshotter((scopeKey, rawMediaJson) => {
    mediaResolver.snapshotRecalledMediaForWebUi(scopeKey, rawMediaJson);
  });

  const activityBus = new ActivityBus();
  const webui = new WebUiController({
    rootDir: tmpRoot,
    memoryRoot: path.join(tmpRoot, "memory"),
    stickersDir: path.join(tmpRoot, "memory", "stickers"),
    configMgr,
    db,
    driver: fakeDriver,
    onebot: {
      isConnected: true,
      async getGroupNameMap() {
        return new Map([["200000001", "测试一区"]]);
      },
    } as never,
    mediaResolver,
    gate4b,
    turnQueue,
    grokSync: {
      ensureTimersRunning() {},
      getQuotaWatchStatus() {
        return { enabled: false };
      },
    } as never,
    sleepRunner: {
      async distillSingleScope() {
        return true;
      },
    } as never,
    activityBus,
    startedAtMs: Date.now(),
  });

  t.after(() => {
    turnQueue.stop();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const scopeKey = "group:200000001";
  const secretPhrase = "撤回前后台留档密语_ALPHA_7788";
  db.upsertMediaItem({
    media_id: "img_rec_test01",
    scope_key: scopeKey,
    kind: "image",
    md5: "11223344556677889900aabbccddeeff",
    file_ref: "recalled_pic.png",
    url: "https://cdn.example.invalid/recalled_pic.png",
    package_id: "",
    emoji_id: "",
    sub_type: 0,
    size_bytes: pngBytes.length,
    duration_sec: 0,
    local_path: "",
    source_msg_id: "msg_rec_1",
    created_ms: Date.now(),
  });

  db.insertMessage({
    scope_key: scopeKey,
    platform_msg_id: "msg_rec_1",
    sender_id: "333444555",
    sender_name: "测试群友甲",
    is_bot: 0,
    is_self: 0,
    raw_text: secretPhrase,
    rendered_text: `${secretPhrase} [图片(id=img_rec_test01)]`,
    media_json: JSON.stringify(["img_rec_test01"]),
    ts_ms: Date.now(),
  });

  db.insertMessage({
    scope_key: scopeKey,
    platform_msg_id: "msg_child_quote_1",
    sender_id: "444555666",
    sender_name: "测试群友乙",
    is_bot: 0,
    is_self: 0,
    raw_text: "我也看到了",
    rendered_text: `[引用 测试群友甲 (msg_id=msg_rec_1): "${secretPhrase}"] 我也看到了`,
    media_json: JSON.stringify(["reply:msg_rec_1"]),
    reply_to_msg_id: "msg_rec_1",
    ts_ms: Date.now() + 10,
  });

  db.reviews.record({
    turnId: "turn_rec_review_1",
    scopeKey,
    tier: 1,
    messageIds: ["msg_rec_1"],
    direct: true,
    stage: "回复完成",
    note: "测试复盘",
    status: "sent",
    sent: 1,
    backend: "agy",
    model: "gemini-4-neon-low",
  });

  // Trigger recall
  await turnQueue.handleRecall({
    scopeKey,
    isGroup: true,
    groupId: "200000001",
    platformMsgId: "msg_rec_1",
    userId: "333444555",
    operatorId: "333444555",
  });
  // Allow eager background snapshot download to finish
  await new Promise((r) => setTimeout(r, 80));

  // 1. AI & non-WebUI surfaces MUST be 100% blind to recalled text, quote snippet, and media!
  const aiRecent = db.getRecentMessages(scopeKey, 10);
  assert.equal(aiRecent.length, 1);
  assert.equal(aiRecent[0]?.platform_msg_id, "msg_child_quote_1");
  assert.ok(!aiRecent[0]!.rendered_text.includes(secretPhrase));
  assert.ok(aiRecent[0]!.rendered_text.includes("[引用消息已撤回]"));

  const aiKeywordHits = db.queryScopedMessages({
    scopeKey,
    limit: 20,
    keywordTerms: ["撤回前后台留档密语"],
  });
  assert.equal(aiKeywordHits.length, 0);
  assert.equal(db.getMessageByPlatformId(scopeKey, "msg_rec_1"), undefined);
  assert.equal(db.getMediaItem("img_rec_test01", scopeKey), undefined);

  const aiMat = await mediaResolver.materializeMedia("img_rec_test01", scopeKey);
  assert.equal(aiMat.ok, false);

  const defaultReviews = db.reviews.list({ scope: scopeKey });
  assert.equal(defaultReviews.items[0]?.messages[0]?.recalled, true);
  assert.equal(defaultReviews.items[0]?.messages[0]?.preview, "");

  // 2. Owner WebUI endpoints MUST preserve original text, image, quote snippet, searchability, and review preview!
  const msgResp = await callWebUi(
    webui,
    `/api/webui/chats/messages?scope=${encodeURIComponent(scopeKey)}`,
  );
  assert.equal(msgResp.status, 200);
  const msgData = msgResp.json<{
    ok: boolean;
    messages: Array<Record<string, unknown>>;
  }>();
  assert.equal(msgData.ok, true);
  const recRow = msgData.messages.find((m) => m.platform_msg_id === "msg_rec_1") as
    | {
        is_recalled: number;
        webui_preserved_recall: boolean;
        ui: { cleanText: string; media: Array<{ id: string }>; quote?: { snippet: string } };
      }
    | undefined;
  assert.ok(recRow);
  assert.equal(recRow.is_recalled, 1);
  assert.equal(recRow.webui_preserved_recall, true);
  assert.ok(recRow.ui.cleanText.includes(secretPhrase));
  assert.equal(recRow.ui.media.length, 1);
  assert.equal(recRow.ui.media[0]?.id, "img_rec_test01");

  const childRow = msgData.messages.find((m) => m.platform_msg_id === "msg_child_quote_1") as
    | { ui: { quote?: { snippet: string } } }
    | undefined;
  assert.ok(childRow?.ui.quote?.snippet.includes(secretPhrase));
  assert.ok(childRow?.ui.quote?.snippet.includes("[已撤回]"));

  const searchResp = await callWebUi(
    webui,
    `/api/webui/chats/messages?scope=${encodeURIComponent(scopeKey)}&q=${encodeURIComponent("撤回前后台留档密语")}`,
  );
  const searchData = searchResp.json<{ messages: Array<{ platform_msg_id: string }> }>();
  assert.equal(searchData.messages.length, 1);
  assert.equal(searchData.messages[0]?.platform_msg_id, "msg_rec_1");

  const mediaResp = await callWebUi(
    webui,
    `/api/webui/chats/media?scope=${encodeURIComponent(scopeKey)}&id=img_rec_test01`,
  );
  assert.equal(mediaResp.status, 200);
  assert.deepEqual(mediaResp.bodyBuf, pngBytes);

  const revResp = await callWebUi(
    webui,
    `/api/webui/reviews?scope=${encodeURIComponent(scopeKey)}`,
  );
  const revData = revResp.json<{
    items: Array<{ messages: Array<{ recalled: boolean; preview: string }> }>;
  }>();
  assert.equal(revData.items[0]?.messages[0]?.recalled, true);
  assert.ok(revData.items[0]?.messages[0]?.preview.includes(secretPhrase));

  // 3. Turning webui_preserve_recalled_messages OFF must immediately purge retained WebUI snapshots & recalled media!
  const disabledToml = fs
    .readFileSync(path.join(tmpRoot, "config", "config.toml"), "utf8")
    .replace("webui_preserve_recalled_messages = true", "webui_preserve_recalled_messages = false");
  const saved = webui.saveConfigAtomically(disabledToml);
  assert.equal(saved.ok, true);

  const afterPurgeMsgResp = await callWebUi(
    webui,
    `/api/webui/chats/messages?scope=${encodeURIComponent(scopeKey)}`,
  );
  const afterPurgeData = afterPurgeMsgResp.json<{
    messages: Array<{
      platform_msg_id: string;
      webui_preserved_recall: boolean;
      ui: { cleanText: string; media: unknown[] };
    }>;
  }>();
  const purgedRecRow = afterPurgeData.messages.find((m) => m.platform_msg_id === "msg_rec_1");
  assert.ok(purgedRecRow);
  assert.equal(purgedRecRow.webui_preserved_recall, false);
  assert.equal(purgedRecRow.ui.cleanText, "[消息已撤回]");
  assert.equal(purgedRecRow.ui.media.length, 0);

  const afterPurgeMediaResp = await callWebUi(
    webui,
    `/api/webui/chats/media?scope=${encodeURIComponent(scopeKey)}&id=img_rec_test01`,
  );
  assert.equal(afterPurgeMediaResp.status, 404);
});

test("v2.18.8: Unrelated unread ambient or debounce-queued recalls preserve warm group conversation, while recalls of AI-seen messages invalidate it", async (t) => {
  const tmpRoot = setupTempWorkspace(true);
  const configMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(configMgr, tmpRoot);

  const invalidated: string[] = [];
  const fakeDriver: AgentDriver = {
    backend: "agy",
    targetChatModel: "gemini-4-neon-low",
    async executeTurn(
      _scopeKey: string,
      _prompt: string,
      turnAuth: ActiveTurnAuth,
    ): Promise<TurnExecutionResult> {
      turnAuth.outboundBubbles += 1;
      turnAuth.outboundChars += 12;
      return {
        conversationId: "conv_warm_keep_01",
        monologueText: "ok",
        lastStepContextTokens: 3200,
        cumulativeInputTokens: 3200,
        durationMs: 20,
        timedOut: false,
      };
    },
    async runOneShotJson<T>(): Promise<T> {
      return {} as T;
    },
    async invalidateScopeConversation(scopeKey: string, reason: string): Promise<void> {
      invalidated.push(`${scopeKey}:${reason}`);
      db.clearScopeConversation(scopeKey);
    },
    async pollQuota(): Promise<QuotaStatus | null> {
      return null;
    },
    getCurrentQuota(): QuotaStatus | null {
      return null;
    },
    onConfigOrPersonaUpdated(): void {},
    async shutdown(): Promise<void> {},
  };

  const queue = new TurnQueue({
    configMgr,
    db,
    driver: fakeDriver,
    hardGuard,
    gate4b,
    memoryRoot: path.join(tmpRoot, "memory"),
  });
  queue.start();

  t.after(() => {
    queue.stop();
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const scopeKey = "group:200000001";
  const now = Date.now();

  // Turn 1: Direct @ summon establishes warm session conv_warm_keep_01 and advances last_seen_msg_id
  queue.handleInbound({
    scopeKey,
    isGroup: true,
    groupId: "200000001",
    platformMsgId: "msg_turn1_read",
    senderId: "333444555",
    senderName: "群友甲",
    rawText: "小助手 帮我记个话题",
    renderedText: "@小助手 帮我记个话题",
    mentionsSelf: true,
    mentionedUserIds: [],
    replyToMsgId: "",
    replyToSenderId: "",
    mediaIds: [],
    tsMs: now,
  });
  await new Promise((r) => setTimeout(r, 360));
  db.upsertScopeSession({
    scope_key: scopeKey,
    conversation_id: "conv_warm_keep_01",
    model_id: "gemini-4-neon-low",
    persona_hash: configMgr.snapshot.personaHash,
    last_context_tokens: 3200,
    cumulative_input_tokens: 3200,
    last_active_ms: Date.now(),
    last_sleep_ms: 0,
  });
  assert.equal(db.getScopeSession(scopeKey)?.conversation_id, "conv_warm_keep_01");
  const seenAfterTurn1 = db.getScopeLastSeenMsgRowId(scopeKey);
  assert.ok(seenAfterTurn1 > 0, "last_seen_msg_id must advance after Turn 1");

  // Case A1: Another member sends an unread ambient message (id > last_seen_msg_id) and recalls it -> MUST NOT invalidate warm session!
  db.insertMessage({
    scope_key: scopeKey,
    platform_msg_id: "msg_ambient_unread",
    sender_id: "444555666",
    sender_name: "群友乙",
    is_bot: 0,
    is_self: 0,
    raw_text: "发错字了哈哈",
    rendered_text: "发错字了哈哈",
    media_json: "[]",
    ts_ms: now + 500,
  });
  const unreadRow = db.getMessageByPlatformId(scopeKey, "msg_ambient_unread");
  assert.ok(unreadRow && unreadRow.id > seenAfterTurn1);

  await queue.handleRecall({
    scopeKey,
    isGroup: true,
    groupId: "200000001",
    platformMsgId: "msg_ambient_unread",
    userId: "444555666",
    operatorId: "444555666",
  });
  assert.deepEqual(invalidated, []);
  assert.equal(db.getScopeSession(scopeKey)?.conversation_id, "conv_warm_keep_01");

  // Case A2: Member sends a direct @ summon and recalls it during debounce before AI sees it -> MUST NOT invalidate warm session!
  queue.handleInbound({
    scopeKey,
    isGroup: true,
    groupId: "200000001",
    platformMsgId: "msg_debounce_withdraw",
    senderId: "444555666",
    senderName: "群友乙",
    rawText: "小助手 等等我还没打完字",
    renderedText: "@小助手 等等我还没打完字",
    mentionsSelf: true,
    mentionedUserIds: [],
    replyToMsgId: "",
    replyToSenderId: "",
    mediaIds: [],
    tsMs: now + 600,
  });
  await queue.handleRecall({
    scopeKey,
    isGroup: true,
    groupId: "200000001",
    platformMsgId: "msg_debounce_withdraw",
    userId: "444555666",
    operatorId: "444555666",
  });
  assert.deepEqual(invalidated, []);
  assert.equal(db.getScopeSession(scopeKey)?.conversation_id, "conv_warm_keep_01");

  // Case B: Member recalls msg_turn1_read (id <= last_seen_msg_id, already read by AI) -> MUST invalidate warm session!
  await queue.handleRecall({
    scopeKey,
    isGroup: true,
    groupId: "200000001",
    platformMsgId: "msg_turn1_read",
    userId: "333444555",
    operatorId: "333444555",
  });
  assert.deepEqual(invalidated, [`${scopeKey}:message_recalled`]);
  assert.equal(db.getScopeSession(scopeKey), undefined);
});
