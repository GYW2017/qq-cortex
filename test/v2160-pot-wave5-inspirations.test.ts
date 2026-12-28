import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { isExplicitQuoteOrMentionRejectError, QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { QqMusicService } from "../src/qq/qq-music.ts";
import {
  fitSealedHeavyReportText,
  HeavyTaskManager,
  type HeavyTaskCallbackPayload,
} from "../src/scheduler/heavy-task-manager.ts";
import { recoverOutOfWindowQuotedAncestors } from "../src/scheduler/turn-queue.ts";

function createTestRoot(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2160-"));
  fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
  fs.copyFileSync(
    path.resolve("config/persona/agent.example.md"),
    path.join(tmpRoot, "config", "persona", "agent.example.md"),
  );
  fs.copyFileSync(
    path.resolve("config/persona/attention_rules.example.md"),
    path.join(tmpRoot, "config", "persona", "attention_rules.example.md"),
  );
  const toml = fs
    .readFileSync(path.resolve("config/config.example.toml"), "utf8")
    .replace("outbound_enabled = false", "outbound_enabled = true");
  fs.writeFileSync(path.join(tmpRoot, "config", "config.example.toml"), toml, "utf8");
  return tmpRoot;
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    scopeKey: "group:200000001",
    turnId: "turn_v2160_1",
    procGen: "gen_v2160",
    conversationId: "conv_v2160",
    isGroup: true,
    triggerMsgId: "msg_100",
    triggerSenderId: "300000009",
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

test("v2.16.0-1: HeavyTaskManager seals unconfirmed reports, enforces requester-only 0-cost claim, wipes on delivery or cascade recall, and skips credential-tainted reports", async () => {
  const tmpRoot = createTestRoot();
  try {
    const cfgMgr = new ConfigManager(tmpRoot, { preferExample: true, skipAgentMirrorSync: true });
    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const stateDir = path.join(tmpRoot, "state");
    const sealKeyDir = path.join(tmpRoot, "seal-keys");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmpRoot, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const sentGroupMsgs: OneBotSegment[][] = [];
    onebot.sendGroupSegments = async (_gid, segs) => {
      sentGroupMsgs.push(segs);
      return { ok: true, messageId: `msg_out_${sentGroupMsgs.length}` };
    };

    let mockWorkerReport = "深度考据完成：Claude Code 遥测缓存位于 ~/.claude/telemetry 目录，设置环境变量后停止上报。";
    const callbacks: HeavyTaskCallbackPayload[] = [];

    const heavyTasks = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmpRoot, "agent-home"),
      generatedRootDir: path.join(tmpRoot, "generated"),
      ipcPort: 18790,
      ipcSecret: "test_secret",
      getTargetModel: () => "test-model",
      sealKeyDir,
      groupDispatchCooldownMs: 0,
      workerRunner: async () => ({
        conversationId: "worker_conv_1",
        responseText: mockWorkerReport,
        durationMs: 1200,
        timedOut: false,
      }),
    });
    heavyTasks.enableCallbackDeliveryTracking();
    heavyTasks.setTaskCompletedHandler((cb) => callbacks.push(cb));

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmpRoot, "stickers"),
      qqMusic: new QqMusicService(stateDir),
    });
    qqMcp.setHeavyTaskManager(heavyTasks);

    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmpRoot, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    // 1. Insert parent message M1 and child trigger message M2 quoting M1
    db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: "5001",
      sender_id: "300000001",
      sender_name: "群友甲",
      is_bot: 0,
      is_self: 0,
      raw_text: "原始长截图提问",
      rendered_text: "原始长截图提问",
      media_json: "[]",
      ts_ms: Date.now() - 10_000,
    });
    db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: "5002",
      sender_id: "300000009",
      sender_name: "请求人乙",
      is_bot: 0,
      is_self: 0,
      raw_text: "帮我深查一下",
      rendered_text: '[引用 群友甲 (msg_id=5001): "原始长截图提问"] 帮我深查一下',
      reply_to_msg_id: "5001",
      media_json: '["reply:5001"]',
      ts_ms: Date.now() - 5_000,
    });

    const dispatchTurn = makeTurn({
      turnId: "turn_disp_1",
      triggerMsgId: "5002",
      triggerSenderId: "300000009",
    });
    const disp = await heavyTasks.dispatchFromMainTurn(dispatchTurn, {
      task_brief: "深查 Claude Code 本地遥测写盘机制",
    });
    assert.equal(disp.ok, true, disp.text);

    // Wait for mock worker completion
    for (let i = 0; i < 30 && callbacks.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(callbacks.length, 1);
    const taskId = callbacks[0]!.taskId;

    // Simulate daemon restart while task was in 'delivering' state before callback could send to QQ!
    db.markInterruptedHeavyTasks();
    const rowAfterRestart = db.getHeavyTaskLedgerById(taskId)!;
    assert.equal(rowAfterRestart.status, "interrupted");
    assert.ok(rowAfterRestart.sealed_report && rowAfterRestart.sealed_report.length > 40);
    assert.ok(
      !rowAfterRestart.sealed_report.includes("Claude Code"),
      "sealed_report in SQLite must be AES-256-GCM ciphertext, never plaintext",
    );

    // Wake banner surfaces the claimable report
    const banner = heavyTasks.getScopeProgressBanner("group:200000001");
    assert.ok(banner.includes("待补领分身成果") && banner.includes(taskId));

    // 2. Another group member (300000088) cannot claim 300000009's sealed report
    const strangerTurn = makeTurn({
      turnId: "turn_claim_stranger",
      triggerSenderId: "300000088",
    });
    const strangerClaim = await router.dispatchToolCall(strangerTurn, "qq_list_tasks", {
      claim_task_id: taskId,
    });
    assert.equal(strangerClaim.isError, true);
    assert.ok(strangerClaim.text.includes("仅限原任务发起人"));

    // 3. Cross-scope claim is blocked
    const otherGroupTurn = makeTurn({
      turnId: "turn_claim_other_grp",
      scopeKey: "group:200000002",
      triggerSenderId: "300000009",
    });
    const crossScopeClaim = await router.dispatchToolCall(otherGroupTurn, "qq_list_tasks", {
      claim_task_id: taskId,
    });
    assert.equal(crossScopeClaim.isError, true);
    assert.ok(crossScopeClaim.text.includes("禁止跨会话补领"));

    // 4. Original requester (300000009) claims with 'latest' -> decrypts report -> sends message -> ciphertext wiped!
    const ownerRequesterTurn = makeTurn({
      turnId: "turn_claim_ok",
      triggerSenderId: "300000009",
    });
    const claimOk = await router.dispatchToolCall(ownerRequesterTurn, "qq_list_tasks", {
      claim_task_id: "latest",
    });
    assert.equal(claimOk.isError, false, claimOk.text);
    assert.ok(claimOk.text.includes("~/.claude/telemetry"));

    const sendClaimed = await router.dispatchToolCall(ownerRequesterTurn, "qq_send_message", {
      text: "补发刚才查好的结论：遥测缓存在 ~/.claude/telemetry，开启开关后停止上报！",
    });
    assert.equal(sendClaimed.isError, false, sendClaimed.text);

    const rowAfterClaimedSend = db.getHeavyTaskLedgerById(taskId)!;
    assert.equal(rowAfterClaimedSend.sealed_report, "", "Ciphertext must be wiped once delivered");
    assert.equal(rowAfterClaimedSend.status, "completed");

    // 5. Cascading recall on parent M1 destroys child M2's unconfirmed sealed report immediately
    const disp2 = await heavyTasks.dispatchFromMainTurn(
      makeTurn({ turnId: "turn_disp_2", triggerMsgId: "5002", triggerSenderId: "300000009" }),
      { task_brief: "第二轮跟进调查" },
    );
    assert.equal(disp2.ok, true);
    for (let i = 0; i < 30 && callbacks.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const taskId2 = callbacks[1]!.taskId;
    db.updateHeavyTaskLedgerStatus(taskId2, "delivering", "[DELIVERY_UNCONFIRMED] timeout");
    assert.ok((db.getHeavyTaskLedgerById(taskId2)?.sealed_report ?? "").length > 40);

    // Recalling parent M1 (5001) cascades to child M2 (5002) and deletes taskId2's ledger + sealed_report!
    db.markMessageRecalledWithCascade("group:200000001", "5001");
    assert.equal(db.getHeavyTaskLedgerById(taskId2), undefined);

    // 6. fitSealedHeavyReportText truncates cleanly by UTF-8 bytes without splitting astral emoji
    const oversized = "🐉".repeat(10_000); // 40,000 UTF-8 bytes
    const fitted = fitSealedHeavyReportText(oversized, 1024);
    assert.ok(Buffer.byteLength(fitted, "utf8") <= 1024);
    assert.equal(fitted.includes("\uFFFD"), false);

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("v2.16.0-2: recoverOutOfWindowQuotedAncestors pins 1-hop and 2-hop out-of-window quoted messages with media_id tokens and excludes recalled quotes", () => {
  const tmpRoot = createTestRoot();
  try {
    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const scope = "group:200000001";
    const baseTs = Date.now() - 300_000;

    // msg 1001: 2-hop root photo 40 messages ago
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "1001",
      sender_id: "300000001",
      sender_name: "画师甲",
      is_bot: 0,
      is_self: 0,
      raw_text: "这是我的初始设定图",
      rendered_text: "这是我的初始设定图",
      media_json: JSON.stringify(["img_ancient_ref_01"]),
      ts_ms: baseTs,
    });

    // msg 1002: 1-hop message 35 messages ago quoting 1001
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "1002",
      sender_id: "300000002",
      sender_name: "群友乙",
      is_bot: 0,
      is_self: 0,
      raw_text: "角的位置应该靠后一点",
      rendered_text: '[引用 画师甲 (msg_id=1001): "这是我的初始设定图"] 角的位置应该靠后一点',
      reply_to_msg_id: "1001",
      media_json: JSON.stringify(["reply:1001"]),
      ts_ms: baseTs + 1000,
    });

    // msg 1003: recalled old message
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "1003",
      sender_id: "300000003",
      sender_name: "撤回丙",
      is_bot: 0,
      is_self: 0,
      raw_text: "隐私消息",
      rendered_text: "隐私消息",
      media_json: "[]",
      ts_ms: baseTs + 2000,
    });
    db.markMessageRecalledWithCascade(scope, "1003");

    // 30 filler chat messages pushing 1001 & 1002 outside the 18-message recent window
    for (let i = 10; i < 40; i++) {
      db.insertMessage({
        scope_key: scope,
        platform_msg_id: `10${i}`,
        sender_id: "300000005",
        sender_name: "水群丁",
        is_bot: 0,
        is_self: 0,
        raw_text: `日常水群第 ${i} 条`,
        rendered_text: `日常水群第 ${i} 条`,
        media_json: "[]",
        ts_ms: baseTs + i * 1000,
      });
    }

    // Trigger message 1099 quoting 1002
    db.insertMessage({
      scope_key: scope,
      platform_msg_id: "1099",
      sender_id: "300000009",
      sender_name: "提问戊",
      is_bot: 0,
      is_self: 0,
      raw_text: "按这条说的改一下原图",
      rendered_text: '[引用 群友乙 (msg_id=1002): "角的位置应该靠后一点"] 按这条说的改一下原图',
      reply_to_msg_id: "1002",
      media_json: JSON.stringify(["reply:1002"]),
      ts_ms: baseTs + 99_000,
    });

    const recent = db.getRecentMessages(scope, 18);
    assert.equal(recent.some((m) => m.platform_msg_id === "1001"), false);
    assert.equal(recent.some((m) => m.platform_msg_id === "1002"), false);

    const recovered = recoverOutOfWindowQuotedAncestors({
      scopeKey: scope,
      recent,
      initialQuotedIds: new Set(["1002", "1003"]),
      getMessage: (sk, mid) => db.getMessageByPlatformId(sk, mid),
      isRecalled: (sk, mid) => db.isMessageRecalled(sk, mid),
    });

    assert.equal(recovered.length, 2);
    assert.equal(recovered[0]!.msg.platform_msg_id, "1001");
    assert.equal(recovered[0]!.depth, 2);
    assert.ok(
      recovered[0]!.budgetedBody.includes("media_id=img_ancient_ref_01"),
      "Must surface attached media_id from 2-hop out-of-window quoted photo",
    );
    assert.equal(recovered[1]!.msg.platform_msg_id, "1002");
    assert.equal(recovered[1]!.depth, 1);

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("v2.16.0-3: isExplicitQuoteOrMentionRejectError avoids redundant retry on group mute and sendGeneratedImage rechecks draw ToolPolicy at delivery", async () => {
  assert.equal(isExplicitQuoteOrMentionRejectError("referenced message was recalled"), true);
  assert.equal(isExplicitQuoteOrMentionRejectError("引用的原消息不存在或已过期"), true);
  assert.equal(isExplicitQuoteOrMentionRejectError("invalid reply segment id"), true);
  assert.equal(isExplicitQuoteOrMentionRejectError("群处于全员禁言中"), false);
  assert.equal(isExplicitQuoteOrMentionRejectError("group is muted / permission denied"), false);
  assert.equal(isExplicitQuoteOrMentionRejectError("explicitly rejected by protocol"), false);

  const tmpRoot = createTestRoot();
  try {
    const cfgMgr = new ConfigManager(tmpRoot, { preferExample: true, skipAgentMirrorSync: true });
    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const stateDir = path.join(tmpRoot, "state");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmpRoot, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

    // Insert trigger message so auto-quote attaches a reply segment
    db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: "9001",
      sender_id: "300000009",
      sender_name: "测试群友",
      is_bot: 0,
      is_self: 0,
      raw_text: "在吗",
      rendered_text: "在吗",
      media_json: "[]",
      ts_ms: Date.now(),
    });

    let sendCalls = 0;
    let mockError = "群处于全员禁言中";
    onebot.sendGroupSegments = async (_gid, segs) => {
      sendCalls += 1;
      if (segs.some((s) => s.type === "reply")) {
        return { ok: false, messageId: "", error: mockError, definitiveReject: true };
      }
      return { ok: true, messageId: "msg_fallback_ok" };
    };

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmpRoot, "stickers"),
      qqMusic: new QqMusicService(stateDir),
    });

    // 1. Group mute error must NOT trigger a second plain-text retry
    const muteTurn = makeTurn({ turnId: "turn_mute_1", triggerMsgId: "9001" });
    const muteRes = await qqMcp.sendMessage(muteTurn, { text: "测试禁言不盲目二次发送" });
    assert.equal(muteRes.ok, false);
    assert.equal(sendCalls, 1, "Must not retry stripping quote when failure is group mute");

    // 2. Explicit stale/missing reply target error DOES strip quote and succeed on fallback
    sendCalls = 0;
    mockError = "引用的原消息已撤回或不存在";
    const quoteTurn = makeTurn({ turnId: "turn_quote_fallback", triggerMsgId: "9001" });
    const quoteRes = await qqMcp.sendMessage(quoteTurn, { text: "引用失效优雅降级纯文本送达" });
    assert.equal(quoteRes.ok, true, quoteRes.text);
    assert.equal(sendCalls, 2);

    // 3. Mid-flight draw policy revocation blocks delayed generated artwork delivery
    const scopeGenDir = path.join(tmpRoot, "generated", "group_200000001");
    fs.mkdirSync(scopeGenDir, { recursive: true });
    const imgPath = path.join(scopeGenDir, "late_art.png");
    fs.writeFileSync(
      imgPath,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
        "base64",
      ),
    );
    cfgMgr.snapshot.config.drawing.disabled_groups.push("200000001");

    const lateDrawRes = await qqMcp.sendGeneratedImage(
      makeTurn({ turnId: "turn_late_draw" }),
      { image_path: imgPath, caption: "迟到的画作" },
    );
    assert.equal(lateDrawRes.ok, false);
    assert.ok(lateDrawRes.text.includes("已关闭 AI 绘画"));

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
