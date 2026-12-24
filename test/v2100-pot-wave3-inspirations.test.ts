import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB, type StoredMessage } from "../src/db.ts";
import { Local4BGate, selectPrefixStableGateHistory } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { evaluateToolPolicy } from "../src/guard/tool-policy.ts";
import { getCodexTools } from "../src/mcp/codex-tools.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import type { OneBotClient, OneBotSegment } from "../src/qq/onebot-client.ts";
import {
  detectValidAudioBufferExt,
  hasFalseVoicePluginExcuse,
  VoiceSynthesizer,
} from "../src/qq/voice-synthesizer.ts";
import {
  compactHistoricalTurnMessageBody,
  extractQuotedMessageIdsFromTurn,
} from "../src/scheduler/turn-queue.ts";

function makeMinimalWavBuffer(pcmBytes = 64): Buffer {
  const buf = Buffer.alloc(44 + pcmBytes);
  buf.write("RIFF", 0, "latin1");
  buf.writeUInt32LE(36 + pcmBytes, 4);
  buf.write("WAVE", 8, "latin1");
  buf.write("fmt ", 12, "latin1");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(24000, 24);
  buf.writeUInt32LE(48000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "latin1");
  buf.writeUInt32LE(pcmBytes, 40);
  return buf;
}

function createTempWorkspace(extraToml = ""): {
  rootDir: string;
  configMgr: ConfigManager;
  db: RuntimeDB;
  cleanup: () => void;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v210-"));
  fs.mkdirSync(path.join(rootDir, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "memory", "public"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "agent-home"), { recursive: true });

  const baseToml = fs.readFileSync(
    path.join(process.cwd(), "config", "config.example.toml"),
    "utf8",
  );
  let patchedToml = baseToml;
  if (extraToml.trim()) {
    const baseObj = parseToml(baseToml) as Record<string, unknown>;
    const extraObj = parseToml(extraToml) as Record<string, unknown>;
    for (const [k, v] of Object.entries(extraObj)) {
      if (v && typeof v === "object" && !Array.isArray(v) && baseObj[k] && typeof baseObj[k] === "object") {
        baseObj[k] = { ...(baseObj[k] as Record<string, unknown>), ...(v as Record<string, unknown>) };
      } else {
        baseObj[k] = v;
      }
    }
    patchedToml = stringifyToml(baseObj);
  }
  fs.writeFileSync(path.join(rootDir, "config", "config.toml"), patchedToml, "utf8");
  fs.copyFileSync(
    path.join(process.cwd(), "config", "persona", "agent.example.md"),
    path.join(rootDir, "config", "persona", "agent.md"),
  );
  fs.copyFileSync(
    path.join(process.cwd(), "config", "persona", "attention_rules.example.md"),
    path.join(rootDir, "config", "persona", "attention_rules.md"),
  );

  const configMgr = new ConfigManager(rootDir, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(rootDir, "data", "runtime.sqlite"));
  return {
    rootDir,
    configMgr,
    db,
    cleanup: () => {
      try {
        configMgr.stopWatch();
        db.close();
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // ignore Windows temp cleanup error
      }
    },
  };
}

function makeStoredMsg(id: number, groupId: string, tsMs: number, text: string, senderId = "30001"): StoredMessage {
  return {
    id,
    scope_key: `group:${groupId}`,
    platform_msg_id: `p_${id}`,
    sender_id: senderId,
    sender_name: `群友_${senderId}`,
    is_bot: 0,
    is_self: 0,
    raw_text: text,
    rendered_text: text,
    media_json: "[]",
    is_recalled: 0,
    distilled: 0,
    ts_ms: tsMs,
  };
}

test("v2.10.0-1: Local4BGate block-stepped history window & prefix-stable prompt layout + TurnQueue quoted-message budget", async (t) => {
  const ws = createTempWorkspace();
  t.after(ws.cleanup);

  // 1) selectPrefixStableGateHistory keeps exact anchor from 8..12 rows, then steps cleanly at 13
  const baseTs = 1_800_000_000_000;
  const allRows = Array.from({ length: 15 }, (_, idx) =>
    makeStoredMsg(idx + 1, "200000001", baseTs + idx * 10_000, `历史消息#${idx + 1}`),
  );

  const s1 = selectPrefixStableGateHistory(allRows.slice(0, 9), undefined, { keepMin: 8, maxWindow: 12 });
  assert.equal(s1.slice[0]?.id, 2); // 9 > 8 => starts at last 8 (id=2..9)
  assert.equal(s1.nextAnchorId, 2);

  const s2 = selectPrefixStableGateHistory(allRows.slice(0, 12), s1.nextAnchorId, { keepMin: 8, maxWindow: 12 });
  assert.equal(s2.slice[0]?.id, 2, "Must retain anchor id=2 across consecutive turns up to maxWindow=12");
  assert.equal(s2.slice.length, 11); // id=2..12

  const s3 = selectPrefixStableGateHistory(allRows.slice(0, 13), s2.nextAnchorId, { keepMin: 8, maxWindow: 12 });
  assert.equal(s3.slice[0]?.id, 2, "id=2..13 has length 12 <= maxWindow=12, still anchored!");
  assert.equal(s3.slice.length, 12);

  const s4 = selectPrefixStableGateHistory(allRows.slice(0, 14), s3.nextAnchorId, { keepMin: 8, maxWindow: 12 });
  assert.equal(s4.slice[0]?.id, 7, "Exceeding maxWindow=12 must block-step anchor forward to keepMin=8 (id=7..14)");
  assert.equal(s4.slice.length, 8);

  // 2) Consecutive Gate4B evaluations share 100% byte-identical leading prompt prefix across turns
  const capturedPrompts: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    capturedPrompts.push(JSON.parse(String(init.body)).prompt as string);
    return Response.json({
      content: JSON.stringify({ action: "ignore", confidence: 0.92, reason: "水群", summary: "讨论晚餐" }),
    });
  });

  const gate = new Local4BGate(ws.configMgr, path.join(ws.rootDir, "state"));
  await gate.evaluateGroupBatch({
    groupId: "200000001",
    mode: "hot",
    recentContext: allRows.slice(0, 8),
    newBatch: [allRows[8]!],
    recentMsgCountInWindow: 9,
    quotaMode: "normal",
    lastBotReplyMs: baseTs + 20_000,
    nowMs: baseTs + 95_000,
  });

  // 23 seconds later, row 9 moved into recentContext and row 10 is the new unread
  await gate.evaluateGroupBatch({
    groupId: "200000001",
    mode: "hot",
    recentContext: allRows.slice(0, 9),
    newBatch: [allRows[9]!],
    recentMsgCountInWindow: 10,
    quotaMode: "normal",
    lastBotReplyMs: baseTs + 20_000,
    nowMs: baseTs + 118_000,
  });

  assert.equal(capturedPrompts.length, 2);
  const sep = "\n--- 以上为历史背景 / 以下为新增未读 ---\n";
  const prefix1 = capturedPrompts[0]!.split(sep)[0]!;
  const prefix2 = capturedPrompts[1]!.split(sep)[0]!;
  assert.ok(
    prefix2.startsWith(prefix1),
    "Turn 2 prompt prefix up through Turn 1's 8 historical messages must be 100% byte-identical for KV cache reuse",
  );

  // 3) Differential historical message budget: unquoted long row is folded while rescuing trailing media_id; quoted row gets full 1600-char budget
  const longTextWithTrailingMedia =
    "这是一段早先展开的超长合并转发记录。".repeat(35) + " 附图: [图片 media_id=img_rescued_777]";
  const foldedUnquoted = compactHistoricalTurnMessageBody(longTextWithTrailingMedia, {
    isQuoted: false,
    unquotedBudget: 240,
    quotedBudget: 1600,
  });
  assert.match(foldedUnquoted, /\[历史长文已折叠\]/);
  assert.match(foldedUnquoted, /media_id=img_rescued_777/, "Folded unquoted message must rescue trailing media_id");

  const expandedQuoted = compactHistoricalTurnMessageBody(longTextWithTrailingMedia, {
    isQuoted: true,
    unquotedBudget: 240,
    quotedBudget: 1600,
  });
  assert.equal(expandedQuoted, longTextWithTrailingMedia, "Quoted historical message must retain full expanded text");

  const recentForQuote: StoredMessage[] = [
    { ...makeStoredMsg(1, "200000001", baseTs, longTextWithTrailingMedia), platform_msg_id: "old_100" },
    {
      ...makeStoredMsg(2, "200000001", baseTs + 5000, "[回复 msg_id=old_100] 请问这段转发最后那张图是什么意思？"),
      platform_msg_id: "fresh_200",
      media_json: JSON.stringify(["reply:old_100"]),
    },
  ];
  const extracted = extractQuotedMessageIdsFromTurn(
    recentForQuote,
    new Set(["fresh_200"]),
    new Set(["fresh_200"]),
  );
  assert.equal(extracted.has("old_100"), true);
});

test("v2.10.0-2: Per-group & global ToolPolicy enforces capability visibility and runtime guard across MCP, PreToolGuard & Codex", async (t) => {
  const ws = createTempWorkspace(`
[tools_policy]
disabled = [ "poke" ]

[tools_policy.by_group."200000001"]
deny = [ "draw", "browser_game", "music" ]
`);
  t.after(ws.cleanup);

  const cfg = ws.configMgr.snapshot.config;
  // Default tts.enabled=false -> qq_send_voice hidden everywhere
  assert.equal(evaluateToolPolicy(cfg, "group:200000002", "qq_send_voice").allowed, false);
  // Global disabled=["poke"] -> qq_poke blocked in all groups & private
  assert.equal(evaluateToolPolicy(cfg, "group:200000002", "qq_poke").allowed, false);
  assert.equal(evaluateToolPolicy(cfg, "private:30001", "qq_poke").allowed, false);

  const mockOnebot = {
    sendGroupSegments: async () => ({ ok: true, messageId: "1" }),
    sendPrivateSegments: async () => ({ ok: true, messageId: "1" }),
    getGroupMemberMap: async () => new Map(),
  } as unknown as OneBotClient;
  const mediaResolver = new MediaResolver({
    configMgr: ws.configMgr,
    db: ws.db,
    agentHomeDir: path.join(ws.rootDir, "agent-home"),
  });
  const qqMcp = new QqMcpService({
    configMgr: ws.configMgr,
    db: ws.db,
    onebot: mockOnebot,
    mediaResolver,
    stickersDir: path.join(ws.rootDir, "stickers"),
  });
  const router = new DaemonMcpRouter({
    qqMcp,
    memoryMcp: new MemoryMcpService(
      path.join(ws.rootDir, "memory"),
      ws.configMgr.snapshot.config.bot.owner_qq,
      path.join(ws.rootDir, "data", "memory_index.sqlite"),
    ),
    lifeMcp: new LifeMcpService(ws.db, new Local4BGate(ws.configMgr, path.join(ws.rootDir, "state"))),
  });

  const g1Tools = router.getTools("group:200000001").map((x) => x.name);
  const g2Tools = router.getTools("group:200000002").map((x) => x.name);
  assert.equal(g1Tools.includes("qq_draw_fallback"), false);
  assert.equal(g1Tools.includes("qq_browser_game"), false);
  assert.equal(g1Tools.includes("qq_search_music"), false);
  assert.equal(g1Tools.includes("qq_send_image"), true, "qq_send_image stays available for sandbox plots");
  assert.equal(g1Tools.includes("sandbox_run_script"), true);
  assert.equal(g2Tools.includes("qq_draw_fallback"), true);
  assert.equal(g2Tools.includes("qq_search_music"), true);
  assert.equal(g2Tools.includes("qq_poke"), false);

  // Codex scoped catalog also respects per-group ToolPolicy
  const codexG1 = getCodexTools(router, "group:200000001").map((x) => x.name);
  assert.equal(codexG1.includes("qq_draw_fallback"), false);
  assert.equal(codexG1.includes("qq_send_message"), true);

  // PreToolGuard blocks built-in generate_image & browser_subagent in group:200000001
  const guard = new PreToolGuard(path.join(ws.rootDir, "agent-home"));
  const turnG1: ActiveTurnAuth = {
    scopeKey: "group:200000001",
    turnId: "t_g1",
    procGen: "pg1",
    conversationId: "conv12345678",
    isGroup: true,
    triggerMsgId: "101",
    triggerSenderId: "30001",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
  };
  const denyDrawBuiltin = guard.evaluate(
    turnG1,
    { conversationId: "conv12345678", toolCall: { name: "generate_image", args: { Prompt: "cat" } } },
    cfg,
  );
  assert.equal(denyDrawBuiltin.decision, "deny");
  assert.match(denyDrawBuiltin.reason ?? "", /本群工具策略拦截/);

  const denyBrowserSub = guard.evaluate(
    turnG1,
    {
      conversationId: "conv12345678",
      toolCall: { name: "invoke_subagent", args: { TypeName: "browser", Prompt: "play" } },
    },
    cfg,
  );
  assert.equal(denyBrowserSub.decision, "deny");
  assert.match(denyBrowserSub.reason ?? "", /本群工具策略拦截/);

  const denyDispatch = await router.dispatchToolCall(turnG1, "qq_draw_fallback", { prompt: "dragon" });
  assert.equal(denyDispatch.isError, true);
  assert.match(denyDispatch.text, /本群工具策略拦截/);
});

test("v2.10.0-3: Bounded-cursor message keyword search & batch-bounded (LIMIT 256) distilled-only retention pruning", (t) => {
  const ws = createTempWorkspace();
  t.after(ws.cleanup);

  const nowMs = 1_800_500_000_000;
  const oldTs = nowMs - 45 * 86_400_000; // 45 days ago
  const freshTs = nowMs - 2 * 86_400_000; // 2 days ago

  // Insert 300 old distilled messages, 25 old UNDISTILLED messages, and 30 fresh messages
  for (let i = 1; i <= 300; i++) {
    ws.db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: `old_dist_${i}`,
      sender_id: "30001",
      sender_name: "老群友",
      is_bot: 0,
      is_self: 0,
      raw_text: i === 42 ? "那台机器装的是 4090显卡 跑本地推理" : `早先已蒸馏闲聊 #${i}`,
      rendered_text: i === 42 ? "那台机器装的是 4090显卡 跑本地推理" : `早先已蒸馏闲聊 #${i}`,
      media_json: "[]",
      ts_ms: oldTs + i * 1000,
    });
  }
  ws.db.markMessagesDistilled("group:200000001", 300);

  for (let i = 1; i <= 25; i++) {
    ws.db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: `old_undist_${i}`,
      sender_id: "30002",
      sender_name: "未蒸馏群友",
      is_bot: 0,
      is_self: 0,
      raw_text: `尚未蒸馏的重要对话 #${i}`,
      rendered_text: `尚未蒸馏的重要对话 #${i}`,
      media_json: "[]",
      ts_ms: oldTs + 500_000 + i * 1000,
    });
  }

  for (let i = 1; i <= 30; i++) {
    ws.db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: `fresh_${i}`,
      sender_id: "30003",
      sender_name: "活跃群友",
      is_bot: 0,
      is_self: 0,
      raw_text: `最近两天聊天 #${i}`,
      rendered_text: `最近两天聊天 #${i}`,
      media_json: "[]",
      ts_ms: freshTs + i * 1000,
    });
  }

  // 1) Bounded-cursor search with small scanWindow=80:
  // Newest 80 rows contain 0 matches for "4090显卡", yet cursor must report hasMore=true and walk back cleanly until row #42 is found!
  let cursor = 0;
  let pages = 0;
  const foundMatches: Array<Record<string, unknown>> = [];
  while (pages < 10) {
    pages += 1;
    const res = ws.db.searchScopeMessagesBounded({
      scopeKey: "group:200000001",
      query: "4090显卡",
      beforeId: cursor,
      limit: 20,
      scanWindow: 80,
    });
    foundMatches.push(...res.rows);
    if (!res.hasMore) break;
    assert.ok(res.nextBeforeId > 0);
    cursor = res.nextBeforeId;
  }
  assert.equal(foundMatches.length, 1, "Bounded-cursor search must find the exact match across empty intermediate windows without skipping");
  assert.equal(foundMatches[0]?.platform_msg_id, "old_dist_42");
  assert.ok(pages >= 4, "Should traverse multiple bounded 80-row windows");

  // 2) Retention days = 0 does nothing
  assert.deepEqual(ws.db.pruneExpiredMessagesStep(0, nowMs, 256), { deleted: 0, hasMore: false });

  // 3) Retention days = 30 prunes ONLY distilled old rows in 256-row micro-batches!
  const step1 = ws.db.pruneExpiredMessagesStep(30, nowMs, 256);
  assert.deepEqual(step1, { deleted: 256, hasMore: true });

  const step2 = ws.db.pruneExpiredMessagesStep(30, nowMs, 256);
  assert.deepEqual(step2, { deleted: 44, hasMore: false });

  // Verify ALL 25 old UNDISTILLED rows and ALL 30 fresh rows remain intact!
  const remainingCount = Number(
    (ws.db.db.prepare(`SELECT COUNT(*) AS cnt FROM messages`).get() as { cnt: number }).cnt,
  );
  assert.equal(remainingCount, 55);
  const undistilledRemaining = Number(
    (
      ws.db.db
        .prepare(`SELECT COUNT(*) AS cnt FROM messages WHERE platform_msg_id LIKE 'old_undist_%'`)
        .get() as { cnt: number }
    ).cnt,
  );
  assert.equal(undistilledRemaining, 25, "Undistilled messages must NEVER be pruned before distillation");
});

test("v2.10.0-4: Plug-in qq_send_voice synthesizes WAV bubble, guards false plugin excuses, and seamlessly falls back to text when TTS is offline", async (t) => {
  let ttsShouldFail = false;
  const ttsServer = http.createServer((req, res) => {
    if (req.method === "POST" && req.url === "/v1/audio/speech") {
      if (ttsShouldFail) {
        res.writeHead(503, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "TTS worker offline" }));
        return;
      }
      const wav = makeMinimalWavBuffer(128);
      res.writeHead(200, {
        "Content-Type": "audio/wav",
        "Content-Length": String(wav.length),
      });
      res.end(wav);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => ttsServer.listen(0, "127.0.0.1", resolve));
  t.after(() => ttsServer.close());
  const ttsPort = (ttsServer.address() as { port: number }).port;

  const ws = createTempWorkspace(`
[tts]
enabled = true
provider = "qwen3_tts"
api_url = "http://127.0.0.1:${ttsPort}/v1/audio/speech"
model = "qwen3-tts"
voice = "neon_dragon"
response_format = "wav"
timeout_ms = 10000
max_chars = 120
group_cooldown_sec = 0
`);
  t.after(ws.cleanup);

  assert.equal(detectValidAudioBufferExt(makeMinimalWavBuffer(32)), "wav");
  assert.equal(detectValidAudioBufferExt(Buffer.from("<html>error</html>")), null);

  assert.equal(hasFalseVoicePluginExcuse("我现在还没安装语音插件，没法开口说话哦"), true);
  assert.equal(hasFalseVoicePluginExcuse("需要先接入 Sound 插件才能发语音条"), true);
  assert.equal(hasFalseVoicePluginExcuse("刚喝完冰水嗓子有点凉，这会儿先不开口说话啦"), false);
  assert.equal(hasFalseVoicePluginExcuse("你那边的语音插件是不是没装好？"), false);

  const sentPayloads: OneBotSegment[][] = [];
  let rejectRecordOnce = false;
  const mockOnebot = {
    sendGroupSegments: async (_gid: string, segs: OneBotSegment[]) => {
      if (rejectRecordOnce && segs.some((s) => s.type === "record")) {
        rejectRecordOnce = false;
        return { ok: false, messageId: "", error: "unsupported record format", definitiveReject: true };
      }
      sentPayloads.push(segs);
      return { ok: true, messageId: `ob_${sentPayloads.length}` };
    },
    sendPrivateSegments: async (_uid: string, segs: OneBotSegment[]) => {
      sentPayloads.push(segs);
      return { ok: true, messageId: `ob_${sentPayloads.length}` };
    },
    getGroupMemberMap: async () => new Map(),
  } as unknown as OneBotClient;

  const qqMcp = new QqMcpService({
    configMgr: ws.configMgr,
    db: ws.db,
    onebot: mockOnebot,
    mediaResolver: new MediaResolver({
      configMgr: ws.configMgr,
      db: ws.db,
      agentHomeDir: path.join(ws.rootDir, "agent-home"),
    }),
    stickersDir: path.join(ws.rootDir, "stickers"),
    voiceSynthesizer: new VoiceSynthesizer(path.join(ws.rootDir, "data", "tts_cache")),
  });

  const router = new DaemonMcpRouter({
    qqMcp,
    memoryMcp: new MemoryMcpService(
      path.join(ws.rootDir, "memory"),
      ws.configMgr.snapshot.config.bot.owner_qq,
      path.join(ws.rootDir, "data", "memory_index.sqlite"),
    ),
    lifeMcp: new LifeMcpService(ws.db, new Local4BGate(ws.configMgr, path.join(ws.rootDir, "state"))),
  });

  // Because tts.enabled=true, qq_send_voice IS exposed in getTools()
  assert.equal(
    router.getTools("group:200000001").some((x) => x.name === "qq_send_voice"),
    true,
  );

  const makeTurn = (turnId: string): ActiveTurnAuth => ({
    scopeKey: "group:200000001",
    turnId,
    procGen: `pg_${turnId}`,
    conversationId: "conv_voice_test",
    isGroup: true,
    triggerMsgId: "9001",
    triggerSenderId: "30001",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
  });

  // 1) False plugin excuse in qq_send_message is intercepted when tts.enabled=true
  const falseExcuseTurn = makeTurn("turn_excuse");
  const blockedExcuse = await qqMcp.sendMessage(falseExcuseTurn, {
    text: "不好意思啦，我这边还没安装 Sound 插件，暂时发不了语音条！",
  });
  assert.equal(blockedExcuse.ok, false);
  assert.match(blockedExcuse.text, /出站防幻觉纠偏/);
  assert.equal(sentPayloads.length, 0);

  // 2) Normal voice synthesis succeeds and sends OneBot record segment
  const voiceTurn = makeTurn("turn_voice_ok");
  const okVoice = await qqMcp.sendVoice(voiceTurn, {
    text: "晚上好，来试试本机合成的语音气泡清不清楚！",
  });
  assert.equal(okVoice.ok, true);
  assert.match(okVoice.text, /已发送 QQ 原生语音气泡/);
  assert.equal(sentPayloads.length, 1);
  assert.equal(sentPayloads[0]?.[0]?.type, "record");
  const storedSelf = ws.db.getRecentMessages("group:200000001", 5);
  assert.equal(storedSelf.at(-1)?.rendered_text, "[语音回复] 晚上好，来试试本机合成的语音气泡清不清楚！");

  // 3) When TTS server is offline (HTTP 503), qq_send_voice seamlessly falls back to text bubble!
  ttsShouldFail = true;
  const fallbackTurn = makeTurn("turn_voice_fb1");
  const fbRes = await qqMcp.sendVoice(fallbackTurn, {
    text: "语音服务刚好在休息，我直接打字回你啦。",
  });
  assert.equal(fbRes.ok, true);
  assert.match(fbRes.text, /无缝降级为文字气泡送达/);
  assert.equal(sentPayloads.length, 2);
  assert.equal(sentPayloads[1]?.some((s) => s.type === "text"), true);
  assert.equal(fallbackTurn.outboundBubbles, 1);

  // 4) When TTS succeeds but OneBot definitively rejects record format, seamlessly falls back to text bubble!
  ttsShouldFail = false;
  rejectRecordOnce = true;
  const rejectTurn = makeTurn("turn_voice_fb2");
  const fbRes2 = await qqMcp.sendVoice(rejectTurn, {
    text: "音频格式被拒时也会自动转成文字发出来。",
  });
  assert.equal(fbRes2.ok, true);
  assert.match(fbRes2.text, /无缝降级为文字气泡送达/);
  assert.equal(sentPayloads.length, 3);
  assert.equal(sentPayloads[2]?.some((s) => s.type === "text"), true);
});
