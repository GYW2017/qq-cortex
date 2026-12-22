/** Live subscription smoke test. Synthetic prompts and stub tools only, no QQ client or user memory. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { parse } from "smol-toml";
import type { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { CodexDriver } from "../src/drivers/codex-driver.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";

const rootDir = path.resolve(import.meta.dirname, "..");
const config = parse(fs.readFileSync(path.join(rootDir, "config", "config.toml"), "utf8"));
const cfg = config.codex as Record<string,string> | undefined;
const configMgr = {
  rootDir,
  snapshot: {
    personaText: "你是离线测试机器人。必须按用户要求调用发送工具，工具只是模拟，不会发送真实消息。",
    config: { network: config.network, models: { turn_timeout_ms: 90000 },
      codex: { bin: "codex", model: "", sleep_model: "", reasoning_effort: "low", ...cfg } },
  },
} as unknown as ConfigManager;
const db = new RuntimeDB(":memory:", "codex");
let calls = 0;
const router = {
  getTools: () => DaemonMcpRouter.prototype.getTools(),
  async dispatchToolCall(auth: ActiveTurnAuth, name: string, args: Record<string, unknown>) {
    assert.equal(name, "qq_send_message");
    assert.equal(auth.scopeKey, "private:10001");
    assert.equal(auth.backend, "codex");
    assert.equal(args.text, "OK" + (calls + 1));
    calls++;
    return { isError: false, text: "测试调用已记录，不需要再发。" };
  },
} as unknown as DaemonMcpRouter;
const driver = new CodexDriver({
  configMgr, db, router, agentHomeDir: path.join(rootDir, "data", "codex-work"),
});
try {
  let id = "";
  for (const n of [1,2]) {
    const auth = {
      turnId: "test-" + n, scopeKey: "private:10001", isGroup: false,
      cancelled: false, procGen: "", conversationId: "",
    } as ActiveTurnAuth;
    const result = await driver.executeTurn(auth.scopeKey,
      "请仅调用一次 qq_send_message，参数 text 必须是 OK" + n + "，不含标点或空格。成功后结束。", auth);
    if (result.error) throw new Error(result.error);
    if (process.argv.includes("--verbose")) console.log(driver.targetChatModel, result.monologueText.slice(0, 200));
    assert.equal(calls, n, "缺少预期的模拟工具调用");
    if (n === 1) id = result.conversationId;
    assert.ok(id && result.conversationId === id, "续接到了不同线程");
    console.log("Codex", driver.targetChatModel, "模拟发送验证通过", n, result.durationMs, "ms", result.lastStepContextTokens, "tokens");
  }
  const out = await driver.runOneShotJson<{ value: string }>("只返回 value 等于 YES 的 JSON 对象。", {
    type: "object", properties: { value: { type: "string" } },
  });
  assert.ok(out.value === "YES" && calls === 2, "后台结构化输出校验失败");
  console.log("会话续接与独立结构化任务均通过，未连接 QQ。");
} finally {
  await driver.shutdown();
  db.close();
}
