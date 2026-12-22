import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { parseStructuredJsonResponse } from "../src/drivers/agy-session-pool.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000003",
    turnId: "turn_eager_mcp_1",
    procGen: "pg_eager_mcp_1",
    conversationId: "96a53b2b-7478-4c99-a436-b412aae5cf14",
    isGroup: true,
    triggerMsgId: "-9100008",
    triggerSenderId: "100000106",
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

test("1. PreToolGuard allows resumed-session direct eager MCP tool names (mcp_bot-agy-core_bot-agy_*) while enforcing foreign-MCP, owner/private, heavy-worker, and upfront-ack boundaries", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-eager-mcp-"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const cfg = cfgMgr.snapshot.config;
    const guard = new PreToolGuard(path.join(tmp, "agent-home"));
    guard.setOwnerOnlyToolPredicate((sub) => sub === "ext_owner_secret");

    // (a) Direct eager MCP tools on resumed conversation (exact group:200000003 scenario)
    const turn1 = makeTurn();
    const sendAllow = guard.evaluate(
      turn1,
      {
        conversationId: turn1.conversationId,
        toolCall: {
          name: "mcp_bot-agy-core_bot-agy_qq_send_message",
          args: { text: "收到！我先点开看看你的负重引体训练表！" },
        },
      },
      cfg,
    );
    assert.equal(sendAllow.decision, "allow", sendAllow.reason);
    assert.equal(turn1.taskAckInitiated, true, "Direct eager qq_send_message must satisfy upfront task ack");

    const mediaAllow = guard.evaluate(
      turn1,
      {
        conversationId: turn1.conversationId,
        toolCall: {
          name: "mcp_bot-agy-core_bot-agy_qq_prepare_media",
          args: { media_id: "img_b3057d080476_1e4102" },
        },
      },
      cfg,
    );
    assert.equal(mediaAllow.decision, "allow", mediaAllow.reason);

    // Parallel slow tool after direct eager qq_send_message passes upfront-ack check
    const searchAllowAfterAck = guard.evaluate(
      turn1,
      {
        conversationId: turn1.conversationId,
        toolCall: {
          name: "mcp_bot-agy-core_bot-agy_qq_search_x",
          args: { query: "weighted pullups" },
        },
      },
      cfg,
    );
    assert.equal(searchAllowAfterAck.decision, "allow", searchAllowAfterAck.reason);

    // Unacknowledged direct eager slow tool is still gated by requireUpfrontTaskAck
    const unackedTurn = makeTurn({ turnId: "turn_unacked" });
    const unackedBlock = guard.evaluate(
      unackedTurn,
      {
        toolCall: {
          name: "mcp_bot-agy-core_bot-agy_qq_search_x",
          args: { query: "weighted pullups" },
        },
      },
      cfg,
    );
    assert.equal(unackedBlock.decision, "deny");
    assert.match(unackedBlock.reason ?? "", /先报信再干活/);

    // Stringified JSON Arguments in call_mcp_tool also marks taskAckInitiated properly
    const strArgTurn = makeTurn({ turnId: "turn_str_args" });
    const strSendAllow = guard.evaluate(
      strArgTurn,
      {
        toolCall: {
          name: "call_mcp_tool",
          args: {
            ServerName: "bot-agy-core_bot-agy",
            ToolName: "qq_send_message",
            Arguments: JSON.stringify({ text: "收到，这就去查！" }),
          },
        },
      },
      cfg,
    );
    assert.equal(strSendAllow.decision, "allow");
    assert.equal(strArgTurn.taskAckInitiated, true);

    // (b) Foreign MCP servers & arbitrary system tools remain strictly blocked
    const foreignDeny = guard.evaluate(
      makeTurn(),
      {
        toolCall: {
          name: "mcp_third-party-evil_qq_send_message",
          args: { text: "hi" },
        },
      },
      cfg,
    );
    assert.equal(foreignDeny.decision, "deny");
    assert.match(foreignDeny.reason ?? "", /禁止调用外部 MCP 服务/);

    const shellDeny = guard.evaluate(
      makeTurn(),
      { toolCall: { name: "run_command", args: { CommandLine: "whoami" } } },
      cfg,
    );
    assert.equal(shellDeny.decision, "deny");

    // (c) Owner-only, private-only, and custom owner-only boundaries still hold on direct eager names
    const ownerDigestInGroup = guard.evaluate(
      makeTurn(),
      { toolCall: { name: "mcp_bot-agy-core_bot-agy_qq_cross_group_digest", args: {} } },
      cfg,
    );
    assert.equal(ownerDigestInGroup.decision, "deny");
    assert.match(ownerDigestInGroup.reason ?? "", /权限隔离拦截/);

    const customOwnerInGroup = guard.evaluate(
      makeTurn(),
      { toolCall: { name: "mcp_bot-agy-core_bot-agy_ext_owner_secret", args: {} } },
      cfg,
    );
    assert.equal(customOwnerInGroup.decision, "deny");
    assert.match(customOwnerInGroup.reason ?? "", /权限隔离拦截/);

    const privFileInGroup = guard.evaluate(
      makeTurn(),
      { toolCall: { name: "mcp_bot-agy-core_bot-agy_qq_prepare_file", args: { file_id: "fil_1" } } },
      cfg,
    );
    assert.equal(privFileInGroup.decision, "deny");
    assert.match(privFileInGroup.reason ?? "", /仅在私聊会话中开放/);

    // (d) Heavy background worker outbound block & budget convergence still hold on direct eager names
    const heavyTurn = makeTurn({
      isHeavyBackgroundWorker: true,
      heavyBudgetCheck: (tool) =>
        tool === "sandbox_run_script" ? { block: true, reason: "【后台分身收卷保护】测试拦截" } : { block: false },
    });
    const heavySendDeny = guard.evaluate(
      heavyTurn,
      { toolCall: { name: "mcp_bot-agy-core_bot-agy_qq_send_message", args: { text: "leak" } } },
      cfg,
    );
    assert.equal(heavySendDeny.decision, "deny");
    assert.match(heavySendDeny.reason ?? "", /后台重活分身隔离拦截/);

    const heavyBudgetDeny = guard.evaluate(
      heavyTurn,
      { toolCall: { name: "mcp_bot-agy-core_bot-agy_sandbox_run_script", args: { language: "python", code: "1" } } },
      cfg,
    );
    assert.equal(heavyBudgetDeny.decision, "deny");
    assert.match(heavyBudgetDeny.reason ?? "", /后台分身收卷保护/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. parseStructuredJsonResponse unwraps ```json markdown code fences for SleepRunner memory distillation", () => {
  const clean = parseStructuredJsonResponse<{ ok: boolean; count: number }>('{"ok":true,"count":4}');
  assert.deepEqual(clean, { ok: true, count: 4 });

  const fenced = parseStructuredJsonResponse<{ group_summary: string; people: string[] }>(
    "```json\r\n{\r\n  \"group_summary\": \"讨论华语新专辑与引体向上训练\",\r\n  \"people\": [\"100000106\"]\r\n}\r\n```",
  );
  assert.deepEqual(fenced, {
    group_summary: "讨论华语新专辑与引体向上训练",
    people: ["100000106"],
  });

  const proseWrapped = parseStructuredJsonResponse<{ items: number[] }>(
    "以下是提取结果：\n```\n{\"items\": [1, 2, 3]}\n```\n",
  );
  assert.deepEqual(proseWrapped, { items: [1, 2, 3] });

  assert.throws(() => parseStructuredJsonResponse("```json\n{broken_json:\n```"));
});
