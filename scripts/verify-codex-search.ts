/** Real Codex and Grok subscription check with a synthetic prompt and a fake QQ sink. */
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import { parse } from "smol-toml";
import type { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { CodexDriver } from "../src/drivers/codex-driver.ts";
import { grokWebSearch } from "../src/drivers/grok-search.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";

const rootDir = path.resolve(import.meta.dirname, "..");
const cfg = parse(fs.readFileSync(path.join(rootDir, "config", "config.toml"), "utf8"));
const configMgr = {
  rootDir,
  snapshot: {
    personaText: "你是测试助手。请根据实际搜索结果回答公开问题，发送动作仅供模拟。",
    config: { network: cfg.network, models: { turn_timeout_ms: 90000 },
      gate: { blocked_groups: [], silent_groups: [] },
      limits: { group_max_web_search_per_turn: 1, group_max_chars: 700, group_max_bubbles: 1 },
      codex: { bin: "codex", model: "", reasoning_effort: "medium", ...(cfg.codex as Record<string, string> | undefined) } },
  },
} as unknown as ConfigManager;
const db = new RuntimeDB(":memory:", "codex");
const auth = { scopeKey: "group:10001", turnId: "verify", isGroup:true, cancelled:false,
  triggerMsgId: "101", triggerSenderId: "10002", triggeredByHumanAt: true,
  outboundBubbles: 0, webSearchCount: 0 } as ActiveTurnAuth;
const question = "请联网搜索 site:nodejs.org Node.js 24 LTS 代号。搜索一次即可，简短告诉我代号，附上搜索结果中一条完整的 nodejs.org 官网链接。";
db.insertMessage({ scope_key: auth.scopeKey, platform_msg_id: "101", sender_id: "10002", sender_name: "test",
  is_self: 0, is_bot: 0, raw_text: question, rendered_text: question, media_json:"[]", ts_ms:Date.now() });
const gotResult = Promise.withResolvers<void>();
const launched = Date.now();
let ack = "";
let sent = "";
let sources: string[] = [];
const router = {
  getTools: () => DaemonMcpRouter.prototype.getTools(),
  async dispatchToolCall(turn: ActiveTurnAuth, name: string, args: Record<string, unknown>) {
    assert.equal(turn.scopeKey, auth.scopeKey);
    assert.equal(name, "qq_send_message");
    assert.equal(args.quote_msg_id, "101");
    if (turn === auth) ack = String(args.text);
    else {
      sent = String(args.text);
      gotResult.resolve();
    }
    return { isError: false, text: "仅测试" };
  },
} as unknown as DaemonMcpRouter;
const driver = new CodexDriver({
  configMgr, db, router, agentHomeDir: rootDir,
  search: async (root, network, query, signal) => {
    const data = await grokWebSearch(root, network, query, signal);
    sources = JSON.parse(data).sources;
    console.log("Grok 搜索事件已核验，来源数量", sources.length);
    return data;
  },
});
try {
  const result = await driver.executeTurn(auth.scopeKey,
    "【本轮新增未读】[msg_id=101] test(10002) @你 " + question, auth);
  console.log("动作",result.monologueText,"耗时",result.durationMs,"ms");
  assert.equal(result.error, undefined);
  assert.equal(auth.webSearchCount, 1);
  assert.match(ack, /分身/);
  assert.equal(sent, "");
  const timer = setTimeout(() => gotResult.reject(new Error("分身结果未返回")), 120000);
  try { await gotResult.promise; } finally { clearTimeout(timer); }
  console.log("分身结果回送耗时",Date.now()-launched,"ms");
  assert.ok(sources.some(s => /(^|\.)nodejs\.org$/.test(new URL(s).hostname) && sent.includes(s)), "没有引用检索返回的官方链接");
  assert.ok(/krypton/i.test(sent), "没有找到预期的 LTS 代号");
  console.log("Codex → Grok CLI → Codex → 模拟发送校验通过，未连接 QQ。");
} finally {
  await driver.shutdown();
  db.close();
}
