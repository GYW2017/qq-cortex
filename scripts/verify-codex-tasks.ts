/**
 * Real subscription model + public Openverse lookup. The drawing worker and QQ
 * transport are stubs. This never reads real chat history or creates a QQ client.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setGlobalProxyFromEnv } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { parse } from "smol-toml";
import type { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { CodexDriver } from "../src/drivers/codex-driver.ts";
import { searchImages } from "../src/drivers/image-search.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";

const rootDir = path.resolve(import.meta.dirname, "..");
const cfgPath = fs.existsSync(path.join(rootDir, "config", "config.toml"))
  ? path.join(rootDir, "config", "config.toml")
  : path.join(rootDir, "config", "config.example.toml");
const cfg = parse(fs.readFileSync(cfgPath, "utf8"));
const configMgr = {
  rootDir, snapshot: {
    personaText: "你是小助手，正在和群友聊天。回复要简短、自然。", version: 1,
    config: {
      network: { ...(cfg.network as object), outbound_enabled: true },
      models: { turn_timeout_ms: 90000 },
      gate: { blocked_groups: [], silent_groups: [] },
      drawing: { provider: "grok_first", group_cooldown_sec: 0 },
      limits: { group_max_chars: 700, group_max_bubbles: 1, group_max_web_search_per_turn: 1 },
      codex: { bin: "codex", model: "", reasoning_effort: "medium", ...(cfg.codex as object) },
    },
  },
} as unknown as ConfigManager;
const db = new RuntimeDB(":memory:", "codex");
const {proxy_url, no_proxy} = configMgr.snapshot.config.network;
const restore = proxy_url ? setGlobalProxyFromEnv({HTTPS_PROXY:proxy_url, NO_PROXY:no_proxy}) : undefined;
const home = fs.mkdtempDisposableSync(path.join(rootDir, ".bot-agy-task-check-"));
const calls: Array<{name: string; turnId: string; quote?: string; text?: string; count?: number}> = [];
const reference = "img_d801b7d3";
const router = {
  getTools: () => DaemonMcpRouter.prototype.getTools(),
  async dispatchToolCall(turn: ActiveTurnAuth, name: string, args: Record<string, unknown>) {
    if (name === "qq_send_message") {
      calls.push({name, turnId: turn.turnId, quote: String(args.quote_msg_id), text: String(args.text)});
      turn.outboundBubbles++;
    } else if (name === "qq_draw_fallback" && turn.background) {
      const refs = [args.reference_media_id, ...((args.reference_media_ids ?? []) as string[])].filter(Boolean);
      assert.ok(!refs.length || refs.every(id => id === reference));
      calls.push({name: refs.length ? "edit" : "draw", turnId: turn.turnId});
      turn.background.captureImage("stub-image");
    } else if (name === "qq_prepare_media") {
      return {isError: false, text: "测试图片可用，请直接用给出的媒体 ID。"};
    } else return {isError: true, text: "无此操作"};
    return {isError:false, text:"测试完成"};
  },
} as unknown as DaemonMcpRouter;
const driver = new CodexDriver({
  configMgr, db, router, agentHomeDir: home.path,
  imageSearch: async (dir, scope, query, signal) => {
    console.log("公开测试关键词", query.slice(0, 80));
    const found = await searchImages(dir, scope, query, signal);
    console.log("已取回图片", found.files.length);
    return found;
  },
  search: async () => { throw new Error("搜图不应走网页搜索"); },
  sendImages: async (turn, files, text, quote) => {
    assert.ok(files.every(f => f === "stub-image" || fs.existsSync(f)));
    calls.push({name:"delivery", turnId: turn.turnId, quote, text, count:files.length});
    return {isError:false, text:"模拟发送"};
  },
});

try {
  for (const [n, [kind, question]] of [
    ["photo", "小助手，帮我搜一下小熊猫的真实照片发群里。"],
    ["draw", "小助手，帮我画一幅水彩风格的雪山日落图。"],
    ["edit", "小助手，帮我把这张图里的天空改成晴天，其余保持原样。[图片 media_id=" + reference + "]"],
  ].entries()) {
    calls.length = 0;
    const id = String(101 + n);
    const scopeKey = "group:" + (10001 + n);
    db.insertMessage({scope_key:scopeKey,platform_msg_id:id,sender_id:"20001",sender_name:"测试",
      raw_text:question,rendered_text:question,media_json:"[]",is_self:0,is_bot:0,ts_ms:Date.now()});
    const auth: ActiveTurnAuth = {scopeKey, turnId:"check_" + id,triggerMsgId:id, triggerSenderId:"20001",
      isGroup:true, triggeredByHumanAt:true, targetIsPeerBot:false, webSearchCount:0, usedBrowserSubagent:false,
      outboundBubbles:0, outboundChars:0, configVersion:1, cancelled:false, procGen:"", conversationId:""};
    const result = await driver.executeTurn(scopeKey, "【本轮新增未读】[msg_id=" + id + "] 测试(20001) @你 " + question, auth);
    console.log(kind, result.monologueText, "派单耗时", result.durationMs, "ms");
    assert.equal(result.error, undefined);
    assert.equal(result.monologueText.split(" → ").at(-1), kind === "photo" ? "search_images" : "qq_draw_fallback");
    const sent = calls.filter(c => c.name === "qq_send_message");
    assert.equal(sent.length, 1);
    assert.equal(sent[0]!.quote, id);
    assert.match(sent[0]!.text!, /派分身/);
    while (driver.tasks.pool.list(scopeKey).length) await pause(100);
    const delivery = calls.filter(c => c.name === "delivery");
    if (!delivery.length) console.log("已执行的模拟动作", calls.map(c => c.name));
    assert.equal(delivery.length, 1);
    assert.equal(delivery[0]!.quote, id);
    if (kind === "photo") assert.match(delivery[0]!.text!, /https:\/\/openverse.org\/image\//);
    else assert.ok(calls.some(c => c.name === kind));
    console.log(kind, "已核验原消息引用和图片回送，张数", delivery[0]!.count);
  }
} finally {
  await driver.shutdown();
  db.close();
  restore?.();
  home.remove();
}
