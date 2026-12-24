import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { TopicThreadTracker } from "../src/gate/topic-thread-tracker.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import {
  buildCompactPersonWakeSummary,
  rollbackRecalledMessageFromMemory,
} from "../src/memory/person-doc.ts";
import { extractActiveReplyGuidanceFromPersonRaw } from "../src/memory/reply-preferences.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { SingleFlight } from "../src/qq/single-flight.ts";
import { GrokFeedSync } from "../src/scheduler/grok-feed-sync.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import { ActivityBus } from "../src/webui/activity-bus.ts";
import { WebUiController } from "../src/webui/webui-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const ONE_PX_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    // ignore
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth>): ActiveTurnAuth {
  return {
    scopeKey: "group:80000001",
    turnId: "turn_v290_1",
    procGen: "gen_1",
    conversationId: "conv_v290_1234",
    isGroup: true,
    triggerMsgId: "91001",
    triggerSenderId: "70000001",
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

test("v2.9.0-1: Two-stage evidence-promoted reply preferences (explicit immediate vs inferred >=2 distinct messages, wake prompt injection, and recall downgrade)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v290-pref-"));
  let db: RuntimeDB | null = null;
  let turnQueue: TurnQueue | null = null;
  try {
    const configMgr = new ConfigManager(PROJECT_ROOT, {
      preferExample: true,
      skipAgentMirrorSync: true,
    });
    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    const memoryRoot = path.join(tmp, "memory");
    const agentHomeDir = path.join(tmp, "agent-home");

    let nextDistillOut: unknown;
    let capturedWakePrompt = "";
    const driver: AgentDriver = {
      async executeTurn(_scope, prompt): Promise<TurnExecutionResult> {
        capturedWakePrompt = prompt;
        return {
          timedOut: false,
          durationMs: 2,
          conversationId: "conv_pref",
          monologueText: "",
          lastStepContextTokens: 0,
          cumulativeInputTokens: 0,
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        return nextDistillOut as T;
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

    const sleepRunner = new SleepRunner({
      configMgr,
      db,
      driver,
      memoryRoot,
      agentHomeDir,
    });
    const sess = {
      scope_key: "group:80000001",
      conversation_id: "sess_pref",
      model_id: "gemini-4-neon-high",
      persona_hash: "h1",
      last_context_tokens: 1000,
      cumulative_input_tokens: 1000,
      last_active_ms: Date.now(),
      last_sleep_ms: 0,
    };
    db.upsertScopeSession(sess);

    // Batch 1: Speaker gives 1 explicit preference ("结构") and 1 implicit feedback ("篇幅")
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "41001",
      sender_id: "70000001",
      sender_name: "阿林",
      is_bot: 0,
      is_self: 0,
      raw_text: "以后回我别列长清单，直接给核心结论就行",
      rendered_text: "以后回我别列长清单，直接给核心结论就行",
      media_json: "[]",
      ts_ms: Date.now() - 3000,
    });
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "41002",
      sender_id: "70000001",
      sender_name: "阿林",
      is_bot: 0,
      is_self: 0,
      raw_text: "哈哈这句够短看着真省事",
      rendered_text: "哈哈这句够短看着真省事",
      media_json: "[]",
      ts_ms: Date.now() - 2000,
    });
    for (let k = 3; k <= 5; k++) {
      db.insertMessage({
        scope_key: "group:80000001",
        platform_msg_id: `4100${k}`,
        sender_id: "70000002",
        sender_name: "路人甲",
        is_bot: 0,
        is_self: 0,
        raw_text: `日常技术交流第 ${k} 句`,
        rendered_text: `日常技术交流第 ${k} 句`,
        media_json: "[]",
        ts_ms: Date.now() - (2000 - k * 10),
      });
    }

    nextDistillOut = {
      group_working_note: "群里在聊代码答疑风格。",
      diary_entry: "",
      people_updates: [
        {
          qq: "70000001",
          display_name: "阿林",
          basic_impression: "喜欢研究后端架构的群友。",
          group_note: "常在群里讨论代码规范与工具效率。",
          evidence_excerpt: "以后回我别列长清单，直接给核心结论就行",
          reply_preferences: [
            {
              topic: "结构",
              basis: "explicit",
              text: "直接给核心结论，不要列长清单",
              evidence_excerpt: "以后回我别列长清单，直接给核心结论就行",
            },
            {
              topic: "篇幅",
              basis: "inferred",
              text: "偏爱简短两句话以内",
              evidence_excerpt: "哈哈这句够短看着真省事",
            },
          ],
        },
      ],
    };

    assert.equal(await sleepRunner.distillSingleScope(sess), true);
    const personFile = path.join(memoryRoot, "public", "people", "70000001.md");
    const rawAfterBatch1 = fs.readFileSync(personFile, "utf8");
    assert.match(rawAfterBatch1, /\[明确要求 \| msg:41001\] 结构：直接给核心结论，不要列长清单/);
    assert.match(rawAfterBatch1, /\[候选偏好 \| msg:41002\] 篇幅：偏爱简短两句话以内/);

    // Verify pending preference does NOT leak into either active reply guidance or general wake summary!
    const guidance1 = extractActiveReplyGuidanceFromPersonRaw(rawAfterBatch1);
    assert.match(guidance1, /结构·直接给核心结论/);
    assert.doesNotMatch(guidance1, /篇幅/);
    const wakeSummary1 = buildCompactPersonWakeSummary(rawAfterBatch1, "group:80000001");
    assert.doesNotMatch(wakeSummary1, /候选偏好|偏爱简短两句话以内/);

    // Batch 2: Second independent message from same speaker confirms "篇幅" -> promoted to [推断偏好]
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "41009",
      sender_id: "70000001",
      sender_name: "阿林",
      is_bot: 0,
      is_self: 0,
      raw_text: "对，两句话讲完最舒服，太长翻不过来",
      rendered_text: "对，两句话讲完最舒服，太长翻不过来",
      media_json: "[]",
      ts_ms: Date.now() - 1000,
    });
    for (let k = 10; k <= 13; k++) {
      db.insertMessage({
        scope_key: "group:80000001",
        platform_msg_id: `410${k}`,
        sender_id: "70000002",
        sender_name: "路人甲",
        is_bot: 0,
        is_self: 0,
        raw_text: `继续讨论代码结构第 ${k} 句`,
        rendered_text: `继续讨论代码结构第 ${k} 句`,
        media_json: "[]",
        ts_ms: Date.now() - (1000 - k * 10),
      });
    }
    nextDistillOut = {
      group_working_note: "群里继续聊代码答疑风格与简短表达。",
      diary_entry: "",
      people_updates: [
        {
          qq: "70000001",
          display_name: "阿林",
          group_note: "常在群里讨论代码规范与工具效率。",
          evidence_excerpt: "两句话讲完最舒服",
          reply_preferences: [
            {
              topic: "篇幅",
              basis: "inferred",
              text: "偏爱两句话讲完核心",
              evidence_excerpt: "两句话讲完最舒服",
            },
            {
              // Attempt to overwrite explicit "结构" with inferred -> must be ignored!
              topic: "结构",
              basis: "inferred",
              text: "喜欢超长分段列表",
              evidence_excerpt: "两句话讲完最舒服",
            },
          ],
        },
      ],
    };
    assert.equal(await sleepRunner.distillSingleScope(sess), true);
    const rawAfterBatch2 = fs.readFileSync(personFile, "utf8");
    assert.match(rawAfterBatch2, /\[推断偏好 \| 证据:msg:41002,msg:41009\] 篇幅：偏爱两句话讲完核心/);
    assert.match(rawAfterBatch2, /\[明确要求 \| msg:41001\] 结构：直接给核心结论，不要列长清单/);

    // Verify TurnQueue injects both active preferences into wake prompt
    turnQueue = new TurnQueue({
      configMgr,
      db,
      driver,
      hardGuard: new HardGuard(),
      gate4b: { resetGroupSkipStreak() {} } as unknown as Local4BGate,
      memoryRoot,
    });
    turnQueue.handleInbound({
      scopeKey: "group:80000001",
      platformMsgId: "41020",
      isGroup: true,
      groupId: "80000001",
      senderId: "70000001",
      senderName: "阿林",
      rawText: "小助手 帮看看这段 SQL",
      renderedText: "小助手 帮看看这段 SQL",
      mediaIds: [],
      tsMs: Date.now(),
      mentionsSelf: true,
      mentionedUserIds: [],
      replyToSenderId: "",
      replyToMsgId: "",
    });
    const pending = (turnQueue as unknown as { pendingBatches: Map<string, { timer?: NodeJS.Timeout }> }).pendingBatches.get("group:80000001");
    if (pending?.timer) clearTimeout(pending.timer);
    await (turnQueue as unknown as { flushScopeBatch: (s: string) => Promise<void> }).flushScopeBatch("group:80000001");
    assert.match(capturedWakePrompt, /\[当前说话人\(70000001\)回复偏好\]/);
    assert.match(capturedWakePrompt, /本人明确要求: 结构·直接给核心结论/);
    assert.match(capturedWakePrompt, /习惯偏好: 篇幅·偏爱两句话讲完核心/);

    // Recalling msg:41009 smoothly downgrades inferred preference back to pending (keeping msg:41002 intact!)
    await rollbackRecalledMessageFromMemory({
      memoryRoot,
      scopeKey: "group:80000001",
      platformMsgId: "41009",
      senderId: "70000001",
    });
    const rawAfterRecall = fs.readFileSync(personFile, "utf8");
    assert.match(rawAfterRecall, /\[候选偏好 \| msg:41002\]/);
    assert.doesNotMatch(extractActiveReplyGuidanceFromPersonRaw(rawAfterRecall), /篇幅/);
  } finally {
    turnQueue?.stop();
    db?.close();
    cleanupTmp(tmp);
  }
});

test("v2.9.0-2: TopicThreadTracker coalesces ack + result into 1 turn, emits windDown on multi-turn decay, and rests closed threads while honoring explicit @ new questions", () => {
  const tracker = new TopicThreadTracker();
  const scope = "group:80000001";
  const now0 = Date.now();

  // Turn 1: Bot delivers an upfront ack bubble ("6001") AND a final result bubble ("6002") -> counts as 1 turn!
  const p1 = tracker.planTurn({
    scopeKey: scope,
    isGroup: true,
    explicitHumanAtOrName: true,
    combinedUserText: "帮我查一下 Node 24 的更新亮点？",
    hasMediaOrCard: false,
    recentSelfMsgs: [],
    nowMs: now0,
  });
  p1.noteDeliveredReplyIds(["6001", "6002"]);
  assert.equal(tracker.getSnapshot(scope, now0 + 10)[0]?.turns, 1);
  assert.deepEqual(tracker.getSnapshot(scope, now0 + 10)[0]?.replyIds, ["6001", "6002"]);

  // Quoting either 6001 (the ack) or 6002 (the answer) links to the exact same topic thread!
  let sawWindDown = false;
  let lastReplyId = "6002";
  const selfHistory = [
    { id: "6001", tsMs: now0 },
    { id: "6002", tsMs: now0 + 50 },
  ];

  for (let step = 2; step <= 7; step++) {
    const plan = tracker.planTurn({
      scopeKey: scope,
      isGroup: true,
      explicitHumanAtOrName: false,
      quotedMsgId: step === 2 ? "6001" : lastReplyId,
      combinedUserText: "嗯嗯确实是这样",
      hasMediaOrCard: false,
      recentSelfMsgs: selfHistory,
      nowMs: now0 + step * 1000,
    });
    assert.equal(plan.hasMatchedTopic, true);
    if (plan.windDown) {
      sawWindDown = true;
    }
    lastReplyId = String(6000 + step + 1);
    selfHistory.push({ id: lastReplyId, tsMs: now0 + step * 1000 });
    plan.noteDeliveredReplyIds([lastReplyId]);
    if (sawWindDown) break;
  }

  assert.equal(sawWindDown, true, "Expected topic thread to reach windDown naturally");
  assert.equal(tracker.getSnapshot(scope)[0]?.closed, true);

  // Passive P2 follow-up on the closed thread is rested
  const passiveFollow = tracker.planTurn({
    scopeKey: scope,
    isGroup: true,
    explicitHumanAtOrName: false,
    quotedMsgId: lastReplyId,
    combinedUserText: "哈哈哈好的",
    hasMediaOrCard: false,
    recentSelfMsgs: selfHistory,
    nowMs: now0 + 15_000,
  });
  assert.equal(passiveFollow.shouldRestClosedThread, true);

  // Explicit @ with a brand-new question is NOT rested
  const explicitAt = tracker.planTurn({
    scopeKey: scope,
    isGroup: true,
    explicitHumanAtOrName: true,
    quotedMsgId: lastReplyId,
    combinedUserText: "那如果用 --permission 启动子进程需要注意什么？",
    hasMediaOrCard: false,
    recentSelfMsgs: selfHistory,
    nowMs: now0 + 16_000,
  });
  assert.equal(explicitAt.shouldRestClosedThread, false);
});

test("v2.9.0-3: PendingDrawDeliveryStore + qq_resend_pending_image retains failed OneBot artwork delivery for 0-cost requester recovery and blocks other users", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v290-pdraw-"));
  let db: RuntimeDB | null = null;
  try {
    const configMgr = new ConfigManager(PROJECT_ROOT, {
      preferExample: true,
      skipAgentMirrorSync: true,
    });
    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    const agentHome = path.join(tmp, "agent-home");
    const genRoot = path.join(tmp, "generated");
    const drawingMgr = new DrawingManager(genRoot, { allowLegacySeed: false });
    const scopeGenDir = path.join(drawingMgr.generatedRootDir, "group_80000001");
    fs.mkdirSync(scopeGenDir, { recursive: true });
    const draftImgPath = path.join(scopeGenDir, "masterpiece.png");
    fs.writeFileSync(draftImgPath, ONE_PX_PNG);

    let onebotHealthy = false;
    const sentSegments: OneBotSegment[][] = [];
    const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr, db, mediaResolver });
    onebot.sendGroupSegments = async (_gid, segs) => {
      if (!onebotHealthy) {
        return { ok: false, messageId: "", definitiveReject: false, error: "OneBot upload timeout" };
      }
      sentSegments.push(segs);
      return { ok: true, messageId: `delivered_${sentSegments.length}` };
    };

    const qqMcp = new QqMcpService({
      configMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
      drawingMgr,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), configMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(configMgr, tmp)),
    });

    // 1. Initial qq_send_image fails on OneBot timeout -> retained in PendingDrawDeliveryStore!
    const turnAuthor = makeTurn({
      turnId: "turn_draw_fail_1",
      triggerSenderId: "70000001",
      triggerMsgId: "91001",
      inspectedImagePaths: [fs.realpathSync(draftImgPath)],
    });
    const firstSend = await router.dispatchToolCall(turnAuthor, "qq_send_image", {
      image_path: draftImgPath,
      caption: "画好啦！",
    });
    assert.equal(firstSend.isError, true);
    assert.match(firstSend.text, /免重画补领箱/);
    assert.equal(qqMcp.pendingDrawDeliveries.size, 1);

    // 2. Different group member (70000099) cannot claim 70000001's retained drawing!
    onebotHealthy = true;
    const turnOtherUser = makeTurn({
      turnId: "turn_steal_1",
      triggerSenderId: "70000099",
      triggerMsgId: "91002",
    });
    const stealAttempt = await router.dispatchToolCall(turnOtherUser, "qq_resend_pending_image", {});
    assert.equal(stealAttempt.isError, true);
    assert.equal(sentSegments.length, 0);

    // 3. Original requester (70000001) claims & delivers in 0 regeneration steps!
    const turnAuthorRetry = makeTurn({
      turnId: "turn_resend_ok_1",
      triggerSenderId: "70000001",
      triggerMsgId: "91003",
    });
    const resendOk = await router.dispatchToolCall(turnAuthorRetry, "qq_resend_pending_image", {});
    assert.equal(resendOk.isError, false, resendOk.text);
    assert.match(resendOk.text, /零算力秒级补发/);
    assert.equal(sentSegments.length, 1);
    assert.equal(qqMcp.pendingDrawDeliveries.size, 0, "Consumed entry must be removed after confirmation");
  } finally {
    db?.close();
    cleanupTmp(tmp);
  }
});

test("v2.9.0-4: SingleFlight & MediaResolver deduplicate concurrent downloads while isolating per-caller AbortSignal cancellation", async () => {
  // 1. Direct SingleFlight unit check: 1 caller aborts -> flight continues for 2nd caller; all abort -> shared signal aborts
  const sf = new SingleFlight<string, string>();
  let underlyingRuns = 0;
  let sharedAborted = false;
  let releaseFlight!: () => void;
  const gate = new Promise<void>((r) => {
    releaseFlight = r;
  });

  const c1 = new AbortController();
  const c2 = new AbortController();

  const p1 = sf.run(
    "k1",
    async (sharedSig) => {
      underlyingRuns += 1;
      sharedSig.addEventListener("abort", () => {
        sharedAborted = true;
      });
      await gate;
      return "DONE_VALUE";
    },
    c1.signal,
  );
  const p2 = sf.run("k1", async () => "SHOULD_NOT_RUN", c2.signal);

  c1.abort("caller_1_recalled");
  await assert.rejects(p1, /caller_1_recalled|Abort/);
  assert.equal(sharedAborted, false, "Underlying flight must stay alive while caller 2 is still waiting");
  releaseFlight();
  assert.equal(await p2, "DONE_VALUE");
  assert.equal(underlyingRuns, 1);

  // When sole caller aborts, underlying sharedSignal aborts immediately and new caller starts fresh flight
  let secondSharedAborted = false;
  const c3 = new AbortController();
  const p3 = sf.run(
    "k2",
    async (sharedSig) => {
      sharedSig.addEventListener("abort", () => {
        secondSharedAborted = true;
      });
      await new Promise(() => {});
      return "NEVER";
    },
    c3.signal,
  );
  c3.abort("sole_waiter_aborted");
  await assert.rejects(p3);
  assert.equal(secondSharedAborted, true);
  assert.equal(sf.has("k2"), false);

  // 2. MediaResolver.materializeAvatar concurrent deduplication check
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v290-sf-"));
  let db: RuntimeDB | null = null;
  try {
    const configMgr = new ConfigManager(PROJECT_ROOT, {
      preferExample: true,
      skipAgentMirrorSync: true,
    });
    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    let httpFetches = 0;
    const resolver = new MediaResolver({
      configMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
      fetchImpl: (async () => {
        httpFetches += 1;
        await new Promise((r) => setTimeout(r, 25));
        return new Response(ONE_PX_PNG, { headers: { "Content-Type": "image/png" } });
      }) as typeof fetch,
    });

    const [a, b] = await Promise.all([
      resolver.materializeAvatar({ scopeKey: "group:80000001", targetKind: "user", targetId: "70000001" }),
      resolver.materializeAvatar({ scopeKey: "group:80000001", targetKind: "user", targetId: "70000001" }),
    ]);
    assert.equal(a.ok && b.ok, true);
    assert.equal(httpFetches, 1, "Concurrent identical avatar materializations must share 1 fetch");
  } finally {
    db?.close();
    cleanupTmp(tmp);
  }
});

test("v2.9.0-5: WebUI overview exposes instanceId & inFlightWork audit and POST /api/webui/ops/restart returns 202 with CSRF protection", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v290-webui-"));
  let srv: http.Server | null = null;
  let db: RuntimeDB | null = null;
  let turnQueue: TurnQueue | null = null;
  try {
    fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
    srv = http.createServer();
    await new Promise<void>((r) => srv!.listen(0, "127.0.0.1", r));
    const port = (srv.address() as { port: number }).port;

    const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
    fs.writeFileSync(
      path.join(tmp, "config", "config.toml"),
      origToml.replace("daemon_ipc_port = 18790", `daemon_ipc_port = ${port}`),
      "utf8",
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
      path.join(tmp, "config", "persona", "agent.md"),
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
      path.join(tmp, "config", "persona", "attention_rules.md"),
    );

    const configMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    const memRoot = path.join(tmp, "memory");
    const agentHome = path.join(tmp, "agent-home");
    const gate4b = new Local4BGate(configMgr, tmp);
    const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr, db, mediaResolver });
    const activityBus = new ActivityBus(30);
    const dummyDriver: AgentDriver = {
      async executeTurn(): Promise<TurnExecutionResult> {
        throw new Error("unused");
      },
      async runOneShotJson<T>(): Promise<T> {
        throw new Error("unused");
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
    turnQueue = new TurnQueue({
      configMgr,
      db,
      driver: dummyDriver,
      hardGuard: new HardGuard(),
      gate4b,
      memoryRoot: memRoot,
      activityBus,
    });
    const grokSync = new GrokFeedSync({
      configMgr,
      db,
      onebot,
      driver: dummyDriver,
      memoryRoot: memRoot,
      stateDir: tmp,
    });
    const sleepRunner = new SleepRunner({
      configMgr,
      db,
      driver: dummyDriver,
      memoryRoot: memRoot,
      agentHomeDir: agentHome,
    });

    let restartTriggered = 0;
    const webUi = new WebUiController({
      rootDir: tmp,
      memoryRoot: memRoot,
      stickersDir: path.join(tmp, "stickers"),
      configMgr,
      db,
      driver: dummyDriver,
      onebot,
      gate4b,
      turnQueue,
      grokSync,
      sleepRunner,
      activityBus,
      startedAtMs: Date.now(),
      instanceId: "inst_v290_demo_01",
      getInFlightExtra: () => ({ heavyTasks: 2, browserGameActive: true }),
      restartHandler: () => {
        restartTriggered += 1;
      },
    });

    srv.on("request", (req, res) => {
      void webUi.handleRequest(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    const ovResp = await fetch(`http://127.0.0.1:${port}/api/webui/overview`, {
      headers: { "X-BotAgy-Token": webUi.csrfToken },
    });
    assert.equal(ovResp.status, 200);
    const ov = (await ovResp.json()) as {
      instanceId: string;
      canRestart: boolean;
      inFlightWork: { heavyTasks: number; browserGameActive: boolean };
    };
    assert.equal(ov.instanceId, "inst_v290_demo_01");
    assert.equal(ov.canRestart, true);
    assert.equal(ov.inFlightWork.heavyTasks, 2);
    assert.equal(ov.inFlightWork.browserGameActive, true);

    // Without CSRF -> 403
    const noCsrf = await fetch(`http://127.0.0.1:${port}/api/webui/ops/restart`, {
      method: "POST",
    });
    assert.equal(noCsrf.status, 403);

    // Valid CSRF -> 202 Accepted + triggers restartHandler asynchronously
    const restartResp = await fetch(`http://127.0.0.1:${port}/api/webui/ops/restart`, {
      method: "POST",
      headers: {
        "X-BotAgy-Token": webUi.csrfToken,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    assert.equal(restartResp.status, 202);
    const rJson = (await restartResp.json()) as {
      ok: boolean;
      restarting: boolean;
      instanceId: string;
    };
    assert.equal(rJson.ok, true);
    assert.equal(rJson.restarting, true);
    assert.equal(rJson.instanceId, "inst_v290_demo_01");

    await new Promise((r) => setTimeout(r, 180));
    assert.equal(restartTriggered, 1);
  } finally {
    if (srv) srv.close();
    turnQueue?.stop();
    db?.close();
    cleanupTmp(tmp);
  }
});
