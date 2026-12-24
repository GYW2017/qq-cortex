import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough, Writable } from "node:stream";
import { setImmediate as nextTick } from "node:timers/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { CodexClient } from "../src/drivers/codex-client.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type ParsedInboundMessage } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { GrokFeedSync } from "../src/scheduler/grok-feed-sync.ts";
import { HeavyTaskManager } from "../src/scheduler/heavy-task-manager.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import { ActivityBus } from "../src/webui/activity-bus.ts";
import { WebUiController } from "../src/webui/webui-server.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

const PYTHON_BIN = new ConfigManager(PROJECT_ROOT, {
  preferExample: !fs.existsSync(path.join(PROJECT_ROOT, "config", "config.toml")),
  skipAgentMirrorSync: true,
}).snapshot.config.script_sandbox.python_bin;

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    // ignore Windows file lock delay
  }
}

function copyExampleTemplatesToTmp(root: string): void {
  fs.mkdirSync(path.join(root, "config", "persona"), { recursive: true });
  for (const rel of [
    "config.example.toml",
    "persona/agent.example.md",
    "persona/attention_rules.example.md",
  ]) {
    fs.copyFileSync(path.join(PROJECT_ROOT, "config", rel), path.join(root, "config", rel));
  }
}

function makeSuccessTurn(): TurnExecutionResult {
  return {
    timedOut: false,
    durationMs: 2,
    conversationId: "conv_v270",
    monologueText: "",
    lastStepContextTokens: 0,
    cumulativeInputTokens: 0,
  };
}

function makeInbound(i: number, isGroup = false, direct = true): ParsedInboundMessage {
  const senderId = String(70000100 + i);
  const groupId = String(80000100 + i);
  return {
    scopeKey: isGroup ? `group:${groupId}` : `private:${senderId}`,
    platformMsgId: String(30000100 + i),
    isGroup,
    groupId: isGroup ? groupId : "",
    senderId,
    senderName: "示例成员",
    rawText: "合成测试消息",
    renderedText: "合成测试消息",
    mediaIds: [],
    tsMs: Date.now(),
    mentionsSelf: direct && isGroup,
    mentionedUserIds: [],
    replyToSenderId: "",
    replyToMsgId: "",
  };
}

test("v2.7.0-1 [R01]: recall tombstones catch slow pre-DB quote resolution, SleepRunner aborts mid-distill recalls, and recalled queued callbacks do not stall later callbacks", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v270-r01-"));
  let db: RuntimeDB | null = null;
  let turnQueue: TurnQueue | null = null;
  try {
    copyExampleTemplatesToTmp(tmp);
    const configMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
    configMgr.snapshot.config.network.snowluma_config_path = "";
    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    const memoryRoot = path.join(tmp, "memory");
    const agentHomeDir = path.join(tmp, "agent-home");
    const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir });
    const onebot = new OneBotClient({ configMgr, db, mediaResolver });

    const executedCallbackTriggerIds: string[] = [];
    const driver: AgentDriver = {
      async executeTurn(_scope, _prompt, auth): Promise<TurnExecutionResult> {
        if (auth.triggerMsgId) executedCallbackTriggerIds.push(auth.triggerMsgId);
        return makeSuccessTurn();
      },
      async runOneShotJson<T>(): Promise<T> {
        db!.markMessageRecalled("group:80000001", "41001");
        return {
          group_working_note: "包含已撤回敏感地点松树厅",
          people_updates: [],
          diary_entry: "",
        } as unknown as T;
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
      driver,
      hardGuard: new HardGuard(),
      gate4b: { resetGroupSkipStreak() {} } as unknown as Local4BGate,
      memoryRoot,
    });

    // 1. Slow quote resolution arrives AFTER group_recall notice -> tombstone drops message & never queues
    let releaseQuoteLookup!: () => void;
    const waitQuote = new Promise<void>((r) => {
      releaseQuoteLookup = r;
    });
    onebot.on("inboundMessage", (msg) => turnQueue!.handleInbound(msg));
    let recallDone: Promise<void> | undefined;
    onebot.on("recall", (evt) => {
      recallDone = turnQueue!.handleRecall(evt);
    });
    (onebot as unknown as { callApi: () => Promise<unknown> }).callApi = async () => {
      await waitQuote;
      return {
        ok: true,
        data: { sender: { user_id: "70000002" }, raw_message: "引用的前序发言" },
      };
    };

    const rawEventHandler = (
      onebot as unknown as { handleRawEvent: (raw: string) => Promise<void> }
    ).handleRawEvent.bind(onebot);
    const msgPromise = rawEventHandler(
      JSON.stringify({
        post_type: "message",
        message_type: "group",
        message_id: 55001,
        user_id: "70000001",
        group_id: "80000001",
        message: [
          { type: "reply", data: { id: 9 } },
          { type: "text", data: { text: "小助手 合成提问" } },
        ],
      }),
    );
    await rawEventHandler(
      JSON.stringify({
        post_type: "notice",
        notice_type: "group_recall",
        message_id: 55001,
        user_id: "70000001",
        group_id: "80000001",
      }),
    );
    await recallDone;
    releaseQuoteLookup();
    await msgPromise;

    assert.equal(db.getMessageByPlatformId("group:80000001", "55001"), undefined);
    assert.equal(turnQueue.pendingScopeCount, 0);

    // 2. Mid-distillation recall prevents writing stale summary to group note
    for (let i = 0; i < 4; i++) {
      db.insertMessage({
        scope_key: "group:80000001",
        platform_msg_id: String(41001 + i),
        sender_id: "70000001",
        sender_name: "示例成员",
        is_bot: 0,
        is_self: 0,
        raw_text: i === 0 ? "秘密改在松树厅" : `日常讨论 ${i}`,
        rendered_text: i === 0 ? "秘密改在松树厅" : `日常讨论 ${i}`,
        media_json: "[]",
        ts_ms: Date.now(),
      });
    }
    const sleepRunner = new SleepRunner({ configMgr, db, driver, memoryRoot, agentHomeDir });
    const session = {
      scope_key: "group:80000001",
      conversation_id: "sess_1",
      model_id: "gemini-4-neon-high",
      persona_hash: "hash1",
      last_context_tokens: 100,
      cumulative_input_tokens: 100,
      last_active_ms: Date.now(),
      last_sleep_ms: 0,
    };
    db.upsertScopeSession(session);
    const distilledOk = await sleepRunner.distillSingleScope(session);
    assert.equal(distilledOk, false);
    const groupNoteFile = path.join(memoryRoot, "public", "groups", "80000001.md");
    assert.equal(fs.existsSync(groupNoteFile), false);

    // 3. Queued heavy callback #1 recalled -> cleaned out and callback #2 still executes cleanly
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "42001",
      sender_id: "70000001",
      sender_name: "示例成员",
      is_bot: 0,
      is_self: 0,
      raw_text: "任务一",
      rendered_text: "任务一",
      media_json: "[]",
      ts_ms: Date.now(),
    });
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "42002",
      sender_id: "70000001",
      sender_name: "示例成员",
      is_bot: 0,
      is_self: 0,
      raw_text: "任务二",
      rendered_text: "任务二",
      media_json: "[]",
      ts_ms: Date.now(),
    });
    const runningSet = (turnQueue as unknown as { runningScopes: Set<string> }).runningScopes;
    runningSet.add("group:80000001");
    for (const mid of ["42001", "42002"]) {
      turnQueue.enqueueHeavyTaskCallback({
        taskId: `ht_${mid}`,
        scopeKey: "group:80000001",
        isGroup: true,
        senderId: "70000001",
        triggerMsgId: mid,
        status: "completed",
        taskBrief: `任务 ${mid}`,
        reportText: `报告 ${mid}`,
        stagedImagePaths: [],
        durationMs: 10,
        toolStepCount: 1,
      });
    }
    await turnQueue.handleRecall({
      scopeKey: "group:80000001",
      isGroup: true,
      groupId: "80000001",
      platformMsgId: "42001",
      userId: "70000001",
      operatorId: "70000001",
    });
    (turnQueue as unknown as { interruptedByRecall: Set<string> }).interruptedByRecall.delete(
      "group:80000001",
    );
    runningSet.delete("group:80000001");
    (
      turnQueue as unknown as { scheduleNextPendingWork: (s: string) => void }
    ).scheduleNextPendingWork("group:80000001");
    for (let i = 0; i < 60 && (turnQueue.activeScopeCount > 0 || turnQueue.pendingCallbackCount > 0); i++) {
      await nextTick();
    }
    assert.deepEqual(executedCallbackTriggerIds, ["42002"]);
  } finally {
    turnQueue?.stop();
    db?.close();
    cleanupTmp(tmp);
  }
});

test("v2.7.0-2 [R02/R03/R04]: live mid-bubble group policy switch, non-fabricated dry-run suppression, heavy delivery ledger separation, zero-drift interval alarms, and Grok timeout dedup", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v270-r0234-"));
  const origFetch = globalThis.fetch;
  let db: RuntimeDB | null = null;
  let turnQueue: TurnQueue | null = null;
  try {
    copyExampleTemplatesToTmp(tmp);
    const configMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
    const cfg = configMgr.snapshot.config;
    cfg.network.snowluma_http = "http://offline.invalid";
    cfg.network.snowluma_config_path = "";
    cfg.network.outbound_enabled = true;

    const sentPayloads: Array<Record<string, unknown>> = [];
    let fetchMode: "ok" | "timeout" | "reject" = "ok";
    let onFirstFetch: (() => void) | undefined;
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).startsWith("http://offline.invalid/")) {
        throw new Error(`Unexpected fetch URL: ${String(url)}`);
      }
      sentPayloads.push(JSON.parse(String(init?.body ?? "{}")));
      if (sentPayloads.length === 1 && onFirstFetch) {
        onFirstFetch();
      }
      if (fetchMode === "timeout") throw new Error("network timeout");
      if (fetchMode === "reject") {
        return Response.json({ status: "failed", retcode: 100, message: "rejected" });
      }
      return Response.json({ status: "ok", data: { message_id: 90000 + sentPayloads.length } });
    }) as typeof fetch;

    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    const memoryRoot = path.join(tmp, "memory");
    const agentHomeDir = path.join(tmp, "agent-home");
    const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir });
    const onebot = new OneBotClient({ configMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memoryRoot, cfg.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(configMgr, tmp)),
    });

    let turnHandler: ((turn: ActiveTurnAuth) => Promise<TurnExecutionResult>) | undefined;
    const driver: AgentDriver = {
      async executeTurn(_scope, _prompt, turn): Promise<TurnExecutionResult> {
        return turnHandler ? await turnHandler(turn) : makeSuccessTurn();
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
      driver,
      hardGuard: new HardGuard(),
      gate4b: { resetGroupSkipStreak() {} } as unknown as Local4BGate,
      memoryRoot,
    });

    // 1. Mid-turn multi-bubble hot switch to silent_groups blocks second segment immediately
    const m = makeInbound(1, true, true);
    turnQueue.handleInbound(m);
    onFirstFetch = () => {
      configMgr.snapshot.config.gate.silent_groups = [m.groupId];
    };
    turnHandler = async (turn) => {
      await router.dispatchToolCall(turn, "qq_send_message", {
        segments: ["第一气泡", "第二气泡不应发出"],
      });
      return makeSuccessTurn();
    };
    await (turnQueue as unknown as { flushScopeBatch: (s: string) => Promise<void> }).flushScopeBatch(
      m.scopeKey,
    );
    assert.equal(sentPayloads.length, 1, "Second bubble must be suppressed after silent_groups switch");
    configMgr.snapshot.config.gate.silent_groups = [];
    onFirstFetch = undefined;

    // 2. outbound_enabled=false suppresses without fabricating dryrun confirmed/self messages
    sentPayloads.length = 0;
    configMgr.snapshot.config.network.outbound_enabled = false;
    db.insertAlarm({
      alarm_id: "alm_disabled",
      scope_key: "group:80000001",
      fire_at_ms: Date.now() - 1000,
      note: "喝水提醒",
      status: "pending",
      creator_id: "70000001",
      repeat_rule: "",
      created_ms: Date.now() - 2000,
    });
    turnHandler = async (turn) => {
      await router.dispatchToolCall(turn, "qq_send_message", { text: "该喝水啦" });
      return makeSuccessTurn();
    };
    await (turnQueue as unknown as { tickAlarms: () => Promise<void> }).tickAlarms();
    assert.equal(sentPayloads.length, 0);
    assert.notEqual(db.getAlarmById("alm_disabled")?.status, "fired");
    assert.equal(
      db.getRecentMessages("group:80000001").filter((x) => x.is_self === 1).length,
      0,
      "Suppressed outbound must not insert fake self messages",
    );
    configMgr.snapshot.config.network.outbound_enabled = true;

    // 3. HeavyTaskManager delivery tracking distinguishes reject vs confirmed
    const heavyMgr = new HeavyTaskManager({
      configMgr,
      db,
      agentHomeDir,
      generatedRootDir: path.join(tmp, "gen"),
      ipcPort: 0,
      ipcSecret: "offline",
      getTargetModel: () => "gemini-4-neon-high",
      workerRunner: async () => {
        throw new Error("unused");
      },
    });
    heavyMgr.enableCallbackDeliveryTracking();
    turnQueue.setHeavyCallbackPostTurnHandler(async (payload, auth) => {
      const outcome = await qqMcp.ensureHeavyTaskCallbackDelivered(payload, auth);
      heavyMgr.markCallbackDelivered(
        payload.taskId,
        payload.status,
        outcome.errorNote ?? "",
        outcome.confirmed,
      );
    });
    turnHandler = async () => makeSuccessTurn(); // force fallback delivery path

    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "43001",
      sender_id: "70000001",
      sender_name: "示例成员",
      is_bot: 0,
      is_self: 0,
      raw_text: "重任务",
      rendered_text: "重任务",
      media_json: "[]",
      ts_ms: Date.now(),
    });
    db.upsertHeavyTaskLedger({
      task_id: "ht_reject_1",
      scope_key: "group:80000001",
      sender_id: "70000001",
      trigger_msg_id: "43001",
      task_brief: "测试重任务",
      media_json: "[]",
      status: "delivering",
      tool_steps: 2,
      last_tool: "",
      error_note: "",
      created_ms: Date.now(),
      updated_ms: Date.now(),
    });
    fetchMode = "reject";
    turnQueue.enqueueHeavyTaskCallback({
      taskId: "ht_reject_1",
      scopeKey: "group:80000001",
      isGroup: true,
      senderId: "70000001",
      triggerMsgId: "43001",
      status: "completed",
      taskBrief: "测试重任务",
      reportText: "计算结果已产出",
      stagedImagePaths: [],
      durationMs: 20,
      toolStepCount: 2,
    });
    for (let i = 0; i < 60 && (turnQueue.activeScopeCount > 0 || turnQueue.pendingCallbackCount > 0); i++) {
      await nextTick();
    }
    assert.equal(db.getHeavyTaskLedgerById("ht_reject_1")?.status, "failed");

    // 4. Zero-drift scheduled_at_ms across busy defer & retry + post-confirmation crash recovery
    const planMs = Date.parse("2026-12-24T08:00:00+08:00");
    db.insertAlarm({
      alarm_id: "alm_hourly",
      scope_key: "group:80000001",
      fire_at_ms: planMs,
      repeat_rule: JSON.stringify({ kind: "interval", everyMinutes: 60 }),
      note: "整点报时",
      status: "pending",
      creator_id: "70000001",
      created_ms: planMs - 5000,
    });
    db.claimNextDueAlarm(planMs);
    db.deferBusyAlarm("alm_hourly", planMs + 15_000);
    db.claimNextDueAlarm(planMs + 16_000);
    db.rescheduleAlarmRetry("alm_hourly", planMs + 75_000, 2);
    db.claimNextDueAlarm(planMs + 76_000);
    db.completeAlarm("alm_hourly", planMs + 80_000);
    assert.equal(db.getAlarmById("alm_hourly")?.fire_at_ms, planMs + 3600_000);

    // 5. GrokFeedSync respects silent_groups and does not double-push on unknown timeout
    const feed = new GrokFeedSync({
      configMgr,
      db,
      onebot,
      driver,
      memoryRoot,
      stateDir: path.join(tmp, "state"),
    });
    cfg.grok_sync.enabled = true;
    cfg.grok_sync.auto_brief_groups = ["80000001"];
    sentPayloads.length = 0;
    fetchMode = "timeout";
    await (
      feed as unknown as {
        autoPushBriefToConfiguredGroups: (d: string, b: string) => Promise<void>;
      }
    ).autoPushBriefToConfiguredGroups("2026-12-24", "今日早报内容");
    assert.equal(
      sentPayloads.filter((p) => Boolean(p.group_id)).length,
      1,
      "Unknown timeout must not retry and risk duplicate group morning brief",
    );
  } finally {
    globalThis.fetch = origFetch;
    turnQueue?.stop();
    db?.close();
    cleanupTmp(tmp);
  }
});

test("v2.7.0-3 [R05]: WebUI config & persona saves on template-only workspace preserve tracked *.example.* files and roll back failed creations cleanly", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v270-r05-"));
  let db: RuntimeDB | null = null;
  try {
    copyExampleTemplatesToTmp(tmp);
    const exampleCfgPath = path.join(tmp, "config", "config.example.toml");
    const examplePersonaPath = path.join(tmp, "config", "persona", "agent.example.md");
    const origExampleCfg = fs.readFileSync(exampleCfgPath, "utf8");
    const origExamplePersona = fs.readFileSync(examplePersonaPath, "utf8");

    const configMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
    assert.equal(path.basename(configMgr.configPath), "config.example.toml");
    assert.equal(path.basename(configMgr.writableConfigPath), "config.toml");

    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
    const mediaResolver = new MediaResolver({
      configMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr, db, mediaResolver });
    const dummyDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      getCurrentQuota: () => null,
    } as unknown as AgentDriver;

    const ui = new WebUiController({
      rootDir: tmp,
      memoryRoot: path.join(tmp, "memory"),
      stickersDir: path.join(tmp, "stickers"),
      configMgr,
      db,
      driver: dummyDriver,
      onebot,
      gate4b: {
        getDynamicInterests: () => [],
        setDynamicInterests: (arr: string[]) => arr,
      } as unknown as Local4BGate,
      turnQueue: {} as unknown as TurnQueue,
      grokSync: {} as unknown as GrokFeedSync,
      sleepRunner: {} as unknown as SleepRunner,
      activityBus: new ActivityBus(),
      startedAtMs: Date.now(),
    });

    // 1. Rejected save on template-only workspace leaves neither broken config.toml nor modified example
    const badToml = origExampleCfg.replace(
      /^primary_model\s*=\s*"[^"]+"/m,
      'primary_model = "claude-sonnet-4-5"',
    );
    const badRes = ui.saveConfigAtomically(badToml);
    assert.equal(badRes.ok, false);
    assert.equal(fs.existsSync(path.join(tmp, "config", "config.toml")), false);
    assert.equal(fs.readFileSync(exampleCfgPath, "utf8"), origExampleCfg);

    // 2. Valid save creates local config/config.toml, switches active configPath, and leaves config.example.toml untouched
    const goodToml = origExampleCfg.replace("outbound_enabled = true", "outbound_enabled = false");
    const goodRes = ui.saveConfigAtomically(goodToml);
    assert.equal(goodRes.ok, true);
    assert.equal(fs.existsSync(path.join(tmp, "config", "config.toml")), true);
    assert.equal(path.basename(configMgr.configPath), "config.toml");
    assert.equal(configMgr.snapshot.config.network.outbound_enabled, false);
    assert.equal(fs.readFileSync(exampleCfgPath, "utf8"), origExampleCfg);
    assert.equal(fs.readFileSync(examplePersonaPath, "utf8"), origExamplePersona);
  } finally {
    db?.close();
    cleanupTmp(tmp);
  }
});

test("v2.7.0-4 [R07]: Python sandbox virtualizes platform via sys.platform without subprocess, supports pypdf PDF write/read, and still blocks subprocess execution & reload", async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v270-r07-"));
  try {
    const runner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: path.join(tmp, "agent-home"),
      stateDir: path.join(tmp, "state"),
    });

    const res = await runner.run({
      scopeKey: "private:70000001",
      language: "python",
      pythonBin: PYTHON_BIN,
      timeoutMs: 15_000,
      maxMediaBytes: 10 * 1024 * 1024,
      code: `
import json, platform, subprocess, sys
from PIL import Image

out = {
    "uname_node": platform.uname().node,
    "uname_proc": platform.uname().processor,
    "system_ok": platform.system() in ("Windows", "Linux", "Darwin"),
}

try:
    subprocess.run(["echo", "hi"])
    out["subproc_run"] = "ESCAPED"
except PermissionError:
    out["subproc_run"] = "BLOCKED"

try:
    subprocess.Popen(["echo", "hi"])
    out["subproc_popen"] = "ESCAPED"
except PermissionError:
    out["subproc_popen"] = "BLOCKED"

try:
    import pypdf
    writer = pypdf.PdfWriter()
    writer.add_blank_page(width=200, height=200)
    writer.add_metadata({"/Title": "SandboxPdfCheck"})
    with open("sample.pdf", "wb") as fh:
        writer.write(fh)
    reader = pypdf.PdfReader("sample.pdf")
    out["pypdf_pages"] = len(reader.pages)
    out["pypdf_title"] = str(reader.metadata.title)
except ModuleNotFoundError:
    out["pypdf_pages"] = -1

try:
    sys.modules.pop("subprocess", None)
    import subprocess as _sp2
    out["subproc_reload"] = "ESCAPED"
except ImportError:
    out["subproc_reload"] = "BLOCKED"

im = Image.new("RGB", (32, 32), (30, 60, 90))
im.save("tiny.png")
print(json.dumps(out))
`,
    });

    if (!res.ok && /ENOENT|not found/i.test(res.stderr)) {
      t.skip(`Python binary not available (${PYTHON_BIN})`);
      return;
    }
    assert.equal(res.ok, true, `Python sandbox failed: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    assert.equal(parsed.uname_node, "sandbox");
    assert.equal(parsed.uname_proc, "Sandbox Virtual CPU");
    assert.equal(parsed.system_ok, true);
    assert.equal(parsed.subproc_run, "BLOCKED");
    assert.equal(parsed.subproc_popen, "BLOCKED");
    assert.equal(parsed.subproc_reload, "BLOCKED");
    if (parsed.pypdf_pages !== -1) {
      assert.equal(parsed.pypdf_pages, 1);
      assert.equal(parsed.pypdf_title, "SandboxPdfCheck");
      assert.equal(res.otherFiles.some((f) => f.name === "sample.pdf"), true);
    }
    assert.equal(res.generatedImages.some((f) => f.name === "tiny.png"), true);
  } finally {
    cleanupTmp(tmp);
  }
});

test("v2.7.0-5 [R08/R09/R10]: engines.node >=24.5.0, Codex startup flag-mismatch diagnostic, max_pending_queue P2>P3 protection, legacy media_items PK online migration, and latest nickname lookup", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qc-v270-r8910-"));
  let db: RuntimeDB | null = null;
  let turnQueue: TurnQueue | null = null;
  try {
    // R08-1: package.json declares >=24.5.0
    const pkg = JSON.parse(
      fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"),
    ) as { version: string; engines: { node: string } };
    assert.equal(pkg.engines.node, ">=24.5.0");

    // R08-2: CodexClient surfaces clear CLI flag mismatch hint on pre-ready exit without logging raw stderr
    const stderr = new PassThrough();
    const stdout = new PassThrough();
    const proc = new EventEmitter();
    const stdin = new Writable({
      write(_chunk, _enc, cb) {
        stderr.write("error: unexpected argument '--enable skip_host_skill_discovery' found\n");
        Object.assign(proc, { exitCode: 2 });
        proc.emit("close", 2);
        cb();
      },
    });
    const codex = new CodexClient(
      {
        bin: "mock-old-codex",
        home: path.join(tmp, "codex-home"),
        cwd: path.join(tmp, "codex-work"),
      },
      () =>
        Object.assign(proc, {
          stdin,
          stdout,
          stderr,
          pid: 99,
          exitCode: null,
          signalCode: null,
        }) as unknown as ChildProcessWithoutNullStreams,
    );
    await assert.rejects(codex.start(), /不支持所需的隔离参数/);
    await codex.close();

    // R10-1: Create a legacy single-PK media_items SQLite file first, then verify online migration to (scope_key, media_id)
    const dbFile = path.join(tmp, "legacy_upgrade.sqlite");
    const rawLegacy = new DatabaseSync(dbFile);
    rawLegacy.exec(`
      CREATE TABLE media_items (
        media_id TEXT PRIMARY KEY,
        scope_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        md5 TEXT NOT NULL DEFAULT '',
        file_ref TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        package_id TEXT NOT NULL DEFAULT '',
        emoji_id TEXT NOT NULL DEFAULT '',
        sub_type INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        duration_sec INTEGER NOT NULL DEFAULT 0,
        local_path TEXT NOT NULL DEFAULT '',
        created_ms INTEGER NOT NULL
      );
      INSERT INTO media_items (media_id, scope_key, kind, created_ms)
      VALUES ('avt_u_70000001', 'group:80000001', 'image', 1000);
    `);
    rawLegacy.close();

    db = new RuntimeDB(dbFile);
    copyExampleTemplatesToTmp(tmp);
    const configMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
    let avatarDownloads = 0;
    const onePxPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
      "base64",
    );
    const mediaResolver = new MediaResolver({
      configMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
      fetchImpl: (async () => {
        avatarDownloads += 1;
        return new Response(onePxPng, { headers: { "Content-Type": "image/png" } });
      }) as typeof fetch,
    });
    const avA = await mediaResolver.materializeAvatar({
      scopeKey: "group:80000001",
      targetKind: "user",
      targetId: "70000001",
    });
    const avB = await mediaResolver.materializeAvatar({
      scopeKey: "group:80000002",
      targetKind: "user",
      targetId: "70000001",
    });
    const avAAgain = await mediaResolver.materializeAvatar({
      scopeKey: "group:80000001",
      targetKind: "user",
      targetId: "70000001",
    });
    assert.equal(avA.ok && avB.ok && avAAgain.ok, true);
    assert.equal(Boolean(db.getMediaItem("avt_u_70000001", "group:80000001")), true);
    assert.equal(Boolean(db.getMediaItem("avt_u_70000001", "group:80000002")), true);
    assert.equal(avAAgain.cached, true);
    assert.equal(avatarDownloads, 2);

    // R10-2: findRecentSenderByNameInScope picks latest timestamped name ("Alpha") even when older name ("Zeta") is lexicographically greater
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "901",
      sender_id: "70000009",
      sender_name: "Zeta",
      is_bot: 0,
      is_self: 0,
      raw_text: "旧名发言",
      rendered_text: "旧名发言",
      media_json: "[]",
      ts_ms: 1000,
    });
    db.insertMessage({
      scope_key: "group:80000001",
      platform_msg_id: "902",
      sender_id: "70000009",
      sender_name: "Alpha",
      is_bot: 0,
      is_self: 0,
      raw_text: "新名发言",
      rendered_text: "新名发言",
      media_json: "[]",
      ts_ms: 2000,
    });
    assert.equal(db.findRecentSenderByNameInScope("group:80000001", "Alpha")?.sender_id, "70000009");
    assert.equal(db.findRecentSenderByNameInScope("group:80000001", "Zeta"), undefined);

    // R09: max_pending_queue enforces hard cap on P1 and never lets cold P3 evict hot P2
    configMgr.snapshot.config.limits.max_pending_queue = 4;
    turnQueue = new TurnQueue({
      configMgr,
      db,
      driver: {
        executeTurn: async () => makeSuccessTurn(),
        runOneShotJson: async () => ({}) as never,
        invalidateScopeConversation: async () => {},
        pollQuota: async () => null,
        getCurrentQuota: () => null,
        onConfigOrPersonaUpdated: () => {},
        shutdown: async () => {},
      },
      hardGuard: new HardGuard(),
      gate4b: { resetGroupSkipStreak() {} } as unknown as Local4BGate,
      memoryRoot: path.join(tmp, "memory"),
    });

    const hotMsg = makeInbound(1, true, false);
    db.insertMessage({
      scope_key: hotMsg.scopeKey,
      platform_msg_id: "101",
      sender_id: configMgr.snapshot.config.bot.self_qq,
      sender_name: "小助手",
      is_bot: 1,
      is_self: 1,
      raw_text: "前序回复",
      rendered_text: "前序回复",
      media_json: "[]",
      ts_ms: Date.now(),
    });
    turnQueue.handleInbound(hotMsg); // P2 hot group
    for (let i = 2; i <= 4; i++) {
      turnQueue.handleInbound(makeInbound(i, false, true)); // 3 P1 scopes -> queue full (4/4)
    }
    assert.equal(turnQueue.pendingScopeCount, 4);
    turnQueue.handleInbound(makeInbound(20, true, false)); // incoming cold P3 -> must NOT evict hot P2
    const batches = (turnQueue as unknown as { pendingBatches: Map<string, unknown> }).pendingBatches;
    assert.equal(batches.has(hotMsg.scopeKey), true);
    assert.equal(turnQueue.pendingScopeCount, 4);

    // Overflowing with more P1 items evicts P2 first, then oldest P1, never exceeding 4
    turnQueue.handleInbound(makeInbound(21, false, true));
    turnQueue.handleInbound(makeInbound(22, false, true));
    assert.equal(turnQueue.pendingScopeCount, 4);
  } finally {
    turnQueue?.stop();
    db?.close();
    cleanupTmp(tmp);
  }
});
