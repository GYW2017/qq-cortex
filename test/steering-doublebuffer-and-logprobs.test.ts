import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import {
  extractBinaryWakeProbabilityFromLogprobs,
  Local4BGate,
} from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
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

test("1. PreInvocation Mid-Turn Steering: injects same-sender clarification mid-turn, rolls back unconsumed late injections to next turn, and returns terminate on recall", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-steer-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    cfgMgr.snapshot.config.gate.p1_merge_ms = 50;
    cfgMgr.snapshot.config.limits.group_debounce_ms = 50;
    const stateDir = path.join(tmp, "state");
    const memRoot = path.join(tmp, "memory");
    const gate4b = new Local4BGate(cfgMgr, stateDir);

    const executedPrompts: string[] = [];
    let turnHook: ((turnAuth: ActiveTurnAuth) => Promise<void>) | undefined;

    const mockDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(_scopeKey, promptText, turnAuth): Promise<TurnExecutionResult> {
        executedPrompts.push(promptText);
        if (turnHook) {
          const fn = turnHook;
          turnHook = undefined;
          await fn(turnAuth);
        } else {
          turnAuth.outboundBubbles += 1;
          turnAuth.outboundChars += 20;
        }
        return {
          conversationId: "conv_steer_1",
          monologueText: "ok",
          lastStepContextTokens: 4200,
          cumulativeInputTokens: 4200,
          durationMs: 25,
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

    const queue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: mockDriver,
      hardGuard: new HardGuard(),
      gate4b,
      memoryRoot: memRoot,
    });
    queue.start();

    // Case A: Mid-turn same-sender clarification is injected via PreInvocation and consumed in the same turn
    let capturedSteerText = "";
    let updatedTriggerMsgId = "";
    turnHook = async (turnAuth) => {
      // Simulate upfront ack already sent on invocation 0
      turnAuth.outboundBubbles = 1;
      turnAuth.outboundChars = 18;
      turnAuth.upfrontAckChars = 18;

      // Same speaker sends follow-up clarification WITHOUT @小助手 while tool is running
      queue.handleInbound({
        scopeKey: "group:200000001",
        isGroup: true,
        groupId: "200000001",
        platformMsgId: "m_followup_same_sender",
        senderId: "100000103",
        senderName: "小夏",
        rawText: "不对，看右下角第三列就行",
        renderedText: "不对，看右下角第三列就行",
        mentionsSelf: false,
        mentionedUserIds: [],
        replyToMsgId: "",
        replyToSenderId: "",
        mediaIds: [],
        tsMs: Date.now(),
      });

      // invocationNum=0 must be a no-op; invocationNum=1 pulls the follow-up!
      assert.deepEqual(queue.handlePreInvocation("group:200000001", turnAuth, 0), {});
      const steerRes = queue.handlePreInvocation("group:200000001", turnAuth, 1);
      capturedSteerText = steerRes.injectSteps?.[0]?.userMessage ?? "";
      updatedTriggerMsgId = turnAuth.triggerMsgId;

      // Model sees injected message and sends final answer bubble -> consumed!
      turnAuth.outboundBubbles = 2;
      turnAuth.outboundChars = 120;
    };

    queue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "m_initial_1",
      senderId: "100000103",
      senderName: "小夏",
      rawText: "@小助手 帮我查下这张表",
      renderedText: "@小助手 帮我查下这张表",
      mentionsSelf: true,
      mentionedUserIds: ["100000002"],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: Date.now(),
    });

    await new Promise((r) => setTimeout(r, 160));
    assert.equal(executedPrompts.length, 1, "Consumed steered message must NOT spawn a redundant 2nd turn");
    assert.match(capturedSteerText, /运行中实时插话补充/);
    assert.match(capturedSteerText, /不对，看右下角第三列就行/);
    assert.equal(updatedTriggerMsgId, "m_followup_same_sender");

    // Case B: Steered P1 message arrives right as turn is closing (no bubble sent after injection) -> rolled back & executed in immediate next turn!
    turnHook = async (turnAuth) => {
      turnAuth.outboundBubbles = 1;
      turnAuth.outboundChars = 35;

      queue.handleInbound({
        scopeKey: "group:200000001",
        isGroup: true,
        groupId: "200000001",
        platformMsgId: "m_late_unconsumed",
        senderId: "99887766",
        senderName: "阿风",
        rawText: "@小助手 顺便帮我查下明天上海天气",
        renderedText: "@小助手 顺便帮我查下明天上海天气",
        mentionsSelf: true,
        mentionedUserIds: ["100000002"],
        replyToMsgId: "",
        replyToSenderId: "",
        mediaIds: [],
        tsMs: Date.now(),
      });

      const lateSteer = queue.handlePreInvocation("group:200000001", turnAuth, 2);
      assert.equal(lateSteer.injectSteps?.length, 1);
      // Model finishes WITHOUT sending any new bubble after outboundBubbles=1!
    };

    queue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "m_turn2_start",
      senderId: "100000103",
      senderName: "小夏",
      rawText: "@小助手 谢谢啦",
      renderedText: "@小助手 谢谢啦",
      mentionsSelf: true,
      mentionedUserIds: ["100000002"],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: Date.now(),
    });

    await new Promise((r) => setTimeout(r, 200));
    assert.equal(
      executedPrompts.length,
      3,
      "Unconsumed late-steered P1 request must be rolled back and immediately executed in a fresh turn",
    );
    assert.match(executedPrompts[2]!, /顺便帮我查下明天上海天气/);

    // Case C: Cancelled / recalled turn returns terminationBehavior='terminate'
    const cancelledTurn = {
      scopeKey: "group:200000001",
      turnId: "t_cancelled",
      procGen: "pg_x",
      conversationId: "conv_x",
      isGroup: true,
      triggerMsgId: "m_x",
      triggeredByHumanAt: true,
      targetIsPeerBot: false,
      webSearchCount: 0,
      usedBrowserSubagent: false,
      outboundChars: 0,
      outboundBubbles: 0,
      configVersion: 1,
      cancelled: true,
    } satisfies ActiveTurnAuth;
    assert.deepEqual(queue.handlePreInvocation("group:200000001", cancelledTurn, 1), {
      injectSteps: [],
      terminationBehavior: "terminate",
    });

    queue.stop();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Double-Buffered Hot-Chat SleepRunner: distills over-threshold hot scope without 60s idle wait, preserves transitional messages arriving during distillation, and schedules seamless turn-boundary rotation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-doublebuf-sleep-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const memRoot = path.join(tmp, "memory");
    const agentHome = path.join(tmp, "agent-home");

    // Insert 6 pre-snapshot messages in a hot group active just 1 second ago!
    const nowMs = Date.now();
    for (let i = 1; i <= 6; i++) {
      db.insertMessage({
        scope_key: "group:200000003",
        platform_msg_id: `hot_m_${i}`,
        sender_id: "100000106",
        sender_name: "老张",
        is_bot: 0,
        is_self: 0,
        raw_text: `热聊讨论华语专辑与负重引体第 ${i} 句`,
        rendered_text: `热聊讨论华语专辑与负重引体第 ${i} 句`,
        media_json: "[]",
        ts_ms: nowMs - (7 - i) * 1000,
      });
    }
    db.upsertScopeSession({
      scope_key: "group:200000003",
      conversation_id: "conv_hot_150k",
      model_id: "gemini-4-neon-high",
      persona_hash: cfgMgr.snapshot.personaHash,
      last_context_tokens: 150_000, // >= context_token_threshold (120k)
      cumulative_input_tokens: 380_000,
      last_active_ms: nowMs - 1000, // Active 1s ago (would have been skipped by old 60s idle guard!)
      last_sleep_ms: 0,
    });

    let workerBusy = true;
    let scheduledSleepMs = 0;
    const distillGate = Promise.withResolvers<void>();

    const doubleBufDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(): Promise<TurnExecutionResult> {
        return {
          conversationId: "conv_hot_150k",
          monologueText: "ok",
          lastStepContextTokens: 152_000,
          cumulativeInputTokens: 390_000,
          durationMs: 20,
          timedOut: false,
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        await distillGate.promise;
        return {
          group_working_note: "群友近期热聊 A-Lin 新专辑制作班底以及 61kg 挂 15kg 负重引体训练容量。",
          people_updates: [
            {
              qq: "100000106",
              display_name: "老张",
              basic_impression: "关注华语流行金曲奖与街头健身力量训练。",
              group_note: "背日做 15kg 负重引体 4 组 6 次，爱聊华语女歌手新专。",
            },
          ],
          diary_entry: "",
        } as unknown as T;
      },
      async invalidateScopeConversation(): Promise<void> {
        throw new Error("Should use non-blocking scheduleScopeRotation instead of blocking invalidateScopeConversation");
      },
      async scheduleScopeRotation(scopeKey, _reason, sleepTimestampMs) {
        if (workerBusy) {
          scheduledSleepMs = sleepTimestampMs;
          return "scheduled_after_turn";
        }
        db.upsertScopeSession({
          scope_key: scopeKey,
          conversation_id: "",
          model_id: "gemini-4-neon-high",
          persona_hash: cfgMgr.snapshot.personaHash,
          last_context_tokens: 0,
          cumulative_input_tokens: 0,
          last_active_ms: Date.now(),
          last_sleep_ms: sleepTimestampMs,
        });
        return "rotated_idle";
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

    const sleepRunner = new SleepRunner({
      configMgr: cfgMgr,
      db,
      driver: doubleBufDriver,
      memoryRoot: memRoot,
      agentHomeDir: agentHome,
      backupRootDir: path.join(tmp, "backups"),
    });

    // Trigger reactive hot-chat distillation while live chat worker is busy!
    sleepRunner.notifyScopeContext("group:200000003", 150_000);
    await new Promise((r) => setTimeout(r, 20));

    // Transitional message 7 arrives WHILE background sleep-distiller is still running!
    db.insertMessage({
      scope_key: "group:200000003",
      platform_msg_id: "hot_m_transitional_7",
      sender_id: "100000106",
      sender_name: "老张",
      is_bot: 0,
      is_self: 0,
      raw_text: "蒸馏期间新发的过渡消息：那组间歇我下次改成两分半！",
      rendered_text: "蒸馏期间新发的过渡消息：那组间歇我下次改成两分半！",
      media_json: "[]",
      ts_ms: Date.now(),
    });

    // Release background distillation while live chat turn is still busy
    distillGate.resolve();
    await new Promise((r) => setTimeout(r, 60));

    assert.ok(scheduledSleepMs > 0, "Busy hot worker must receive non-blocking scheduled_after_turn rotation");
    const grpNotePath = path.join(memRoot, "public", "groups", "200000003.md");
    assert.ok(fs.existsSync(grpNotePath));
    assert.match(fs.readFileSync(grpNotePath, "utf8"), /负重引体训练容量/);

    // Messages 1..6 are marked distilled=1, while transitional message 7 remains undistilled (distilled=0)!
    const remainingUndistilled = db.getUndistilledMessages("group:200000003", 20);
    assert.equal(remainingUndistilled.length, 1);
    assert.equal(remainingUndistilled[0]!.platform_msg_id, "hot_m_transitional_7");

    // Simulate active turn finishing at boundary -> commits clean 0-token session rotation!
    workerBusy = false;
    await doubleBufDriver.scheduleScopeRotation!("group:200000003", "turn_end_commit", scheduledSleepMs);
    const rotated = db.getScopeSession("group:200000003");
    assert.equal(rotated?.conversation_id, "");
    assert.equal(rotated?.last_context_tokens, 0);
    assert.equal(rotated?.last_sleep_ms, scheduledSleepMs);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("3. Local4BGate 1-token top_logprobs fast cold prefilter: suppresses casual water-chat in 1 token and escalates high-P(wake) to full JSON topic extraction", async () => {
  const probsIgnore = extractBinaryWakeProbabilityFromLogprobs([
    {
      top_logprobs: [
        { token: "ignore", logprob: -0.04 },
        { token: "wake", logprob: -3.25 },
      ],
    },
  ]);
  assert.ok(probsIgnore);
  assert.ok(probsIgnore.pIgnore > 0.95);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-logprobs-gate-"));
  const reqBodies: Array<{ n_predict?: number; n_probs?: number; prompt?: string }> = [];
  let next1TokenLogprobs: Array<{ token: string; logprob: number }> = [];
  let nextFullJson = {
    action: "wake",
    confidence: 0.92,
    reason: "显卡驱动崩溃排障",
    summary: "RTX 5090 更新驱动后黑屏",
  };

  const mockLlama = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      n_predict?: number;
      n_probs?: number;
      prompt?: string;
    };
    reqBodies.push(parsed);
    res.writeHead(200, { "Content-Type": "application/json" });
    if (parsed.n_predict === 1) {
      res.end(
        JSON.stringify({
          content: next1TokenLogprobs[0]?.token ?? "ignore",
          completion_probabilities: [{ top_logprobs: next1TokenLogprobs }],
        }),
      );
      return;
    }
    res.end(JSON.stringify({ content: JSON.stringify(nextFullJson) }));
  });
  await new Promise<void>((r) => mockLlama.listen(0, "127.0.0.1", r));
  const port = (mockLlama.address() as { port: number }).port;

  try {
    fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
    const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
    fs.writeFileSync(
      path.join(tmp, "config", "config.toml"),
      origToml.replace('llama_url = "http://127.0.0.1:18791"', `llama_url = "http://127.0.0.1:${port}"`),
      "utf8",
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
      path.join(tmp, "config", "persona", "furry_dragon_agent.md"),
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
      path.join(tmp, "config", "persona", "attention_rules.md"),
    );

    const cfgMgr = new ConfigManager(tmp);
    cfgMgr.snapshot.config.gate.group_thresholds["200000002"] = 0.55;
    const gate = new Local4BGate(cfgMgr, path.join(tmp, "state"));

    // (a) Short casual cold water-chat -> suppressed in 1 single n_predict=1 call!
    next1TokenLogprobs = [
      { token: "ignore", logprob: -0.05 },
      { token: "wake", logprob: -3.1 },
    ];
    const r1 = await gate.evaluateGroupBatch({
      groupId: "200000002",
      mode: "cold",
      recentContext: [],
      newBatch: [
        {
          id: 1,
          scope_key: "group:200000002",
          platform_msg_id: "m_water_1",
          sender_id: "1001",
          sender_name: "路人甲",
          is_bot: 0,
          is_self: 0,
          raw_text: "今天中午吃顿好的",
          rendered_text: "今天中午吃顿好的",
          media_json: "[]",
          is_recalled: 0,
          distilled: 0,
          ts_ms: Date.now(),
        },
      ],
      recentMsgCountInWindow: 1,
      quotaMode: "normal",
    });
    assert.equal(r1.shouldSuppress, true);
    assert.equal(r1.reason, "gate_cold_logprobs_suppressed");
    assert.equal(reqBodies.length, 1);
    assert.equal(reqBodies[0]!.n_predict, 1);

    // (b) Short cold message where 1-token logprobs leans wake -> escalates to full JSON call for summary + wake!
    next1TokenLogprobs = [
      { token: "wake", logprob: -0.11 },
      { token: "ignore", logprob: -2.3 },
    ];
    const nowTs = Date.now();
    const r2 = await gate.evaluateGroupBatch({
      groupId: "200000002",
      mode: "cold",
      recentContext: [],
      newBatch: [
        {
          id: 2,
          scope_key: "group:200000002",
          platform_msg_id: "m_tech_2",
          sender_id: "1002",
          sender_name: "路人乙",
          is_bot: 0,
          is_self: 0,
          raw_text: "5090更新完驱动直接黑屏了",
          rendered_text: "5090更新完驱动直接黑屏了",
          media_json: "[]",
          is_recalled: 0,
          distilled: 0,
          ts_ms: nowTs,
        },
      ],
      recentMsgCountInWindow: 2,
      quotaMode: "normal",
      nowMs: nowTs,
    });
    assert.equal(r2.shouldWake, true);
    assert.equal(reqBodies.length, 3, "1-token prefilter + 1 full JSON escalation call");
    assert.equal(reqBodies[1]!.n_predict, 1);
    assert.equal(reqBodies[2]!.n_predict, 128);
    assert.equal(gate.getGroupTopic("200000002", nowTs)?.text, "RTX 5090 更新驱动后黑屏");
    assert.equal(gate.getStats().evaluated, 2, "Escalated evaluation must count as 1 logical batch evaluation");
  } finally {
    mockLlama.close();
    cleanupTmp(tmp);
  }
});
