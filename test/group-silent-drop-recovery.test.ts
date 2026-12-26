import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { TurnTrace } from "../src/scheduler/turn-trace.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore transient Windows handle */
  }
}

function makeTurnAuth(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000001",
    turnId: "turn_silent_drop_1",
    procGen: "pg_silent_drop_1",
    conversationId: "conv_silent_drop_1",
    isGroup: true,
    triggerMsgId: "9001",
    triggerSenderId: "100000103",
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

function setupTempWorkspace(prefix: string, patchToml?: (raw: string) => string): {
  tmp: string;
  cfgMgr: ConfigManager;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
  fs.writeFileSync(
    path.join(tmp, "config", "config.toml"),
    patchToml ? patchToml(origToml) : origToml,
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
  const cfgMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
  return { tmp, cfgMgr };
}

function extractTextFromSegments(segments: OneBotSegment[]): string {
  return segments
    .map((s) => (s.type === "text" ? String(s.data?.text ?? "") : ""))
    .join("");
}

test("qq_send_message recovers in-turn from roaming-verified QQ group silent drop while preserving quote and blocking verbatim resend", async () => {
  const roamingHistory: Array<Record<string, unknown>> = [
    {
      message_id: 9001,
      user_id: 100000103,
      time: Math.floor(Date.now() / 1000) - 2,
      message: [{ type: "text", data: { text: "@小助手 分析这张图" } }],
    },
  ];
  const sentGroupRequests: OneBotSegment[][] = [];
  let nextMsgId = 500100;
  let roamingUnavailable = false;

  const mockServer = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const parsed = JSON.parse(body || "{}") as {
        group_id?: number;
        message?: OneBotSegment[];
      };
      res.setHeader("Content-Type", "application/json");
      if (req.url === "/get_group_msg_history") {
        if (roamingUnavailable) {
          res.statusCode = 503;
          res.end(JSON.stringify({ status: "failed", retcode: 503 }));
          return;
        }
        res.end(JSON.stringify({ status: "ok", retcode: 0, data: { messages: roamingHistory } }));
        return;
      }
      if (req.url === "/send_group_msg") {
        const segs = parsed.message ?? [];
        sentGroupRequests.push(segs);
        const text = extractTextFromSegments(segs);
        if (text.includes("SHADOW_DROP_FALSE_NEGATIVE")) {
          // Simulate missing send receipt where QQ actually accepted and stored the message in roaming
          const deliveredId = ++nextMsgId;
          roamingHistory.push({
            message_id: deliveredId,
            user_id: 100000002,
            time: Math.floor(Date.now() / 1000),
            message: segs,
          });
          res.end(
            JSON.stringify({
              status: "failed",
              retcode: 1200,
              message:
                "group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying",
            }),
          );
          return;
        }
        if (text.includes("毁灭博士") || text.includes("SHADOW_DROP_ALWAYS")) {
          // True QQ group content-filter shadow drop: result=0, sequence=null -> NOT added to roamingHistory
          res.end(
            JSON.stringify({
              status: "failed",
              retcode: 1200,
              message:
                "group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying",
            }),
          );
          return;
        }
        if (text.includes("LOCAL_TRANSPORT_TIMEOUT")) {
          res.end(
            JSON.stringify({
              status: "failed",
              retcode: -1,
              message: "The operation was aborted due to timeout",
            }),
          );
          return;
        }
        const okId = ++nextMsgId;
        roamingHistory.push({
          message_id: okId,
          user_id: 100000002,
          time: Math.floor(Date.now() / 1000),
          message: segs,
        });
        res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: okId } }));
        return;
      }
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: [] }));
    });
  });

  await new Promise<void>((resolve) => mockServer.listen(0, "127.0.0.1", resolve));
  const port = (mockServer.address() as { port: number }).port;
  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-silent-drop-", (raw) =>
    raw.replace("http://127.0.0.1:3003", `http://127.0.0.1:${port}`),
  );
  const selfQq = cfgMgr.snapshot.config.bot.self_qq;
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const agentHome = path.join(tmp, "agent-home");
  const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
  const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
  const scriptRunner = new ScriptSandboxRunner({
    rootDir: PROJECT_ROOT,
    agentHomeDir: agentHome,
    stateDir: path.join(tmp, "state"),
  });
  const qqMcp = new QqMcpService({
    configMgr: cfgMgr,
    db,
    onebot,
    mediaResolver,
    scriptRunner,
    stickersDir: path.join(tmp, "stickers"),
    memoryRoot: path.join(tmp, "memory"),
    silentDropVerifyDelayMs: 10,
  });
  const router = new DaemonMcpRouter({
    qqMcp,
    memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), "100000001"),
    lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, path.join(tmp, "state"))),
  });

  try {
    db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: "9001",
      sender_id: "100000103",
      sender_name: "群友A",
      is_bot: 0,
      is_self: 0,
      raw_text: "@小助手 分析这张图",
      rendered_text: "@小助手 分析这张图",
      media_json: "[]",
      ts_ms: Date.now() - 1500,
    });

    // 1. Reproduce full 2-step task turn: upfront ack succeeds -> search runs (reattachQuoteOnResult=true) -> long draft shadow-dropped -> rewrite succeeds in SAME turn!
    const turn1 = makeTurnAuth({ turnId: "turn_recover_same_turn" });
    const trace1 = new TurnTrace(db, turn1.scopeKey, turn1.turnId);
    turn1.trace = trace1;

    const ackRes = await router.dispatchToolCall(turn1, "qq_send_message", {
      text: "收到！我顺手核一下新片剧情设定，马上拆解！",
    });
    assert.equal(ackRes.isError, false, ackRes.text);
    trace1.noteToolResult("qq_send_message", ackRes.isError);
    assert.equal(turn1.outboundBubbles, 1);

    // Simulate foreground web search setting reattachQuoteOnResult=true
    turn1.ranForegroundTaskTool = true;
    turn1.reattachQuoteOnResult = true;

    const swallowedDraft =
      "画面里大反派毁灭博士套进了旺达模子，咬定美队害他实验炸毁、毁容又丧妻丧子，自带《美队3：内战》既视感！";
    const dropRes = await router.dispatchToolCall(turn1, "qq_send_message", {
      text: swallowedDraft,
    });
    assert.equal(dropRes.isError, true);
    trace1.noteToolResult("qq_send_message", dropRes.isError);
    assert.match(dropRes.text, /经守护进程自动核对 QQ 漫游记录确认：本条消息未进群/);
    assert.match(dropRes.text, /剩余可改写补发 2 次/);
    assert.equal(turn1.outboundBubbles, 1);
    assert.equal(turn1.outboundFailedAttempts, 1);
    assert.equal(turn1.reattachQuoteOnResult, true, "Quote reattachment must be preserved for the rewrite retry");

    // Verbatim resend of the exact same dropped draft must be intercepted locally without hitting OneBot!
    const reqCountBeforeVerbatim = sentGroupRequests.length;
    const verbatimRetry = await router.dispatchToolCall(turn1, "qq_send_message", {
      text: swallowedDraft,
    });
    assert.equal(verbatimRetry.isError, true);
    assert.match(verbatimRetry.text, /发送前防重吞拦截/);
    assert.equal(sentGroupRequests.length, reqCountBeforeVerbatim, "Verbatim resend must not send another OneBot packet");

    // Desensitized concise rewrite in the SAME turn must succeed at segment_idx=3 and reattach reply quote to 9001!
    const rewrittenRes = await router.dispatchToolCall(turn1, "qq_send_message", {
      text: "精简拆解：这图让《复联5》大反派杜姆(Doom)顶着旺达长发当苦主，美队穿紫薯精肩甲回怼，顺带把经典红蓝对决续上了！",
    });
    assert.equal(rewrittenRes.isError, false, rewrittenRes.text);
    trace1.noteToolResult("qq_send_message", rewrittenRes.isError);
    assert.equal(turn1.outboundBubbles, 2);
    assert.equal(turn1.reattachQuoteOnResult, false);

    const lastPayload = sentGroupRequests[sentGroupRequests.length - 1]!;
    assert.deepEqual(lastPayload[0], { type: "reply", data: { id: "9001" } });
    assert.deepEqual(db.getOutboundCounts(turn1.turnId), {
      confirmed: 2,
      failed: 1,
      unknown: 0,
      inFlight: 0,
    });
    assert.deepEqual(trace1.failedTools, []);
    assert.equal(trace1.delivery(turn1), "sent", "Self-healed send must settle review delivery as sent");

    // 2. False-negative missing receipt: roaming history proves QQ DID deliver the message -> auto-confirm without retry!
    const turn2 = makeTurnAuth({ turnId: "turn_false_negative_rescue" });
    roamingHistory.push({
      message_id: 777001,
      user_id: Number(selfQq),
      time: Math.floor(Date.now() / 1000),
      message: [{ type: "text", data: { text: "SHADOW_DROP_FALSE_NEGATIVE 实际已进群的气泡" } }],
    });
    // Override mock user_id check using actual configured self_qq
    const fnText = "真进群但漏回执的测试消息";
    const origSendGroup = onebot.sendGroupSegments.bind(onebot);
    onebot.sendGroupSegments = async (gid, segs) => {
      const txt = extractTextFromSegments(segs);
      if (txt === fnText) {
        roamingHistory.push({
          message_id: 888999,
          user_id: Number(selfQq),
          time: Math.floor(Date.now() / 1000),
          message: segs,
        });
        return {
          ok: false,
          messageId: "",
          definitiveReject: false,
          error:
            "group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying",
        };
      }
      return origSendGroup(gid, segs);
    };

    const rescued = await router.dispatchToolCall(turn2, "qq_send_message", { text: fnText });
    onebot.sendGroupSegments = origSendGroup;
    assert.equal(rescued.isError, false, rescued.text);
    assert.match(rescued.text, /msg_id=888999/);
    assert.equal(turn2.outboundBubbles, 1);
    assert.deepEqual(db.getOutboundCounts(turn2.turnId), {
      confirmed: 1,
      failed: 0,
      unknown: 0,
      inFlight: 0,
    });

    // 3. Genuine transport timeout or unavailable roaming endpoint MUST stay locked as status="unknown" ("宁漏勿重")
    const turn3a = makeTurnAuth({ turnId: "turn_transport_timeout_locked" });
    const timeoutRes = await router.dispatchToolCall(turn3a, "qq_send_message", {
      text: "LOCAL_TRANSPORT_TIMEOUT 测试本地网络超时",
    });
    assert.equal(timeoutRes.isError, true);
    assert.match(timeoutRes.text, /发送未确认（为防止重发刷屏，请勿对同一句话重试）/);
    assert.equal(turn3a.outboundFailedAttempts ?? 0, 0);
    const blockedAfterTimeout = await router.dispatchToolCall(turn3a, "qq_send_message", {
      text: "网络状态未明时尝试重发第二句",
    });
    assert.equal(blockedAfterTimeout.isError, true);
    assert.match(blockedAfterTimeout.text, /宁漏勿重拦截/);

    roamingUnavailable = true;
    const turn3b = makeTurnAuth({ turnId: "turn_roaming_503_locked" });
    const unverifiedDrop = await router.dispatchToolCall(turn3b, "qq_send_message", {
      text: "SHADOW_DROP_ALWAYS 漫游接口故障无法核实",
    });
    roamingUnavailable = false;
    assert.equal(unverifiedDrop.isError, true);
    assert.match(unverifiedDrop.text, /发送未确认（为防止重发刷屏，请勿对同一句话重试）/);
    assert.equal(turn3b.outboundFailedAttempts ?? 0, 0);

    // 4. Per-turn silent-drop retry cap: at most 2 rewrite retries (3 total shadow-dropped attempts), 4th blocked locally
    const turn4 = makeTurnAuth({ turnId: "turn_silent_drop_cap" });
    const trace4 = new TurnTrace(db, turn4.scopeKey, turn4.turnId);
    turn4.trace = trace4;
    const r1 = await router.dispatchToolCall(turn4, "qq_send_message", { text: "SHADOW_DROP_ALWAYS 第一版草稿" });
    trace4.noteToolResult("qq_send_message", r1.isError);
    assert.equal(r1.isError, true);
    assert.match(r1.text, /剩余可改写补发 2 次/);

    const r2 = await router.dispatchToolCall(turn4, "qq_send_message", { text: "SHADOW_DROP_ALWAYS 第二版改写" });
    trace4.noteToolResult("qq_send_message", r2.isError);
    assert.equal(r2.isError, true);
    assert.match(r2.text, /剩余可改写补发 1 次/);

    const r3 = await router.dispatchToolCall(turn4, "qq_send_message", { text: "SHADOW_DROP_ALWAYS 第三版改写" });
    trace4.noteToolResult("qq_send_message", r3.isError);
    assert.equal(r3.isError, true);
    assert.match(r3.text, /已达单轮补发上限/);

    const countBefore4th = sentGroupRequests.length;
    const r4 = await router.dispatchToolCall(turn4, "qq_send_message", { text: "第四版不应再发往协议端" });
    assert.equal(r4.isError, true);
    assert.match(r4.text, /已达单轮改写补发上限/);
    assert.equal(sentGroupRequests.length, countBefore4th);
    assert.equal(trace4.delivery(turn4), "send_failed");
  } finally {
    db.close();
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    cleanupTmp(tmp);
  }
});
