import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager, scopeToSafeDir } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager, type LocalDrawRequest, type LocalDrawResult } from "../src/drawing/image-provider.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

function makeTinyPng(): Buffer {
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
    const t = Buffer.from(type, "ascii");
    const l = Buffer.alloc(4);
    l.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([l, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + 16 * 3) * 16, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000002",
    turnId: "turn_ack_1",
    procGen: "pg_ack_1",
    conversationId: "conv_ack_12345678",
    isGroup: true,
    triggerMsgId: "9100006",
    triggerSenderId: "100000104",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    requireUpfrontTaskAck: true,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
    ...overrides,
  };
}

test("1. Upfront task acknowledgment without subagent: blocks silent slow tools, allows 0ms parallel [qq_send_message + task tool], re-attaches quote on text/image result, and exempts ack chars", async () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const rawPersona = fs.readFileSync(personaPath, "utf8");
  const fm = rawPersona.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const body = rawPersona.slice(fm[0].length).trim();
  assert.ok([...body].length < 2000, `persona body must stay < 2000 chars, got ${[...body].length}`);
  assert.equal((rawPersona.match(/呀/g) ?? []).length, 0);
  assert.ok(body.includes("接活先报信"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-upfront-ack-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const cfg = cfgMgr.snapshot.config;
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const sentGroupMsgs: Array<{ gid: string; segments: OneBotSegment[] }> = [];
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendGroupSegments = async (gid: string, segments: OneBotSegment[]) => {
      sentGroupMsgs.push({ gid, segments });
      return { ok: true, messageId: `gmsg_${sentGroupMsgs.length}` };
    };

    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    drawingMgr.hasEnabledGrokCliFallback = () => true;
    drawingMgr.runFallbackChain = async (req: LocalDrawRequest): Promise<LocalDrawResult> => {
      const dir = path.join(drawingMgr.generatedRootDir, scopeToSafeDir(req.scopeKey));
      fs.mkdirSync(dir, { recursive: true });
      const outPath = path.join(dir, `draw_${Date.now()}.png`);
      fs.writeFileSync(outPath, makeTinyPng());
      return { ok: true, savedPath: outPath, provider: "grok_cli_direct", durationMs: 80 };
    };

    const preToolGuard = new PreToolGuard(agentHome, drawingMgr);
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      drawingMgr,
      xSearchRunner: async () => ({
        ok: true,
        summary: "ChatGPT Pro 现行分 Pro 100 ($100/月) 与 Pro 200 ($200/月)。",
        xPostUrls: ["https://x.com/OpenAI/status/1900000000000000001"],
        otherUrls: [],
        searchCount: 1,
        durationMs: 120,
      }),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfg.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    // 放入一张截图供模拟“先看图 (<1s)，看完图准备搜 X 但还没给群友报信”的技术交流群真实场景
    const regImg = mediaResolver.registerInboundMedia("group:200000002", {
      kind: "image",
      url: "https://example.com/gpt63.png",
    });
    const cacheDir = mediaResolver.getScopeCacheDir("group:200000002");
    const cachedImg = path.join(cacheDir, `${regImg.mediaId}.png`);
    fs.writeFileSync(cachedImg, makeTinyPng());
    const existingItem = db.getMediaItem(regImg.mediaId, "group:200000002")!;
    db.upsertMediaItem({
      ...existingItem,
      local_path: cachedImg,
      size_bytes: fs.statSync(cachedImg).size,
    });

    const turn = makeTurn();

    // (a) 快速看图 (qq_prepare_media + read_file) 与读记忆无需先发“收到”拆条
    assert.equal(
      preToolGuard.evaluate(
        turn,
        {
          conversationId: turn.conversationId,
          toolCall: { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "qq_prepare_media", Arguments: { media_id: regImg.mediaId } } },
        },
        cfg,
      ).decision,
      "allow",
    );
    const prep = await router.dispatchToolCall(turn, "qq_prepare_media", { media_id: regImg.mediaId });
    assert.equal(prep.isError, false);
    assert.equal(
      preToolGuard.evaluate(
        turn,
        { conversationId: turn.conversationId, toolCall: { name: "read_file", args: { Path: cachedImg } } },
        cfg,
      ).decision,
      "allow",
    );

    // (b) 看完截图后若没向提问者报信就直接调 search_web 或 qq_search_x -> 立即被守卫温和拦住要求先报信！
    const prematureWeb = preToolGuard.evaluate(
      turn,
      { conversationId: turn.conversationId, toolCall: { name: "search_web", args: { query: "ChatGPT Pro 100x price" } } },
      cfg,
    );
    assert.equal(prematureWeb.decision, "deny");
    assert.ok(prematureWeb.reason?.includes("先报信再干活"));

    const prematureX = await router.dispatchToolCall(turn, "qq_search_x", {
      query: "ChatGPT Pro 100x pricing",
    });
    assert.equal(prematureX.isError, true);
    assert.ok(prematureX.text.includes("先报信再干活"));

    // (c) 同轮并行调用 [qq_send_message, search_web, qq_search_x]：
    // PreToolGuard 先评估 qq_send_message (此时 outboundBubbles 仍为 0，置 taskAckInitiated=true)，紧接着评估 search_web 与 qq_search_x 零延迟直通！
    const preSendAck = preToolGuard.evaluate(
      turn,
      {
        conversationId: turn.conversationId,
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "bot-agy",
            ToolName: "qq_send_message",
            Arguments: { text: "收到！看到图里的套餐啦，我这就去翻下官方最新定价，马上回你！" },
          },
        },
      },
      cfg,
    );
    assert.equal(preSendAck.decision, "allow");
    assert.equal(turn.outboundBubbles, 0, "HTTP send has not completed yet during parallel pre-tool check");

    const parallelSearchWeb = preToolGuard.evaluate(
      turn,
      { conversationId: turn.conversationId, toolCall: { name: "search_web", args: { query: "ChatGPT Pro 100x price" } } },
      cfg,
    );
    assert.equal(parallelSearchWeb.decision, "allow", "parallel search_web must pass immediately after qq_send_message pre-tool");

    // 并发执行 qq_send_message 与 qq_search_x
    const [ackRes, xRes] = await Promise.all([
      router.dispatchToolCall(turn, "qq_send_message", {
        text: "收到！看到图里的套餐啦，我这就去翻下官方最新定价，马上回你！",
      }),
      router.dispatchToolCall(turn, "qq_search_x", {
        query: "ChatGPT Pro 100x pricing",
      }),
    ]);
    assert.equal(ackRes.isError, false, ackRes.text);
    assert.equal(xRes.isError, false, xRes.text);
    assert.equal(sentGroupMsgs.length, 1);
    // 第 1 条接单气泡挂载了原提问引用
    assert.deepEqual(sentGroupMsgs[0]!.segments[0], { type: "reply", data: { id: "9100006" } });

    // (d) 发送最终查证结果（特意构造 690 字长干货：29 + 690 = 719 > 700，验证接单短句最多 60 字豁免生效，且第 2 条成果气泡自动再次挂引用！）
    const detailedAnswer = "刚查清啦！" + "现行套餐分三档定价非常明确，".repeat(48); // 5 + 14*48 = 677 字 (29 + 677 = 706 > 700!)
    assert.ok([...detailedAnswer].length + turn.outboundChars > cfg.limits.group_max_chars);
    const finalAnsRes = await router.dispatchToolCall(turn, "qq_send_message", {
      text: detailedAnswer,
    });
    assert.equal(finalAnsRes.isError, false, `ack char exemption should allow full 677-char answer: ${finalAnsRes.text}`);
    assert.equal(sentGroupMsgs.length, 2);
    assert.deepEqual(
      sentGroupMsgs[1]!.segments[0],
      { type: "reply", data: { id: "9100006" } },
      "final result bubble after slow task tool must re-attach quote so requester gets notified in busy group",
    );

    // (e) 画图任务同理：先报信“收到我去画啦”，再调 qq_draw_fallback 出图时，图片气泡也自动挂载原提问引用！
    const drawTurn = makeTurn({
      turnId: "turn_ack_draw_2",
      triggerMsgId: "880102",
    });
    const blockedDraw = await router.dispatchToolCall(drawTurn, "qq_draw_fallback", {
      prompt: "cute neon dragon wearing scarf",
    });
    assert.equal(blockedDraw.isError, true);
    assert.ok(blockedDraw.text.includes("先报信再干活"));

    const drawAck = await router.dispatchToolCall(drawTurn, "qq_send_message", {
      text: "好嘞，收到画图任务！我这就提笔画一只戴围巾的小助手，稍等喔！",
    });
    assert.equal(drawAck.isError, false);
    const drawOk = await router.dispatchToolCall(drawTurn, "qq_draw_fallback", {
      prompt: "cute neon dragon wearing scarf",
      caption: "戴围巾的暖呼呼小助手画好啦！",
    });
    assert.equal(drawOk.isError, false, drawOk.text);
    assert.equal(sentGroupMsgs.length, 4);
    assert.deepEqual(sentGroupMsgs[2]!.segments[0], { type: "reply", data: { id: "880102" } });
    assert.deepEqual(
      sentGroupMsgs[3]!.segments[0],
      { type: "reply", data: { id: "880102" } },
      "delivered drawing bubble must also re-attach quote to the task requester",
    );
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. TurnQueue enables requireUpfrontTaskAck on P1 direct turns (not P3 cold peeks) and delivers mid-task timeout apology if turn times out after sending upfront ack", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-ack-timeout-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const sentGroupMsgs: Array<{ gid: string; segments: OneBotSegment[] }> = [];
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendGroupSegments = async (gid: string, segments: OneBotSegment[]) => {
      sentGroupMsgs.push({ gid, segments });
      return { ok: true, messageId: `tmsg_${sentGroupMsgs.length}` };
    };

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
    });

    let observedTurnAuth: ActiveTurnAuth | null = null;
    let observedPrompt = "";
    const fakeQuota: QuotaStatus = {
      mode: "normal",
      gemini5h: 0.9,
      geminiWeekly: 0.9,
      gemini5hResetTime: "",
      geminiWeeklyResetTime: "",
      claude5h: 1,
      claudeWeekly: 1,
      activeChatModel: "gemini-4-neon-high",
      resetAlerts: [],
      fetchedAtMs: Date.now(),
    };
    const fakeDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      getCurrentQuota: () => fakeQuota,
      pollQuota: async () => fakeQuota,
      runOneShotJson: async <T>() => ({}) as T,
      invalidateScopeConversation: async () => {},
      onConfigOrPersonaUpdated: () => {},
      shutdown: async () => {},
      executeTurn: async (_scopeKey: string, promptText: string, turnAuth: ActiveTurnAuth): Promise<TurnExecutionResult> => {
        observedTurnAuth = turnAuth;
        observedPrompt = promptText;
        // 模拟主会话先乖乖发了“收到，我这就去查！”，随后启动耗时搜索工具但在出结果前撞上了 90s 超时
        await qqMcp.sendMessage(turnAuth, { text: "收到！我这就去帮你翻一下，稍等喔！" });
        turnAuth.ranForegroundTaskTool = true;
        turnAuth.pendingTaskResultAfterAck = true;
        return {
          conversationId: "conv_mid_timeout",
          monologueText: "",
          durationMs: 90_000,
          timedOut: true,
          error: "单轮执行超时",
          lastStepContextTokens: 1200,
          cumulativeInputTokens: 1200,
        };
      },
    };

    const gate4b = new Local4BGate(cfgMgr, stateDir);
    const turnQueue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: fakeDriver,
      hardGuard: new HardGuard(),
      gate4b,
      memoryRoot: memRoot,
    });
    turnQueue.setTurnTimeoutFallbackHandler(async (timedOutTurn) => {
      await qqMcp.deliverTurnTimeoutApology(timedOutTurn);
    });
    turnQueue.start();

    turnQueue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "991001",
      senderId: "100000105",
      senderName: "阿风",
      rawText: "@小助手 帮我查一下这套超长资料",
      renderedText: "@小助手 帮我查一下这套超长资料",
      mentionsSelf: true,
      mentionedUserIds: [cfgMgr.snapshot.config.bot.self_qq],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: Date.now(),
    });

    const deadline = Date.now() + 8_000;
    while (sentGroupMsgs.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    turnQueue.stop();

    assert.ok(observedTurnAuth);
    assert.equal((observedTurnAuth as ActiveTurnAuth).requireUpfrontTaskAck, true);
    assert.ok(observedPrompt.includes("接活先报信"));
    assert.equal(sentGroupMsgs.length, 2, "must send both upfront ack and mid-task timeout apology without ledger collision");
    assert.deepEqual(sentGroupMsgs[0]!.segments[0], { type: "reply", data: { id: "991001" } });
    assert.deepEqual(sentGroupMsgs[1]!.segments[0], { type: "reply", data: { id: "991001" } });
    const apologyText = String(sentGroupMsgs[1]!.segments[1]?.data?.text ?? "");
    assert.ok(apologyText.includes("跑到一半超时卡住啦"), `unexpected apology text: ${apologyText}`);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
