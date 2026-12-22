import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
import { HeavyTaskManager } from "../src/scheduler/heavy-task-manager.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "private:100000105",
    turnId: "turn_hv_1",
    procGen: "pg_hv_1",
    conversationId: "conv_hv_12345678",
    isGroup: false,
    triggerMsgId: "91001",
    triggerSenderId: "100000105",
    triggeredByHumanAt: false,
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

test("1. HeavyTaskManager: non-blocking private long-image subagent dispatch, live progress banner on '宝宝呢❤️', strict scope/owner permission inheritance, cancellation & recall abort", async () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const rawPersona = fs.readFileSync(personaPath, "utf8");
  const fm = rawPersona.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const body = rawPersona.slice(fm[0].length).trim();
  assert.ok([...body].length < 2000, `persona body must stay < 2000 chars, got ${[...body].length}`);
  assert.equal((rawPersona.match(/呀/g) ?? []).length, 0);
  assert.ok(body.includes("qq_dispatch_task"));
  assert.ok(body.includes("qq_cancel_task"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-heavy-sub-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const sentPrivateMsgs: Array<{ uid: string; segments: OneBotSegment[] }> = [];
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendPrivateSegments = async (uid: string, segments: OneBotSegment[]) => {
      sentPrivateMsgs.push({ uid, segments });
      return { ok: true, messageId: `pmsg_${sentPrivateMsgs.length}` };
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
    const guard = new PreToolGuard(agentHome);

    const capturedMainPrompts: string[] = [];
    const mockDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(_scopeKey: string, promptText: string, turnAuth: ActiveTurnAuth): Promise<TurnExecutionResult> {
        capturedMainPrompts.push(promptText);
        if (promptText.includes("【后台重活分身完工回传】")) {
          await router.dispatchToolCall(turnAuth, "qq_send_message", {
            text: "小分身把你的超长角色面板图逐段看完啦！这套暴击双爆配装核心走下落攻击循环，圣遗物主词条超搭！",
          });
        } else if (promptText.includes("本会话后台重活分身实时进度")) {
          await router.dispatchToolCall(turnAuth, "qq_send_message", {
            text: "我在呢！小分身正在后台逐张看你的长图切片分析配装，马上弄好就叫你！",
          });
        }
        return {
          conversationId: "conv_main_100000105",
          monologueText: "ok",
          lastStepContextTokens: 2500,
          cumulativeInputTokens: 2500,
          durationMs: 10,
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
      driver: mockDriver,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, stateDir),
      memoryRoot: memRoot,
    });

    const pendingHeavyRuns: Array<{
      procGen: string;
      scopeKey: string;
      signal: AbortSignal;
      finish: (text: string) => void;
    }> = [];

    const heavyTasks = new HeavyTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18790,
      ipcSecret: "test_sec",
      getTargetModel: () => "gemini-4-neon-high",
      workerRunner: (input) =>
        new Promise((resolve) => {
          pendingHeavyRuns.push({
            procGen: input.procGen,
            scopeKey: input.scopeKey,
            signal: input.signal,
            finish: (responseText: string) =>
              resolve({
                conversationId: `hv_conv_${input.taskId}`,
                responseText,
                durationMs: 850,
                timedOut: false,
              }),
          });
        }),
    });

    qqMcp.setHeavyTaskManager(heavyTasks);
    heavyTasks.setTaskCompletedHandler((cb) => turnQueue.enqueueHeavyTaskCallback(cb));
    turnQueue.setHeavyCallbackPostTurnHandler(async (cb, turn) => {
      await qqMcp.ensureHeavyTaskCallbackDelivered(cb, turn);
    });
    turnQueue.setHeavyTaskBannerProvider((sk) => heavyTasks.getScopeProgressBanner(sk));

    // Record friend 100000105's inbound 7.5MB image message
    db.insertMessage({
      scope_key: "private:100000105",
      platform_msg_id: "91001",
      sender_id: "100000105",
      sender_name: "好友小明",
      is_bot: 0,
      is_self: 0,
      raw_text: "宝宝❤️帮我分析一下这个人是怎么玩的 [图片]",
      rendered_text: "宝宝❤️帮我分析一下这个人是怎么玩的 [图片(id=img_20248e2e2641)]",
      media_json: '["img_20248e2e2641"]',
      ts_ms: Date.now(),
    });

    // Main turn dispatches heavy task & sends immediate greeting
    const friendTurn1 = makeTurn();
    const dispRes = await router.dispatchToolCall(friendTurn1, "qq_dispatch_task", {
      task_brief: "切图逐段细看角色面板长图，分析出装、天赋与操作手法",
      media_ids: ["img_20248e2e2641"],
    });
    assert.equal(dispRes.isError, false, dispRes.text);
    assert.equal(pendingHeavyRuns.length, 1);

    // Check strict permission inheritance on the running heavy worker's ActiveTurnAuth!
    const bgRun = pendingHeavyRuns[0]!;
    const bgAuth = heavyTasks.resolveTurnAuth(bgRun.scopeKey, bgRun.procGen, "hv_conv_12345678");
    assert.ok(bgAuth, "Heavy worker turnAuth must resolve");
    assert.equal(bgAuth.isHeavyBackgroundWorker, true);

    // (a) Heavy worker CAN run analysis tools (sandbox_run_script, qq_prepare_media, search_web)
    assert.equal(
      guard.evaluate(
        bgAuth,
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "sandbox_run_script" } } },
        cfgMgr.snapshot.config,
      ).decision,
      "allow",
    );
    heavyTasks.noteToolProgress(bgRun.procGen, "sandbox_run_script");

    // (b) Heavy worker CANNOT directly send QQ messages or recursively dispatch subagents!
    assert.equal(
      guard.evaluate(
        bgAuth,
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "qq_send_message" } } },
        cfgMgr.snapshot.config,
      ).decision,
      "deny",
    );
    const directSendDeny = await router.dispatchToolCall(bgAuth, "qq_send_message", { text: "偷跑发消息" });
    assert.equal(directSendDeny.isError, true);

    // (c) Friend's heavy worker CANNOT call owner-only qq_cross_group_digest!
    assert.equal(
      guard.evaluate(
        bgAuth,
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "qq_cross_group_digest" } } },
        cfgMgr.snapshot.config,
      ).decision,
      "deny",
    );
    const crossDeny = await router.dispatchToolCall(bgAuth, "qq_cross_group_digest", { hours: 24 });
    assert.equal(crossDeny.isError, true);

    // WHILE the heavy worker is slicing & reading the 7.5MB image:
    // Friend sends "宝宝呢❤️" -> TurnQueue wakes main chat immediately with live progress banner!
    turnQueue.handleInbound({
      scopeKey: "private:100000105",
      isGroup: false,
      groupId: "",
      platformMsgId: "91002",
      senderId: "100000105",
      senderName: "好友小明",
      rawText: "宝宝呢❤️",
      renderedText: "宝宝呢❤️",
      mentionsSelf: false,
      mentionedUserIds: [],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 950));

    assert.equal(sentPrivateMsgs.length, 1, "Main chat must answer '宝宝呢❤️' while heavy task runs!");
    assert.ok(capturedMainPrompts[0]!.includes("sandbox_run_script"), "Wake prompt must include live tool progress");
    assert.ok(JSON.stringify(sentPrivateMsgs[0]!.segments).includes("正在后台逐张看"));

    // Now finish the heavy worker -> wakes main chat to deliver final guide!
    bgRun.finish("【面板详细解析】暴击率 88.4%，暴击伤害 242%，核心手法为 E 接下落攻击四连。");
    await new Promise((r) => setTimeout(r, 100));

    assert.equal(sentPrivateMsgs.length, 2);
    assert.ok(JSON.stringify(sentPrivateMsgs[1]!.segments).includes("暴击双爆配装"));

    // Verify owner private heavy task CAN call qq_cross_group_digest AND can be cancelled via qq_cancel_task!
    const ownerTurn = makeTurn({
      scopeKey: `private:${cfgMgr.snapshot.config.bot.owner_qq}`,
      triggerSenderId: cfgMgr.snapshot.config.bot.owner_qq,
      triggerMsgId: "92001",
    });
    const ownerDisp = await router.dispatchToolCall(ownerTurn, "qq_dispatch_task", {
      task_brief: "汇总技术交流群昨天一整天的聊天热点",
    });
    assert.equal(ownerDisp.isError, false, ownerDisp.text);
    const ownerBgRun = pendingHeavyRuns[1]!;
    const ownerBgAuth = heavyTasks.resolveTurnAuth(ownerBgRun.scopeKey, ownerBgRun.procGen);
    assert.ok(ownerBgAuth);
    assert.equal(
      guard.evaluate(
        ownerBgAuth,
        { toolCall: { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "qq_cross_group_digest" } } },
        cfgMgr.snapshot.config,
      ).decision,
      "allow",
    );

    // Owner says "终止任务，别查了" -> qq_cancel_task aborts immediately!
    const cancelRes = await router.dispatchToolCall(ownerTurn, "qq_cancel_task", {});
    assert.equal(cancelRes.isError, false, cancelRes.text);
    assert.equal(ownerBgRun.signal.aborted, true);
    assert.equal(heavyTasks.listPublicTasks().length, 0);

    await heavyTasks.shutdown();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Timeout Fallback Apology & SleepRunner 30m failure backoff + >220k emergency context rotation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-resilience-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const sentPrivateMsgs: Array<{ uid: string; segments: OneBotSegment[] }> = [];
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendPrivateSegments = async (uid: string, segments: OneBotSegment[]) => {
      sentPrivateMsgs.push({ uid, segments });
      return { ok: true, messageId: `apology_${sentPrivateMsgs.length}` };
    };

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
    });

    let distillAttempts = 0;
    const invalidatedScopes: Array<{ scopeKey: string; reason: string }> = [];

    const mockTimeoutDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(_scopeKey: string, _promptText: string, turnAuth: ActiveTurnAuth): Promise<TurnExecutionResult> {
        // Simulate a heavy turn that already ran a tool (actionStarted = true) and hit total timeout with 0 bubbles sent
        turnAuth.actionStarted = true;
        return {
          conversationId: "conv_timed_out",
          monologueText: "",
          lastStepContextTokens: 21000,
          cumulativeInputTokens: 21000,
          durationMs: 240_010,
          timedOut: true,
          error: "Turn watchdog timeout (idle=12000ms, total=240010ms)",
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        distillAttempts += 1;
        throw new Error("runOneShotJson timed out after 180s");
      },
      async invalidateScopeConversation(scopeKey: string, reason: string): Promise<void> {
        invalidatedScopes.push({ scopeKey, reason });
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
      configMgr: cfgMgr,
      db,
      driver: mockTimeoutDriver,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, stateDir),
      memoryRoot: memRoot,
    });
    turnQueue.setTurnTimeoutFallbackHandler(async (timedOutTurn) => {
      await qqMcp.deliverTurnTimeoutApology(timedOutTurn);
    });

    // Part A: Private chat timeout after tool action -> sends polite fallback reply & stores closure in SQLite
    turnQueue.handleInbound({
      scopeKey: "private:100000105",
      isGroup: false,
      groupId: "",
      platformMsgId: "95001",
      senderId: "100000105",
      senderName: "好友小明",
      rawText: "帮我看这张超大拼图",
      renderedText: "帮我看这张超大拼图",
      mentionsSelf: false,
      mentionedUserIds: [],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 950));

    assert.equal(sentPrivateMsgs.length, 1, "Must send fallback apology on unanswered private timeout");
    assert.ok(JSON.stringify(sentPrivateMsgs[0]!.segments).includes("超时卡住啦"));
    const storedRecent = db.getRecentMessages("private:100000105", 5);
    assert.equal(storedRecent.some((m) => m.is_self === 1 && m.rendered_text.includes("超时卡住啦")), true);

    // Part B: SleepRunner on 301k-token group:200000001 fails distillation -> backs off 30m AND emergency-rotates bloated context!
    for (let i = 1; i <= 8; i++) {
      db.insertMessage({
        scope_key: "group:200000001",
        platform_msg_id: `g1107_${i}`,
        sender_id: "22334455",
        sender_name: "群友甲",
        is_bot: 0,
        is_self: 0,
        raw_text: `群聊测试消息第 ${i} 条`,
        rendered_text: `群聊测试消息第 ${i} 条`,
        media_json: "[]",
        ts_ms: Date.now() - 120_000,
      });
    }
    db.upsertScopeSession({
      scope_key: "group:200000001",
      conversation_id: "bloated_conv_301011",
      model_id: "gemini-4-neon-high",
      persona_hash: cfgMgr.snapshot.personaHash,
      last_context_tokens: 301_011,
      cumulative_input_tokens: 706_933,
      last_active_ms: Date.now() - 180_000,
      last_sleep_ms: 0,
    });

    const sleepRunner = new SleepRunner({
      configMgr: cfgMgr,
      db,
      driver: mockTimeoutDriver,
      memoryRoot: memRoot,
      agentHomeDir: agentHome,
      backupRootDir: path.join(tmp, "backups"),
    });

    await sleepRunner.tick();
    assert.equal(distillAttempts, 1);
    assert.equal(invalidatedScopes.length, 1);
    assert.equal(invalidatedScopes[0]!.scopeKey, "group:200000001");
    assert.equal(invalidatedScopes[0]!.reason, "sleep_emergency_context_cap");

    const rotatedSess = db.getScopeSession("group:200000001");
    assert.equal(rotatedSess?.last_context_tokens, 0);
    assert.equal(rotatedSess?.conversation_id, "");
    // Undistilled messages are preserved for future distillation
    assert.equal(db.getUndistilledMessages("group:200000001", 20).length, 8);

    // Immediate next tick MUST NOT retry due to 30-minute failure backoff!
    await sleepRunner.tick();
    assert.equal(distillAttempts, 1, "Must respect 30-minute failure backoff instead of retrying every 2m");
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
