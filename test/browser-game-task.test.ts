import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import {
  BrowserTaskManager,
  validatePublicGameUrl,
  type BrowserWorkerHandle,
} from "../src/browser/browser-task-manager.ts";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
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

function makeTinyPngBuffer(r = 40, g = 160, b = 240): Buffer {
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
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0);
  ihdr.writeUInt32BE(2, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rawRows = Buffer.from([0, r, g, b, r, g, b, 0, r, g, b, r, g, b]);
  const idat = zlib.deflateSync(rawRows);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000002",
    turnId: "turn_bgame_1",
    procGen: "pg_bgame_1",
    conversationId: "conv_bgame_12345678",
    isGroup: true,
    triggerMsgId: "70001",
    triggerSenderId: "22334455",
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

test("1. validatePublicGameUrl & PreToolGuard enforce SSRF block and least-privilege background browser worker sandbox", () => {
  assert.equal(validatePublicGameUrl("https://cardgames.io/uno/").ok, true);
  assert.equal(validatePublicGameUrl("https://play2048.co").ok, true);

  for (const unsafe of [
    "http://127.0.0.1:18790/health",
    "http://localhost:3003/send_group_msg",
    "http://192.168.1.10/admin",
    "http://10.0.0.1/",
    "http://172.20.0.2/",
    "http://[::1]:8080/",
    "file:///C:/Windows/win.ini",
    "javascript:alert(1)",
    "https://admin:secret@example.com/game",
    "https://example.com:18790/",
  ]) {
    assert.equal(validatePublicGameUrl(unsafe).ok, false, `Expected unsafe URL blocked: ${unsafe}`);
  }

  const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
  const guard = new PreToolGuard(path.join(PROJECT_ROOT, "agent-home"));
  const bgTurn = makeTurn({
    isBrowserBackgroundWorker: true,
    procGen: "bgpg_test_1",
  });

  // Background worker CAN invoke browser subagent and send_message to it
  assert.equal(
    guard.evaluate(
      bgTurn,
      { toolCall: { name: "invoke_subagent", args: { TypeName: "browser" } } },
      cfgMgr.snapshot.config,
    ).decision,
    "allow",
  );
  assert.equal(
    guard.evaluate(
      bgTurn,
      { toolCall: { name: "send_message", args: { Recipient: "sub_1", Message: "play card" } } },
      cfgMgr.snapshot.config,
    ).decision,
    "allow",
  );

  // Background worker CANNOT invoke non-browser subagents, MCP tools, search_web, generate_image, or shell
  for (const blockedCall of [
    { name: "invoke_subagent", args: { TypeName: "self" } },
    { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "qq_send_message" } },
    { name: "qq_send_message", args: { text: "hi" } },
    { name: "generate_image", args: { Prompt: "dragon" } },
    { name: "search_web", args: { query: "test" } },
    { name: "run_command", args: { CommandLine: "whoami" } },
  ]) {
    assert.equal(
      guard.evaluate(bgTurn, { toolCall: blockedCall }, cfgMgr.snapshot.config).decision,
      "deny",
      `Expected ${blockedCall.name} denied in background browser worker`,
    );
  }
});

test("2. Non-blocking background browser game: main chat stays responsive while playing, co-op multi-round card moves keep tab alive, screenshots deliver with quote, and cooldown/owner rules hold", async () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const rawPersona = fs.readFileSync(personaPath, "utf8");
  const fm = rawPersona.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const body = rawPersona.slice(fm[0].length).trim();
  assert.ok([...body].length < 2000, `persona body must stay < 2000 chars, got ${[...body].length}`);
  assert.equal((rawPersona.match(/呀/g) ?? []).length, 0);
  assert.ok(body.includes("qq_browser_game"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-bgame-e2e-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");
    const genRoot = path.join(tmp, "generated");
    const fakeBrainRoot = path.join(tmp, "fake-brain");
    fs.mkdirSync(fakeBrainRoot, { recursive: true });

    const sentGroupMsgs: Array<{ gid: string; segments: OneBotSegment[] }> = [];
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendGroupSegments = async (gid: string, segments: OneBotSegment[]) => {
      sentGroupMsgs.push({ gid, segments });
      return { ok: true, messageId: `gmsg_${sentGroupMsgs.length}` };
    };

    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      drawingMgr,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    // Mock main conversation AgentDriver: replies immediately to normal chats, and sends caption+screenshot on browser callbacks!
    const executedMainPrompts: string[] = [];
    const mockMainDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(_scopeKey: string, promptText: string, turnAuth: ActiveTurnAuth): Promise<TurnExecutionResult> {
        executedMainPrompts.push(promptText);
        if (promptText.includes("【后台网页游戏分身回传战报】")) {
          const shotMatch = promptText.match(/最新网页实况截图已就绪：([^\r\n]+)/);
          if (shotMatch?.[1]) {
            await router.dispatchToolCall(turnAuth, "qq_send_image", {
              image_path: shotMatch[1].trim(),
              caption: "牌桌实况来啦！现在轮到咱们出牌，快看看出哪张好！",
            });
          } else {
            await router.dispatchToolCall(turnAuth, "qq_send_message", {
              text: "分身把战况带回来啦！",
            });
          }
        } else {
          await router.dispatchToolCall(turnAuth, "qq_send_message", {
            text: "主对话秒回闲聊，完全没被后台打牌卡住！",
          });
        }
        return {
          conversationId: "main_conv_12345678",
          monologueText: "ok",
          lastStepContextTokens: 1200,
          cumulativeInputTokens: 1200,
          durationMs: 5,
          timedOut: false,
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        return {} as T;
      },
      async invalidateScopeConversation(): Promise<void> {},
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
      configMgr: cfgMgr,
      db,
      driver: mockMainDriver,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, stateDir),
      memoryRoot: memRoot,
    });

    // Controllable mock background browser worker to verify true async non-blocking & same-worker multi-step keepalive
    let spawnedWorkerCount = 0;
    let destroyedReasons: string[] = [];
    const stepResolvers: Array<{
      promptText: string;
      complete: (responseText: string) => void;
    }> = [];

    const browserTasks = new BrowserTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      extraScreenshotRoot: fakeBrainRoot,
      ipcPort: 18790,
      ipcSecret: "test_secret",
      getTargetModel: () => "gemini-4-neon-high",
      groupNewGameCooldownMs: 180_000,
      workerFactory: ({ procGen }): BrowserWorkerHandle => {
        spawnedWorkerCount += 1;
        const workerConvId = `bgworker_conv_${spawnedWorkerCount}_abcd`;
        return {
          procGen,
          getConversationId: () => workerConvId,
          runStep: (promptText: string) =>
            new Promise((resolve) => {
              stepResolvers.push({
                promptText,
                complete: (responseText: string) =>
                  resolve({
                    conversationId: workerConvId,
                    responseText,
                    durationMs: 120,
                    timedOut: false,
                  }),
              });
            }),
          destroy: (reason: string) => {
            destroyedReasons.push(reason);
          },
        };
      },
    });

    qqMcp.setBrowserTaskManager(browserTasks);
    browserTasks.setStepCompletedHandler((cb) => turnQueue.enqueueBrowserCallback(cb));
    turnQueue.setBrowserCallbackPostTurnHandler(async (cb, turn) => {
      await qqMcp.ensureBrowserCallbackDelivered(cb, turn);
    });

    // Insert Member A's trigger message into DB so quote header & recall checks resolve properly
    db.insertMessage({
      scope_key: "group:200000002",
      platform_msg_id: "70001",
      sender_id: "22334455",
      sender_name: "群友A",
      is_bot: 0,
      is_self: 0,
      raw_text: "@小助手 开一局在线UNO打牌，发完牌截图给我们看",
      rendered_text: "@小助手 开一局在线UNO打牌，发完牌截图给我们看",
      media_json: "[]",
      ts_ms: Date.now(),
    });

    // Step 1: Member A starts the card game -> returns immediately while background step is still running!
    const memberAStartTurn = makeTurn({
      scopeKey: "group:200000002",
      triggerMsgId: "70001",
      triggerSenderId: "22334455",
    });
    const startRes = await router.dispatchToolCall(memberAStartTurn, "qq_browser_game", {
      action: "start",
      game: "在线UNO打牌",
      url: "https://cardgames.io/uno/",
      instruction: "开局发好初始手牌后截图等群友指挥",
    });
    assert.equal(startRes.isError, false, startRes.text);
    assert.equal(spawnedWorkerCount, 1);
    assert.equal(stepResolvers.length, 1);
    assert.equal(browserTasks.getPublicSnapshot().busy, true);

    // WHILE the background browser worker is STILL busy dealing cards:
    // (a) Main conversation answers a normal @ chat in the same group with ZERO blocking!
    const chatWhileBusyTurn = makeTurn({
      scopeKey: "group:200000002",
      turnId: "turn_normal_chat_while_playing",
      triggerMsgId: "70002",
      triggerSenderId: "33445566",
    });
    await mockMainDriver.executeTurn("group:200000002", "普通群聊提问", chatWhileBusyTurn);
    assert.equal(sentGroupMsgs.length, 1);
    assert.ok(
      JSON.stringify(sentGroupMsgs[0]!.segments).includes("主对话秒回闲聊"),
      "Main chat must not block while background browser plays",
    );

    // (b) Another group member trying to hijack/overwrite the running game with action='start' -> DENIED!
    const hijackTurn = makeTurn({
      scopeKey: "group:200000002",
      triggerMsgId: "70003",
      triggerSenderId: "44556677",
    });
    const hijackRes = await router.dispatchToolCall(hijackTurn, "qq_browser_game", {
      action: "start",
      game: "网页扫雷",
    });
    assert.equal(hijackRes.isError, true);
    assert.ok(hijackRes.text.includes("防顶号保护"));

    // (c) Another group trying to start a second concurrent browser worker -> DENIED (concurrency = 1)!
    const otherGrpTurn = makeTurn({
      scopeKey: "group:200000001",
      triggerMsgId: "80001",
      triggerSenderId: "55667788",
    });
    const otherGrpStart = await router.dispatchToolCall(otherGrpTurn, "qq_browser_game", {
      action: "start",
      game: "2048",
    });
    assert.equal(otherGrpStart.isError, true);

    // Now finish Step 1 in the background worker with a real PNG screenshot in fakeBrainRoot!
    const convEvDir = path.join(fakeBrainRoot, "bgworker_conv_1_abcd", "browser_evidence");
    fs.mkdirSync(convEvDir, { recursive: true });
    const step1Shot = path.join(convEvDir, "final_step_4.png");
    fs.writeFileSync(step1Shot, makeTinyPngBuffer(30, 180, 90));

    stepResolvers[0]!.complete(
      `已打开 UNO 牌桌并发好 7 张手牌：红+2、红7、蓝反转、黄5、绿9、变色牌。顶牌是红3！\n[SCREENSHOT_PATH: ${step1Shot}]\n[GAME_STATUS: WAITING_INPUT]`,
    );

    // Wait deterministically for async callback turn to drain on TurnQueue
    const deadline1 = Date.now() + 3000;
    while (sentGroupMsgs.length < 2 && Date.now() < deadline1) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // Verify main conversation delivered quoted bubble + live screenshot, AND browser tab stays alive!
    assert.equal(sentGroupMsgs.length, 2);
    const cb1Segs = sentGroupMsgs[1]!.segments;
    assert.ok(cb1Segs.some((s) => s.type === "reply" && s.data.id === "70001"), "Must quote Member A's msg 70001");
    assert.ok(cb1Segs.some((s) => s.type === "image"), "Must include live game screenshot");
    assert.equal(browserTasks.getPublicSnapshot().active, true, "Card match tab must remain alive!");
    assert.equal(browserTasks.getPublicSnapshot().busy, false);

    // Step 2: Co-op play! Group Member B (different user in same group!) plays a card on the SAME tab with 0 cooldown!
    db.insertMessage({
      scope_key: "group:200000002",
      platform_msg_id: "70005",
      sender_id: "33445566",
      sender_name: "群友B",
      is_bot: 0,
      is_self: 0,
      raw_text: "@小助手 打出红+2，接着把这局赢下来！",
      rendered_text: "@小助手 打出红+2，接着把这局赢下来！",
      media_json: "[]",
      ts_ms: Date.now(),
    });
    const memberBActTurn = makeTurn({
      scopeKey: "group:200000002",
      turnId: "turn_bgame_act2",
      triggerMsgId: "70005",
      triggerSenderId: "33445566",
    });
    const actRes = await router.dispatchToolCall(memberBActTurn, "qq_browser_game", {
      action: "act",
      instruction: "打出红+2，接着自动打完剩下几张牌！",
    });
    assert.equal(actRes.isError, false, actRes.text);
    assert.equal(spawnedWorkerCount, 1, "Must reuse the exact same warm browser worker process!");
    assert.equal(stepResolvers.length, 2);

    const step2Shot = path.join(convEvDir, "final_step_11.png");
    fs.writeFileSync(step2Shot, makeTinyPngBuffer(240, 180, 40));
    stepResolvers[1]!.complete(
      `成功打出红+2压制对手，随后连出变色牌清空手牌拿下第一名获胜啦！\n[SCREENSHOT_PATH: ${step2Shot}]\n[GAME_STATUS: FINISHED]`,
    );

    const deadline2 = Date.now() + 3000;
    while (sentGroupMsgs.length < 3 && Date.now() < deadline2) {
      await new Promise((r) => setTimeout(r, 20));
    }

    // Match finished -> screenshot delivered quoting Member B (70005), background worker cleanly closed!
    assert.equal(sentGroupMsgs.length, 3);
    const cb2Segs = sentGroupMsgs[2]!.segments;
    assert.ok(cb2Segs.some((s) => s.type === "reply" && s.data.id === "70005"));
    assert.ok(cb2Segs.some((s) => s.type === "image"));
    assert.equal(browserTasks.getPublicSnapshot().active, false);
    assert.ok(destroyedReasons.includes("step_finished"));

    // Post-game 3-minute cooldown applies to ordinary group members starting a new game, while Owner (100000001) is exempt!
    const immediateNewByMember = await router.dispatchToolCall(memberAStartTurn, "qq_browser_game", {
      action: "start",
      game: "2048",
    });
    assert.equal(immediateNewByMember.isError, true);
    assert.ok(immediateNewByMember.text.includes("冷却中"));

    const ownerInGroupTurn = makeTurn({
      scopeKey: "group:200000002",
      turnId: "turn_owner_new",
      triggerMsgId: "70009",
      triggerSenderId: cfgMgr.snapshot.config.bot.owner_qq,
    });
    const ownerNewRes = await router.dispatchToolCall(ownerInGroupTurn, "qq_browser_game", {
      action: "start",
      game: "2048",
      url: "https://play2048.co",
    });
    assert.equal(ownerNewRes.isError, false, ownerNewRes.text);
    assert.equal(spawnedWorkerCount, 2);

    await browserTasks.shutdown();
    void genRoot;
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
