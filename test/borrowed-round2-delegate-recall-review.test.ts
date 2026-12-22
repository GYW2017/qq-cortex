import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import {
  HeavyTaskManager,
  type HeavyTaskCallbackPayload,
  type HeavyWorkerRunInput,
} from "../src/scheduler/heavy-task-manager.ts";
import { TurnTrace } from "../src/scheduler/turn-trace.ts";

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
    scopeKey: "group:200000002",
    turnId: `turn_${Math.random().toString(36).slice(2, 10)}`,
    procGen: "pg_r2_1",
    conversationId: "conv_r2_main",
    isGroup: true,
    triggerMsgId: "77001",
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

test("1. Atomic ack_text on qq_dispatch_task & 30m resume_task_id continuation with scope/recall/TTL isolation", async () => {
  // Persona budget invariant check (< 2000 chars, 0 '呀')
  const personaRaw = fs.readFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
    "utf8",
  );
  const fm = personaRaw.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const personaBody = personaRaw.slice(fm[0].length).trim();
  assert.ok(
    [...personaBody].length < 2000,
    `Persona body must remain < 2000 chars, got ${[...personaBody].length}`,
  );
  assert.equal((personaRaw.match(/呀/g) ?? []).length, 0);
  assert.ok(personaBody.includes("ack_text"));
  assert.ok(personaBody.includes("resume_task_id"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-r2-ack-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const sentGroupMsgs: Array<{ gid: string; segments: OneBotSegment[] }> = [];
    let forceNextSendFail = false;

    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendGroupSegments = async (gid: string, segments: OneBotSegment[]) => {
      if (forceNextSendFail) {
        forceNextSendFail = false;
        return { ok: false, messageId: "", error: "Simulated QQ transport failure" };
      }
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

    const workerInputs: HeavyWorkerRunInput[] = [];
    const pendingFinishers: Array<(out: { convId: string; text: string }) => void> = [];
    const completedPayloads: HeavyTaskCallbackPayload[] = [];

    const heavyTasks = new HeavyTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18790,
      ipcSecret: "sec",
      getTargetModel: () => "gemini-4-neon-high",
      groupDispatchCooldownMs: 20_000,
      completedTaskTtlMs: 30 * 60_000,
      workerRunner: (input) =>
        new Promise((resolve) => {
          workerInputs.push(input);
          pendingFinishers.push(({ convId, text }) => {
            input.onConversationId?.(convId);
            resolve({
              conversationId: convId,
              responseText: text,
              durationMs: 120,
              timedOut: false,
            });
          });
        }),
    });
    heavyTasks.setTaskCompletedHandler((p) => completedPayloads.push(p));
    qqMcp.setHeavyTaskManager(heavyTasks);

    // (a) When ack_text fails to send (transport failure or OutboundGuard block), background worker MUST NOT start and cooldown MUST NOT be burned!
    forceNextSendFail = true;
    const failedAckTurn = makeTurn({ triggerMsgId: "77000" });
    const failedAckRes = await router.dispatchToolCall(failedAckTurn, "qq_dispatch_task", {
      task_brief: "切图精读雅典学院群像",
      media_ids: ["img_athens_01"],
      ack_text: "收到！我派小分身去切图细看啦！",
    });
    assert.equal(failedAckRes.isError, true);
    assert.ok(failedAckRes.text.includes("后台分身尚未启动"), failedAckRes.text);
    assert.equal(heavyTasks.listPublicTasks().length, 0);
    assert.equal(workerInputs.length, 0);

    // (b) Immediately retrying with working QQ transport succeeds (proving cooldown was not burned) and delivers quoted ack_text before starting!
    const turn1 = makeTurn({ triggerMsgId: "77001" });
    turn1.trace = new TurnTrace(db, turn1.scopeKey, turn1.turnId);
    // Simulate an exploratory tool error before delegating -> delegating transfers responsibility and clears main-turn unresolved failure!
    turn1.trace.noteToolResult("qq_prepare_media", true);
    assert.equal(turn1.trace.toolFailed, true);

    const okDisp = await router.dispatchToolCall(turn1, "qq_dispatch_task", {
      task_brief: "切图精读雅典学院群像全部角色",
      media_ids: ["img_athens_01"],
      ack_text: "收到！这张图角色超丰富，我派小分身去后台切图精读啦，咱们接着聊！",
    });
    assert.equal(okDisp.isError, false, okDisp.text);
    assert.equal(turn1.trace.toolFailed, false, "Successful delegation clears prior exploratory failure");
    assert.ok(okDisp.text.includes("自动代发引用接话"));
    assert.ok(okDisp.text.includes("请勿再重复调用 qq_send_message"));
    assert.equal(sentGroupMsgs.length, 1);
    assert.deepEqual(sentGroupMsgs[0]!.segments[0], { type: "reply", data: { id: "77001" } });
    assert.equal(turn1.outboundBubbles, 1);
    assert.equal(workerInputs.length, 1);

    const task1Id = workerInputs[0]!.taskId;

    // Simulate background worker tool failure followed by no retry on qq_search_x, then completion
    const bgAuth1 = heavyTasks.resolveTurnAuth(workerInputs[0]!.scopeKey, workerInputs[0]!.procGen);
    assert.ok(bgAuth1);
    bgAuth1.heavyOnMcpToolResult?.("qq_search_x", true);
    bgAuth1.heavyOnMcpToolResult?.("sandbox_run_script", true);
    bgAuth1.heavyOnMcpToolResult?.("sandbox_run_script", false); // recovered!

    pendingFinishers.shift()!({
      convId: "conv_heavy_athens_001",
      text: "左起第一排为柏拉图、亚里士多德、苏格拉底；前景台阶中间躺着第欧根尼。",
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(completedPayloads.length, 1);
    assert.deepEqual(completedPayloads[0]!.failedTools, ["qq_search_x"]);
    // Worker unresolved tool failure is also recorded onto originating turn review!
    const rev1 = db.reviews.list({ turnId: turn1.turnId }).items[0];
    assert.ok(rev1);
    assert.deepEqual(rev1.failedTools, ["qq_search_x"]);

    // (c) Progress banner now advertises resumable #task1Id for the same scope (and NOT for other groups)
    const bannerSame = heavyTasks.getScopeProgressBanner("group:200000002");
    assert.ok(bannerSame.includes("本会话近期可续接分身"), bannerSame);
    assert.ok(bannerSame.includes(`#${task1Id}`), bannerSame);
    assert.equal(heavyTasks.getScopeProgressBanner("group:200000001"), "");

    // (d) Cross-scope resume attempt from another group MUST be rejected!
    const otherGroupTurn = makeTurn({
      scopeKey: "group:200000001",
      triggerMsgId: "88001",
    });
    const crossResume = await router.dispatchToolCall(otherGroupTurn, "qq_dispatch_task", {
      task_brief: "偷看隔壁群的分身结论",
      resume_task_id: task1Id,
    });
    assert.equal(crossResume.isError, true);
    assert.ok(crossResume.text.includes("无法续接后台分身"), crossResume.text);

    // (e) Same-group immediate follow-up with resume_task_id (even within 20s group cooldown!) succeeds,
    //     reuses prior bubble if turn already spoke (no duplicate ack_text!), inherits media_ids, and passes resumeConversationId!
    const followupTurn = makeTurn({
      triggerMsgId: "77002",
      outboundBubbles: 1,
      outboundChars: 12,
    });
    const resumeDisp = await router.dispatchToolCall(followupTurn, "qq_dispatch_task", {
      task_brief: "那画面最右边拿着地球仪的两个人具体是谁",
      resume_task_id: `#${task1Id}`,
      ack_text: "这句不应该重复发出去，因为本轮前面已经接过话了",
    });
    assert.equal(resumeDisp.isError, false, resumeDisp.text);
    assert.ok(resumeDisp.text.includes("已复用本轮前序气泡作为接话"));
    assert.equal(sentGroupMsgs.length, 1, "Must NOT send duplicate ack bubble when turn already spoke");
    assert.equal(workerInputs.length, 2);
    assert.equal(workerInputs[1]!.resumeConversationId, "conv_heavy_athens_001");
    assert.ok(workerInputs[1]!.promptText.includes(`续接前序任务 #${task1Id}`));
    assert.ok(workerInputs[1]!.promptText.includes("第欧根尼"));
    assert.ok(workerInputs[1]!.promptText.includes("img_athens_01"), "Must inherit media_ids automatically");

    pendingFinishers.shift()!({
      convId: "conv_heavy_athens_001",
      text: "最右边托着天球仪的是托勒密与斯特拉波。",
    });
    await new Promise((r) => setTimeout(r, 30));

    // (f) Recalling original message 77001 purges task1Id from resumable cache
    heavyTasks.cancelByRecalledMsg("group:200000002", "77001");
    assert.equal(heavyTasks.getResumableTask("group:200000002", task1Id), null);

    await heavyTasks.shutdown();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Cross-scope recall residency budget & TurnReview zero-token failedTools filter", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-r2-recall-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const ownerQq = cfgMgr.snapshot.config.bot.owner_qq;
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    // Seed 30 long messages in group:200000002 (~500 chars each = ~15,000 chars total)
    const now = Date.now();
    for (let i = 1; i <= 30; i++) {
      db.insertMessage({
        scope_key: "group:200000002",
        platform_msg_id: String(5000 + i),
        sender_id: "33445566",
        sender_name: "话痨群友",
        is_bot: 0,
        is_self: 0,
        raw_text: `第${i}条长讨论：` + "技术细节展开分析".repeat(55),
        rendered_text: `第${i}条长讨论：` + "技术细节展开分析".repeat(55),
        media_json: "[]",
        ts_ms: now - (31 - i) * 1000,
      });
    }

    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.getGroupNameMap = async () => new Map([["200000002", "技术交流群"]]);
    onebot.syncRoamingHistoryPages = async () => ({
      ok: true,
      fetchedRaw: 0,
      newlyInserted: 0,
      oldestMsgId: "",
      oldestTsMs: 0,
      reachedEnd: true,
    });
    onebot.sendPrivateSegments = async () => ({ ok: true, messageId: "pm_ok_1" });

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      drawingMgr: new DrawingManager(tmp, { allowLegacySeed: false }),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, ownerQq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    // (a) Main foreground owner turn reading cross-scope history gets boundary reminder + line/page residency folding
    const ownerMainTurn = makeTurn({
      scopeKey: `private:${ownerQq}`,
      isGroup: false,
      triggerSenderId: ownerQq,
      triggerMsgId: "99001",
    });
    const mainHist = await router.dispatchToolCall(ownerMainTurn, "qq_fetch_history", {
      target_group: "200000002",
      limit: 30,
      from_snowluma: false,
    });
    assert.equal(mainHist.isError, false);
    assert.ok(mainHist.text.includes("跨会话调阅边界"), mainHist.text);
    assert.ok(mainHist.text.includes("[长消息已折叠]"), mainHist.text);
    assert.ok(mainHist.text.includes("主会话轻量驻留保护"), mainHist.text);

    // Stateless background heavy worker reading the exact same cross-scope history gets full untruncated lines!
    const ownerBgWorkerTurn = makeTurn({
      scopeKey: `private:${ownerQq}`,
      isGroup: false,
      triggerSenderId: ownerQq,
      isHeavyBackgroundWorker: true,
    });
    const bgHist = await qqMcp.fetchHistory(ownerBgWorkerTurn, {
      target_group: "200000002",
      limit: 30,
      from_snowluma: false,
    });
    assert.equal(bgHist.ok, true);
    assert.ok(!bgHist.text.includes("[长消息已折叠]"));
    assert.ok(!bgHist.text.includes("主会话轻量驻留保护"));

    // (b) TurnTrace & TurnReviewStore: self-recovered tool failure is cleared, unresolved tool failure is persisted & searchable via status='tool_failed' without leaking raw params!
    const reviewTurn = makeTurn({
      scopeKey: `private:${ownerQq}`,
      isGroup: false,
      triggerSenderId: ownerQq,
      turnId: "turn_review_toolfail_1",
    });
    const trace = new TurnTrace(db, reviewTurn.scopeKey, reviewTurn.turnId);
    reviewTurn.trace = trace;
    trace.event("接收", "私聊唤醒", { tier: 1, messageIds: ["99002"], status: "running" });

    // Tool 1 (`qq_prepare_avatar`) fails with invalid arg, then succeeds on retry -> MUST NOT appear in failedTools!
    const badAvt = await router.dispatchToolCall(reviewTurn, "qq_prepare_avatar", {
      user_id: "not_a_qq_number_SECRET_PARAM",
    });
    assert.equal(badAvt.isError, true);
    assert.deepEqual(trace.failedTools, ["qq_prepare_avatar"]);

    // Simulate successful retry of qq_prepare_avatar via noteToolResult
    trace.noteToolResult("qq_prepare_avatar", false);
    assert.deepEqual(trace.failedTools, []);

    // Tool 2 (`qq_prepare_media`) fails and is NOT retried, then bot politely replies via `qq_send_message`
    const badMedia = await router.dispatchToolCall(reviewTurn, "qq_prepare_media", {
      media_id: "vid_missing_SECRET_ARG_999",
    });
    assert.equal(badMedia.isError, true);
    const sendOk = await router.dispatchToolCall(reviewTurn, "qq_send_message", {
      text: "抱歉主人，那条视频不在缓存里没法打开！",
    });
    assert.equal(sendOk.isError, false);

    const delivery = trace.delivery(reviewTurn);
    assert.equal(delivery, "sent");
    trace.flushUnresolvedTools();
    trace.event("主对话结束", "主模型处理结束，本次用时 50 ms", { durationMs: 50, status: "sent" });

    const matched = db.reviews.list({ status: "tool_failed" });
    assert.equal(matched.total, 1);
    assert.equal(matched.items[0]!.turnId, "turn_review_toolfail_1");
    assert.equal(matched.items[0]!.status, "sent");
    assert.deepEqual(matched.items[0]!.failedTools, ["qq_prepare_media"]);

    // Strictly verify zero raw arguments or user text leaked into review tables
    const rawEventsDump = JSON.stringify(db.db.prepare("SELECT * FROM turn_review_events").all());
    assert.doesNotMatch(rawEventsDump, /SECRET_PARAM|SECRET_ARG_999|抱歉主人/);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
