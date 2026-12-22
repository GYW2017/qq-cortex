import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import {
  HeavyTaskManager,
  type HeavyTaskCallbackPayload,
  type HeavyWorkerRunInput,
  type HeavyWorkerRunOutput,
} from "../src/scheduler/heavy-task-manager.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import type { AgentDriver } from "../src/drivers/types.ts";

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
    scopeKey: "group:200000001",
    turnId: "turn_ledger_1",
    procGen: "pg_ledger_1",
    conversationId: "conv_ledger_12345678",
    isGroup: true,
    triggerMsgId: "9100001",
    triggerSenderId: "100000103",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    hasHeavyTaskManager: true,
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

test("Heavy task SQLite ledger, mid-callback restart interruption detection, qq_list_tasks 0ms inspection, manage_task redirect, recall purge, and dedicated heavy callback wake header", async () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const rawPersona = fs.readFileSync(personaPath, "utf8");
  const fm = rawPersona.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const body = rawPersona.slice(fm[0].length).trim();
  assert.ok([...body].length < 2000, `persona body must stay < 2000 chars, got ${[...body].length}`);
  assert.equal((rawPersona.match(/呀/g) ?? []).length, 0);
  assert.ok(body.includes("qq_list_tasks"), "persona should mention qq_list_tasks");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-heavy-ledger-"));
  const dbPath = path.join(tmp, "runtime.sqlite");
  const db = new RuntimeDB(dbPath);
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
    const scriptRunner = new ScriptSandboxRunner({
      rootDir: tmp,
      agentHomeDir: agentHome,
      stateDir,
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      drawingMgr,
      scriptRunner,
    });
    const memoryMcp = new MemoryMcpService(
      memRoot,
      cfg.bot.owner_qq,
      path.join(tmp, "mem_idx.sqlite"),
    );
    const gate4b = new Local4BGate(cfgMgr, stateDir);
    const lifeMcp = new LifeMcpService(db, gate4b);
    const router = new DaemonMcpRouter({ qqMcp, memoryMcp, lifeMcp });
    const guard = new PreToolGuard(agentHome, drawingMgr);

    // 1. PreToolGuard redirects disabled system manage_task / manage_subagents to qq_list_tasks
    const manageDeny = guard.evaluate(
      makeTurn(),
      { conversationId: "conv_1", toolCall: { name: "manage_task", args: { Action: "list" } } },
      cfg,
    );
    assert.equal(manageDeny.decision, "deny");
    assert.match(manageDeny.reason ?? "", /qq_list_tasks/);

    // 2. First daemon generation: maxConcurrency=1 so task1 runs while task2 queues; plus simulate task0 finished worker -> delivering callback
    const pendingWorkers = new Map<
      string,
      { input: HeavyWorkerRunInput; resolve: (out: HeavyWorkerRunOutput) => void }
    >();
    const callbacksGen1: HeavyTaskCallbackPayload[] = [];
    const heavyGen1 = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18790,
      ipcSecret: "test-secret",
      getTargetModel: () => "gemini-4-neon-high",
      maxConcurrency: 1,
      maxQueued: 5,
      groupDispatchCooldownMs: 0,
      workerRunner: (input) =>
        new Promise<HeavyWorkerRunOutput>((resolve) => {
          pendingWorkers.set(input.taskId, { input, resolve });
        }),
    });
    heavyGen1.enableCallbackDeliveryTracking();
    heavyGen1.setTaskCompletedHandler((payload) => {
      callbacksGen1.push(payload);
    });
    qqMcp.setHeavyTaskManager(heavyGen1);

    // Untouched scope banner must stay strictly ""
    assert.equal(heavyGen1.getScopeProgressBanner("group:200000002"), "");

    // Dispatch task0 (will finish worker and stay in 'delivering' because TurnQueue hasn't called markCallbackDelivered before simulated crash!)
    const d0 = await qqMcp.dispatchHeavyTask(
      makeTurn({ turnId: "t_d0", triggerMsgId: "msg_rainbow", triggerSenderId: "100000103" }),
      {
        task_brief: "把霓虹灯渐变和跳舞动作融合生成彩虹舞 GIF",
        ack_text: "收到，派小分身去合成彩虹舞动图啦！",
      },
    );
    assert.equal(d0.ok, true);
    const task0Id = (d0.text.match(/#(task_[a-f0-9]+)/)?.[1]) ?? "";
    assert.ok(task0Id);
    const w0 = pendingWorkers.get(task0Id)!;
    heavyGen1.noteToolProgress(w0.input.procGen, "qq_draw_fallback");
    heavyGen1.noteToolProgress(w0.input.procGen, "sandbox_run_script");
    w0.resolve({
      conversationId: "conv_worker_0",
      responseText: "已合成 32 帧彩虹舞动图。",
      durationMs: 185_000,
      timedOut: false,
    });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(callbacksGen1.length, 1);

    // While task0 is in 'delivering', banner shows it is awaiting callback handoff
    const deliveringBanner = heavyGen1.getScopeProgressBanner("group:200000001");
    assert.match(deliveringBanner, /正在排队唤醒主会话回传成果/);

    // Dispatch task1 (running) and task2 (queued) from another member
    const d1 = await qqMcp.dispatchHeavyTask(
      makeTurn({ turnId: "t_d1", triggerMsgId: "msg_run1", triggerSenderId: "111111" }),
      { task_brief: "精读群像大图右上角角色", ack_text: "收到，派分身看图啦！" },
    );
    assert.equal(d1.ok, true);
    const task1Id = (d1.text.match(/#(task_[a-f0-9]+)/)?.[1]) ?? "";
    const w1 = pendingWorkers.get(task1Id)!;
    heavyGen1.noteToolProgress(w1.input.procGen, "qq_prepare_media");

    const d2 = await qqMcp.dispatchHeavyTask(
      makeTurn({ turnId: "t_d2", triggerMsgId: "msg_q2", triggerSenderId: "222222" }),
      { task_brief: "汇总本周热门消息", ack_text: "收到，排进后台队列啦！" },
    );
    assert.equal(d2.ok, true);
    const task2Id = (d2.text.match(/#(task_[a-f0-9]+)/)?.[1]) ?? "";

    // 3. qq_list_tasks works in 0ms WITHOUT requiring upfront qq_send_message, and enforces strict scope isolation
    const inquiryTurn = makeTurn({
      turnId: "t_inq_1",
      triggerMsgId: "msg_ask_status",
      outboundBubbles: 0,
      requireUpfrontTaskAck: true,
    });
    const listResGroup = await router.dispatchToolCall(inquiryTurn, "qq_list_tasks", {
      all_scopes: true, // ignored for non-owner group chat!
    });
    assert.equal(listResGroup.isError, false);
    assert.match(listResGroup.text, new RegExp(`#${task1Id}.*运行中.*已执行 1 步.*qq_prepare_media`));
    assert.match(listResGroup.text, new RegExp(`#${task2Id}.*排队第 1 位`));
    assert.match(listResGroup.text, new RegExp(`#${task0Id}.*分身已完工待主会话回传`));

    // Different group sees 0 tasks and zero cross-group leakage
    const otherGroupList = await router.dispatchToolCall(
      makeTurn({ scopeKey: "group:200000002", turnId: "t_other_grp" }),
      "qq_list_tasks",
      {},
    );
    assert.equal(otherGroupList.isError, false);
    assert.match(otherGroupList.text, /当前无运行中或排队中的分身任务（0 个运行中，0 个排队中）/);
    assert.doesNotMatch(otherGroupList.text, new RegExp(task1Id));

    // Owner private chat with all_scopes=true CAN inspect across scopes
    const ownerAllList = await router.dispatchToolCall(
      makeTurn({
        scopeKey: `private:${cfg.bot.owner_qq}`,
        isGroup: false,
        triggerSenderId: cfg.bot.owner_qq,
        turnId: "t_owner_all",
      }),
      "qq_list_tasks",
      { all_scopes: true },
    );
    assert.equal(ownerAllList.isError, false);
    assert.match(ownerAllList.text, /全局会话后台重活分身状态/);
    assert.match(ownerAllList.text, new RegExp(`#${task1Id}`));

    // 4. Simulate sudden daemon restart / kill before task0's callback delivered and while task1/task2 were active!
    const interruptedCount = db.markInterruptedHeavyTasks();
    assert.equal(interruptedCount, 3, "delivering + running + queued tasks should all be marked interrupted on boot");

    // Boot Generation 2 HeavyTaskManager on the same SQLite DB
    const heavyGen2 = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18790,
      ipcSecret: "test-secret",
      getTargetModel: () => "gemini-4-neon-high",
      groupDispatchCooldownMs: 0,
      workerRunner: async () => ({
        conversationId: "conv_worker_gen2",
        responseText: "新版防抖动彩虹舞动图已完成！",
        durationMs: 12_000,
        timedOut: false,
      }),
    });
    heavyGen2.enableCallbackDeliveryTracking();
    heavyGen2.setTaskCompletedHandler((p) => {
      heavyGen2.markCallbackDelivered(p.taskId, p.status);
    });
    qqMcp.setHeavyTaskManager(heavyGen2);

    // Banner in group:200000001 now explicitly tells main session NO subagent is running AND warns about restart interruption!
    const postRestartBanner = heavyGen2.getScopeProgressBanner("group:200000001");
    assert.match(postRestartBanner, /当前无运行中或排队中的分身/);
    assert.match(postRestartBanner, /前序后台分身中断\/异常提醒/);
    assert.match(postRestartBanner, /因服务重启中断未回传/);

    const postRestartList = await router.dispatchToolCall(
      makeTurn({ turnId: "t_post_restart_list", outboundBubbles: 0 }),
      "qq_list_tasks",
      {},
    );
    assert.equal(postRestartList.isError, false);
    assert.match(postRestartList.text, /当前无运行中或排队中的分身任务（0 个运行中，0 个排队中）/);
    assert.match(
      postRestartList.text,
      new RegExp(`#${task0Id}.*因服务重启中断未回传.*唤醒主会话回传结果期间遇服务重启中断未送达`),
    );

    // Recalling a trigger message purges its ledger history so recalled text never leaks
    heavyGen2.cancelByRecalledMsg("group:200000001", "msg_q2");
    const afterRecallList = await router.dispatchToolCall(
      makeTurn({ turnId: "t_after_recall" }),
      "qq_list_tasks",
      {},
    );
    assert.doesNotMatch(afterRecallList.text, new RegExp(task2Id));

    // Dispatching & completing a new replacement task supersedes the old interrupted warning in the compact wake banner
    const dReplace = await qqMcp.dispatchHeavyTask(
      makeTurn({ turnId: "t_replace", triggerMsgId: "msg_replace_1", triggerSenderId: "100000103" }),
      { task_brief: "重新生成五官防抖彩虹舞 GIF", ack_text: "收到，重新派小分身画啦！" },
    );
    assert.equal(dReplace.ok, true);
    await new Promise((r) => setTimeout(r, 30));

    const supersededBanner = heavyGen2.getScopeProgressBanner("group:200000001");
    assert.match(supersededBanner, /当前无运行中或排队中的分身/);
    assert.doesNotMatch(supersededBanner, /前序后台分身中断\/异常提醒/);
    assert.match(supersededBanner, /本会话近期可续接分身/);

    // 5. TurnQueue drainHeavyCallbacks uses dedicated heavy callback wake header (NOT browser game header)
    const capturedPrompts: string[] = [];
    const fakeDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      getCurrentQuota: () => null,
      pollQuota: async () => null,
      invalidateScopeConversation: async () => {},
      onConfigOrPersonaUpdated: () => {},
      runOneShotJson: async <T>() => ({}) as T,
      shutdown: async () => {},
      executeTurn: async (_scopeKey: string, promptText: string, turnAuth: ActiveTurnAuth) => {
        capturedPrompts.push(promptText);
        turnAuth.outboundBubbles = 1;
        return {
          conversationId: "conv_cb_1",
          monologueText: "done",
          lastStepContextTokens: 1200,
          cumulativeInputTokens: 1200,
          durationMs: 500,
          timedOut: false,
        };
      },
    };
    const turnQueue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: fakeDriver,
      hardGuard: new HardGuard(),
      gate4b,
      memoryRoot: memRoot,
    });
    turnQueue.setHeavyTaskBannerProvider((sk) => heavyGen2.getScopeProgressBanner(sk));
    turnQueue.start();

    let settledCallbackId = "";
    turnQueue.setHeavyCallbackPostTurnHandler(async (payload) => {
      settledCallbackId = payload.taskId;
    });
    turnQueue.enqueueHeavyTaskCallback({
      taskId: "task_cbtest",
      scopeKey: "group:200000001",
      isGroup: true,
      senderId: "100000103",
      triggerMsgId: "9100001",
      taskBrief: "合成彩虹舞动图",
      status: "completed",
      reportText: "已输出 32 帧彩虹舞动图并对齐五官。",
      stagedImagePaths: [],
      durationMs: 95_000,
      toolStepCount: 8,
    });
    await new Promise((r) => setTimeout(r, 40));
    turnQueue.stop();

    assert.equal(settledCallbackId, "task_cbtest");
    assert.equal(capturedPrompts.length, 1);
    assert.match(capturedPrompts[0]!, /【唤醒档位与缘由】后台重活分身完工回传/);
    assert.doesNotMatch(capturedPrompts[0]!, /后台网页游戏分身阶段战况回传/);
    assert.doesNotMatch(capturedPrompts[0]!, /【大活直接派分身 · 接活先报信/);

    memoryMcp.close();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
