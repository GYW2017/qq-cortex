import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import type { OneBotSegment } from "../src/qq/onebot-client.ts";
import { CodexDriver } from "../src/drivers/codex-driver.ts";
import type { grokWebSearch } from "../src/drivers/grok-search.ts";
import type { CodexClientOptions } from "../src/drivers/codex-client.ts";
import { schedulingMode } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import { TurnTrace } from "../src/scheduler/turn-trace.ts";
import { setTimeout as pause } from "node:timers/promises";

type Fields = Record<string, unknown>;
const action = (action: string, args = {}) => JSON.stringify({ action, arguments_json: JSON.stringify(args) });
const auth = (scopeKey: string) => ({
  scopeKey, isGroup: scopeKey.startsWith("group:"), webSearchCount: 0,
  cancelled: false, procGen: "", conversationId: "", turnId: "fixture-turn", outboundBubbles: 0, outboundChars: 0,
} as ActiveTurnAuth);
const group = "group:12345";

function fixture(t: import("node:test").TestContext, search?: typeof grokWebSearch, home = ".") {
  const db = new RuntimeDB(":memory:", "codex");
  const events: string[] = [];
  const sends: string[] = [];
  const quotes: unknown[] = [];
  const replies: string[] = [];
  const limits = { ordinaryUsageAllowed: true as boolean | null,
    rateLimits: { primary: { usedPercent: 25, windowDurationMins: 300 }, spendControlReached: false } };
  const snap = { personaText: "fixture", config: {
    bot: {aliases: [], owner_qq:"88888", self_qq:"98765", primary_name:"fixture"},
    gate: {blocked_groups:[], silent_groups:[], peer_bots:[], at_only_groups:[], hot_window_sec:120, p1_merge_ms:50},
    limits: { group_max_web_search_per_turn: 1, group_max_chars: 700, group_max_bubbles:1,
      group_debounce_ms:50, max_batch_wait_ms:500, max_pending_queue:10, user_burst_window_sec:20, user_burst_max_direct:10 },
    models: {turn_timeout_ms: 1000}, network: {}, codex: {
      bin: "codex", model: "test-model", sleep_model: "test-sleep", reasoning_effort: "medium", sleep_reasoning_effort: "",
      followup_model: "", followup_reasoning_effort: "",
    },
  }};
  const configMgr = { rootDir: ".", snapshot: snap } as unknown as ConfigManager;
  const router = {
    getTools: () => DaemonMcpRouter.prototype.getTools(),
    async dispatchToolCall(turn: ActiveTurnAuth, name: string, args: Fields) {
      assert.equal(turn.backend, "codex");
      assert.equal(turn.cancelled, false);
      if (name === "qq_send_message") {
        sends.push(turn.scopeKey + "/" + args.text);
        quotes.push(args.quote_msg_id);
        turn.outboundBubbles++;
      }
      return { text: "fixture", isError: false };
    },
  } as unknown as DaemonMcpRouter;
  const requests: Fields[] = [];
  const openedModels: unknown[] = [];
  const ephemeralModels: unknown[] = [];
  let serial = 0;
  let lastOpts: CodexClientOptions;
  const started = Promise.withResolvers<void>();
  const driver = new CodexDriver({
    configMgr, db, router, agentHomeDir: home, search,
    clientFactory(opts) {
      lastOpts = opts;
      return {
        connected: true,
        async start() { return { plan: "plus" }; },
        async close() {},
        async request<T>(method: string, fields: Fields = {}): Promise<T> {
          events.push(method);
          if (method === "account/rateLimits/read") return limits as T;
          if (method === "thread/start" || method === "thread/resume") {
            openedModels.push(fields.model);
            assert.ok(!fields.dynamicTools);
            if (fields.ephemeral) ephemeralModels.push(fields.model);
            return { model: fields.model, thread: {id: fields.threadId || "th" + ++serial} } as T;
          }
          if (method !== "turn/start") return {} as T;
          requests.push(fields);
          const threadId = fields.threadId;
          const id = "tu" + requests.length;
          started.resolve();
          const text = replies.shift();
          if (text !== undefined) {
            const complete = (turnId: string, body: string) => opts.onNotification?.("turn/completed", {
              threadId, turn: { id: turnId, status: "completed", items: [{type: "agentMessage", text: body}] },
            });
            // Deliberately send events before the turn/start RPC promise resolves.
            complete("stale", action("qq_send_message", {text: "cross-thread"}));
            opts.onNotification?.("thread/tokenUsage/updated", {
              threadId, turnId: id, tokenUsage: { last: { inputTokens: 99 }, total: { inputTokens: 234 } },
            });
            complete(id, text);
          }
          return { turn: {id} } as T;
        },
      };
    },
  });
  const chat = (key = group) => driver.executeTurn(key, "fixture", auth(key));
  t.after(async () => { await driver.shutdown(); db.close(); });
  const topics = new Map<string, {text:string; updatedAtMs:number}>();
  const gate = {resetGroupSkipStreak() {}, getGroupTopic: (id:string) => topics.get(id),
    clearGroupTopic: (id:string) => topics.delete(id)};
  const queue = new TurnQueue({configMgr, db, driver, hardGuard:new HardGuard(),
    gate4b:gate as never, memoryRoot: "./.missing-fixture-memory" });
  t.after(() => queue.stop());
  function inbound(platformMsgId: string, rawText: string) {
    queue.handleInbound({platformMsgId, rawText, renderedText:rawText, tsMs:Date.now(), scopeKey:group,
      senderName:"测试用户", senderId:"54321", groupId:"12345", isGroup:true, mentionsSelf:true,
      mentionedUserIds:[], replyToMsgId:"", replyToSenderId:"", mediaIds:[]});
  }
  return { db, driver, queue, inbound, topics, quotes, snap, limits, events, replies, sends, requests, openedModels, ephemeralModels, chat, started, router, configMgr, disconnect: () => lastOpts.onDisconnect?.(new Error()) };
}

async function until(check: () => boolean) {
  const start = Date.now();
  while (!check() && Date.now() - start < 3000) await pause(10);
  assert.ok(check());
}

// Exercise the actual guard, QQ router and in-memory attempt log. Only the transport is stubbed.
function outboundFixture(t: import("node:test").TestContext, outcome: "ok" | "unknown" | "throw" | "partial" = "ok") {
  const f = fixture(t);
  const calls: string[] = [];
  const sent: OneBotSegment[][] = [];
  const qqMcp = {
    db: f.db, configMgr: f.configMgr, sendMessage: QqMcpService.prototype.sendMessage,
    onebot: {
      async sendGroupSegments(_gid: string, segments: OneBotSegment[]) {
        sent.push(segments);
        if (outcome === "throw") throw new Error("transport disconnected");
        if (outcome === "unknown" || (outcome === "partial" && sent.length === 2)) {
          // A transport error can contain arbitrary text, even a plausible guard warning.
          return {ok:false, messageId:"", error:"发送被出站护栏拦截：群聊单轮总字数上限为 700 字（防刷屏）"};
        }
        return {ok:true, messageId:String(sent.length)};
      },
    },
  } as unknown as QqMcpService;
  const router = new DaemonMcpRouter({qqMcp, memoryMcp:{} as never, lifeMcp:{} as never});
  f.router.dispatchToolCall = (...args) => {
    calls.push(args[1]);
    return router.dispatchToolCall(...args);
  };
  const attempts = () => f.db.db.prepare("SELECT status FROM turn_sent_log ORDER BY segment_idx").all().map(r => r.status);
  return {...f, calls, sent, attempts};
}

const longDraft = action("qq_send_message", {text:"字".repeat(703), quote_msg_id:"100"});

function questionWithImage(t: import("node:test").TestContext) {
  const home = fs.mkdtempDisposableSync(path.join(import.meta.dirname, ".question-image-"));
  t.after(() => home.remove());
  const web = Promise.withResolvers<string>();
  const f = fixture(t, () => web.promise, home.path);
  const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC","base64");
  const file = path.join(home.path, "media_cache", "group_12345", "source.png");
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,image);
  f.db.upsertMediaItem({media_id:"img_config",scope_key:group,kind:"image",md5:"",file_ref:"",url:"",
    package_id:"",emoji_id:"",sub_type:0,size_bytes:image.length,duration_sec:0,local_path:file,created_ms:Date.now()});
  f.db.insertMessage({scope_key:group,platform_msg_id:"81",sender_id:"33333",sender_name:"群友",is_bot:0,is_self:0,
    raw_text:"",rendered_text:"[图片 img_config]",media_json:'["img_config"]',ts_ms:Date.now()});
  const dispatch = f.router.dispatchToolCall;
  f.router.dispatchToolCall = async (turn,name,args) => name === "qq_prepare_media" ?
    {isError:false,text:"已获取图片",imagePath:file} : dispatch(turn,name,args);
  f.replies.push(action("qq_prepare_media",{media_id:"img_config"}),
    action("search_web",{intent:"autonomous",query:"game requirements",source_msg_id:"-82"}));
  f.queue.handleInbound({platformMsgId:"-82",rawText:"这是什么游戏的配置？",
    renderedText:"[引用 81 图片 img_config] @小助手 这是什么游戏的配置？",tsMs:Date.now(),scopeKey:group,
    senderName:"提问者",senderId:"54321",groupId:"12345",isGroup:true,mentionsSelf:true,
    mentionedUserIds:["98765"],replyToMsgId:"81",replyToSenderId:"33333",mediaIds:[]});
  return {...f,web,inline:"data:image/png;base64," + image.toString("base64")};
}

test("a silently researched @ question carries the viewed, quoted image into a separate reply after a peer answers", async t => {
  const f = questionWithImage(t);
  await until(() => f.driver.tasks.pool.stats().running === 1 && !f.queue.activeScopeCount);
  assert.equal(f.sends.length,0);
  f.db.insertMessage({scope_key:group,platform_msg_id:"83",sender_id:"44444",sender_name:"其他群友",is_bot:0,is_self:0,
    raw_text:"如龙新作",rendered_text:"如龙新作",media_json:"[]",ts_ms:Date.now()});
  f.replies.push(JSON.stringify({text:"核对过图片了，配置和查到的资料相符。"}));
  f.web.resolve("模拟资料");
  await until(() => !f.driver.tasks.pool.list(group).length);
  assert.equal(f.requests.length,3);
  assert.notEqual(f.requests[2].threadId, f.requests[1].threadId);
  for (const i of [1,2]) {
    const items = f.requests[i].input as Fields[];
    assert.deepEqual(items.filter(v => v.type === "image"), [{type:"image",url:f.inline}]);
  }
  const prompt = String((f.requests[2].input as Fields[])[0].text);
  assert.match(prompt,/必须回复/);
  assert.match(prompt,/如龙新作/);
  assert.doesNotMatch(prompt,/text 必须为空|source\.png/);
  assert.deepEqual(f.quotes,["-82"]);
  const review = f.db.reviews.list({msgId:"-82"}).items[0]!;
  assert.equal(review.status,"sent");
  assert.equal(review.sent,1);
  assert.ok(review.events.some(e=>e.stage==="看图信息" && e.note.includes("1 张")));
  assert.doesNotMatch(JSON.stringify(review.events),/data:image|source\.png|game requirements/);
});

test("recalling a referenced image cancels pending research and no draft is generated from it", async t => {
  const f = questionWithImage(t);
  await until(() => f.driver.tasks.pool.stats().running === 1 && !f.queue.activeScopeCount);
  await f.queue.handleRecall({scopeKey:group,groupId:"12345",isGroup:true,platformMsgId:"81",userId:"33333",operatorId:"33333"});
  f.web.resolve("晚到的结果");
  await pause(15);
  assert.equal(f.requests.length,2);
  assert.equal(f.sends.length,0);
  assert.equal(f.driver.tasks.pool.list(group).length,0);
  const review = f.db.reviews.list({msgId:"-82"}).items[0]!;
  assert.equal(review.status,"canceled");
  assert.match(review.events.at(-1)!.note,/撤回/);
});

test("a structured reply to the bot gets a quoted fallback when the follow-up model gives invalid JSON", async t => {
  const f = fixture(t,async () => "有结果");
  f.replies.push(action("search_web",{intent:"autonomous",query:"game requirements"}),"BAD_PRIVATE_FORMAT");
  f.queue.handleInbound({platformMsgId:"84",rawText:"那需要什么显卡？",renderedText:"那需要什么显卡？",tsMs:Date.now(),scopeKey:group,
    senderName:"提问者",senderId:"54321",groupId:"12345",isGroup:true,mentionsSelf:false,mentionedUserIds:[],
    replyToMsgId:"80",replyToSenderId:"98765",mediaIds:[]});
  await until(() => !f.queue.pendingScopeCount && !f.queue.activeScopeCount && !f.driver.tasks.pool.list(group).length);
  assert.deepEqual(f.quotes, ["84"]);
  assert.match(f.sends[0], /没能整理好/);
  const item = f.db.reviews.list({status:"compose_failed"}).items[0]!;
  assert.equal(item.status,"sent");
  assert.equal(item.sent,1);
  assert.ok(item.events.some(e=>e.note.includes("引用机器人提问")));
  assert.doesNotMatch(JSON.stringify(item.events),/BAD_PRIVATE_FORMAT/);
});

test("optional lookup reviews separate stale, empty, blocked, failed formatting and failed search", async t => {
  for (const status of ["stale","silent","blocked","compose_failed","task_failed"]) {
    const web = Promise.withResolvers<string>();
    const f = fixture(t, () => web.promise);
    const turn = {...auth(group),triggerMsgId:"7010",triggerSenderId:"54321",triggeredByHumanAt:false};
    turn.trace = new TurnTrace(f.db,group,turn.turnId);
    const msg = (id:string) => f.db.insertMessage({scope_key:group,platform_msg_id:id,sender_id:"54321",sender_name:"群友",
      is_bot:0,is_self:0,raw_text:"test",rendered_text:"test",media_json:"[]",ts_ms:Date.now()});
    msg("7010");
    f.replies.push(action("search_web",{intent:"autonomous",query:"weather"}),
      status === "compose_failed" ? "not json" : JSON.stringify({text:status === "blocked" ? "agent-home" : ""}));
    await f.driver.executeTurn(group,"fixture",turn);
    if (status === "stale") for (let i=0; i<16; i++) msg("flood"+i);
    if (status === "task_failed") web.reject(new Error("synthetic failure"));
    else web.resolve("result");
    await until(() => !f.driver.tasks.pool.list(group).length);
    assert.equal(f.db.reviews.list().items[0]?.status,status);
    assert.equal(f.sends.length,0);
  }
});

test("direct requests survive a flood beyond the history window, preserving scoped quotes and topic", async t => {
  const f = outboundFixture(t);
  f.topics.set("12345", {text: "图中指标 92.2%", updatedAtMs: Date.now()});
  f.topics.set("12346", {text: "另一个群的讨论", updatedAtMs: Date.now()});
  f.replies.push(action("qq_send_message", {text:"收到了"}));
  f.inbound("501","请分析这个图例");
  const chatLine = (id:string, text:string, replyToSenderId = "") =>
    f.queue.handleInbound({platformMsgId:id, rawText:text, renderedText:text, tsMs:Date.now(), scopeKey:group,
      senderName:"臆造用户", senderId:"77777", groupId:"12345", isGroup:true, mentionsSelf:false,
      mentionedUserIds:[], replyToMsgId:replyToSenderId ? "120" : "", replyToSenderId, mediaIds:[]});
  chatLine("502","引用追问指标",f.snap.config.bot.self_qq);
  for (let n=0; n<35; n++) chatLine("6"+n,"旁听聊天" + n);
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  const input = JSON.stringify(f.requests[0]?.input);
  assert.match(input, /92.2%/);
  assert.doesNotMatch(input, /另一个群的讨论/);
  assert.equal(input.split("请分析这个图例").length,2);
  assert.equal(input.split("引用追问指标").length,2);
  assert.equal(input.split("旁听聊天").length,17);
  assert.deepEqual(f.sent[0]?.[0], {type:"reply",data:{id:"501"}});
  const record = f.db.reviews.list({msgId:"501"}).items[0]!;
  assert.equal(record.turnId,f.db.reviews.list({msgId:"502"}).items[0]?.turnId);
  assert.equal(record.sent,1);
  await f.queue.handleRecall({scopeKey:group, groupId:"12345", isGroup:true, platformMsgId:"501", userId:"54321",operatorId:"54321"});
  assert.equal(f.topics.has("12345"),false);
  assert.equal(f.topics.has("12346"),true);
  assert.doesNotMatch(JSON.stringify(f.db.reviews.list({msgId:"501"})), /请分析这个图例/);
});

test("a direct timeout before action is rechecked once, preserving a single review and outbound attempt", async t => {
  const f = outboundFixture(t);
  f.snap.config.models.turn_timeout_ms = 100;
  f.inbound("701","分析指标");
  await f.started.promise;
  f.replies.push(action("qq_send_message", {text:"分析完成"}));
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length,2);
  assert.deepEqual(f.attempts(), ["confirmed"]);
  const review = f.db.reviews.list({status:"timeout"});
  assert.equal(review.total,1);
  assert.equal(review.items[0]?.status,"sent");
  assert.equal(review.items[0]?.sent,1);
  assert.equal(f.db.reviews.list({status:"unanswered"}).total,0);
});

test("a second timeout ends the strong wake; intentional silence is never retried", async t => {
  const f = fixture(t);
  f.snap.config.models.turn_timeout_ms = 45;
  f.inbound("702","你好");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length,2);
  assert.equal(f.db.reviews.list({status:"unanswered"}).items[0]?.status, "timeout");
  f.replies.push(action("silent"));
  f.inbound("703","多谢");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length,3);
  assert.equal(f.db.reviews.list({msgId:"703"}).items[0]?.status,"silent");
});

test("a retry cannot see the next queued question or revive a recalled coalesced request", async t => {
  const f = fixture(t);
  f.inbound("710","需要撤回的提问");
  f.inbound("711","还需要处理的提问");
  await f.started.promise;
  f.inbound("712","下一批独立问题");
  f.replies.push(action("qq_send_message",{text:"回答本批"}),action("qq_send_message",{text:"回答下一批"}));
  await f.queue.handleRecall({scopeKey:group,groupId:"12345",isGroup:true,platformMsgId:"710",userId:"54321",operatorId:"54321"});
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length,3);
  const retry = JSON.stringify(f.requests[1]!.input);
  assert.match(retry,/还需要处理的提问/);
  assert.doesNotMatch(retry,/需要撤回的提问|下一批独立问题/);
  assert.match(JSON.stringify(f.requests[2]!.input),/下一批独立问题/);
  assert.equal(f.sends.length,2);
  assert.equal(f.db.reviews.list({status:"unanswered"}).total,0);
});

test("subscription limits and invalid model output do not cause a P1 retry", async t => {
  const f = fixture(t);
  f.limits.ordinaryUsageAllowed = false;
  f.inbound("713","请问");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  f.limits.ordinaryUsageAllowed = true;
  f.replies.push("bad reply");
  f.inbound("714","你好");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length,1);
  const {items} = f.db.reviews.list({status:"unanswered"});
  assert.equal(items.length,2);
  for (const item of items) {
    assert.equal(item.status,"error");
    assert.equal(item.events.filter(e => e.stage === "重新确认").length,0);
  }
});

test("an action or any send reservation vetoes automatic retry, including lost transport receipts", async t => {
  const f = fixture(t);
  let calls = 0;
  f.driver.executeTurn = async (_key, _prompt, turn) => {
    calls++;
    if (turn.triggerMsgId === "705") turn.actionStarted = true;
    else {
      f.db.registerOutboundAttempt(turn.turnId, 1, turn.scopeKey, "not for review");
      if (turn.triggerMsgId === "706") f.db.finalizeOutboundAttempt(turn.turnId, 1, "unknown");
    }
    throw new Error("Codex 轮次超时 SENSITIVE_DEBUG");
  };
  for (const id of ["704","705","706"]) {
    f.inbound(id,"请回答");
    await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
    const result = f.db.reviews.list({msgId:id});
    assert.equal(result.items[0]?.status, id === "705" ? "timeout" : "unknown");
    assert.doesNotMatch(JSON.stringify(result), /SENSITIVE_DEBUG|not for review/);
  }
  assert.equal(calls,3);
});

test("a draft rejected at 703 characters and later sent can be found via the guard filter", async t => {
  const f = outboundFixture(t);
  f.replies.push(longDraft, action("qq_send_message",{text:"简短回复"}));
  f.inbound("707","分析图表");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  const review = f.db.reviews.list({status:"blocked"}).items[0]!;
  assert.equal(review.status,"sent");
  assert.equal(review.sent,1);
  assert.ok(review.events.some(e => e.stage === "发送前拦截" && e.note.includes("700") && e.note.includes("703")));
  assert.doesNotMatch(JSON.stringify(review.events),/字字字|简短回复/);
});

test("an autonomous search failure after an @ is recorded and reported, not treated as silence", async t => {
  const f = fixture(t, async () => { throw new Error("PRIVATE_PROVIDER_DIAGNOSTIC"); });
  f.replies.push(action("search_web", {query:"外部资料",intent:"autonomous"}));
  f.inbound("708","随便说说");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount && !f.driver.tasks.pool.list(group).length);
  const review = f.db.reviews.list({status:"task_failed"}).items[0]!;
  assert.equal(review.status, "sent");
  assert.ok(review.events.some(e => e.status === "task_failed"));
  assert.equal(review.sent,1);
  assert.deepEqual(f.quotes, ["708"]);
  assert.doesNotMatch(f.sends[0], /PRIVATE_PROVIDER|分身/);
  assert.doesNotMatch(JSON.stringify(review.events), /PRIVATE_PROVIDER|外部资料/);
});

test("an overlong group reply is shortened in the same thread before the only QQ submission", async t => {
  const f = outboundFixture(t);
  f.replies.push(longDraft, action("qq_send_message", {text:"精简回答"}));
  assert.equal((await f.chat()).error, undefined);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].threadId, f.requests[0].threadId);
  assert.match(JSON.stringify(f.requests[1].input), /700/);
  const schema = f.requests[1].outputSchema as {properties:{action:{enum:string[]}}};
  assert.deepEqual(schema.properties.action.enum, ["qq_send_message"]);
  assert.deepEqual(f.sent, [[{type:"reply", data:{id:"100"}}, {type:"text", data:{text:"精简回答"}}]]);
  assert.deepEqual(f.attempts(), ["confirmed"]);
});

test("the configured 1500 character budget accepts the original 703 character reply directly", async t => {
  const f = outboundFixture(t);
  f.snap.config.limits.group_max_chars = 1500;
  f.replies.push(longDraft);
  assert.equal((await f.chat()).error, undefined);
  assert.equal(f.requests.length, 1);
  assert.equal(f.sent[0][1].data.text, "字".repeat(703));
  assert.deepEqual(f.attempts(), ["confirmed"]);
});

test("a longer draft uses the live budget and cannot redirect the original quote", async t => {
  const f = outboundFixture(t);
  f.snap.config.limits.group_max_chars = 1500;
  f.replies.push(action("qq_send_message", {text:"🐉".repeat(1501), quote_msg_id:"100"}),
    action("qq_send_message", {text:"简短答复", quote_msg_id:"999"}));
  assert.equal((await f.chat()).error, undefined);
  assert.equal(f.requests.length, 2);
  assert.match(JSON.stringify(f.requests[1].input), /1500/);
  assert.match(JSON.stringify(f.requests[1].input), /1501/);
  assert.deepEqual(f.sent, [[{type:"reply", data:{id:"100"}}, {type:"text", data:{text:"简短答复"}}]]);
});

test("a recall during shortening interrupts the rewrite before any QQ attempt", async t => {
  const f = outboundFixture(t);
  f.replies.push(longDraft);
  const running = f.chat();
  await until(() => f.requests.length === 2);
  await f.driver.invalidateScopeConversation(group, "message_recalled");
  assert.match((await running).error!, /撤销/);
  assert.ok(f.events.includes("turn/interrupt"));
  assert.deepEqual(f.sent, []);
  assert.deepEqual(f.attempts(), []);
});

test("a rewrite is checked again, cannot switch tools, and never gets a second rewrite", async t => {
  for (const replacement of [longDraft, action("qq_send_message", {text:"agent-home"}), action("memory_read", {path:"public/test.md"})]) {
    const f = outboundFixture(t);
    f.replies.push(longDraft, replacement, action("qq_send_message", {text:"unexpected"}));
    assert.ok((await f.chat()).error);
    assert.equal(f.requests.length, 2);
    assert.ok(f.calls.every(name => name === "qq_send_message"));
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.attempts(), []);
  }
});

test("rejecting a forbidden path or too many bubbles does not authorize a rewrite", async t => {
  for (const args of [{text:"agent-home"}, {segments:["甲","乙"]}]) {
    const f = outboundFixture(t);
    f.replies.push(action("qq_send_message", args), action("qq_send_message", {text:"unexpected"}));
    assert.ok((await f.chat()).error);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.attempts(), []);
  }
});

test("unknown delivery, transport exceptions and partial sends never trigger shortening or replay", async t => {
  for (const outcome of ["unknown", "throw", "partial"] as const) {
    const f = outboundFixture(t, outcome);
    f.snap.config.limits.group_max_bubbles = 2;
    f.snap.config.models.turn_timeout_ms = 5000;
    const partial = outcome === "partial";
    f.replies.push(action("qq_send_message", {segments:partial ? ["甲", "乙"] : ["甲"]}), action("qq_send_message", {text:"duplicate"}));
    await f.chat();
    assert.equal(f.requests.length, 1);
    assert.equal(f.sent.length, partial ? 2 : 1);
    assert.deepEqual(f.attempts(), partial ? ["confirmed", "unknown"] : [outcome === "throw" ? "in_flight" : "unknown"]);
  }
});

test("Codex decisions use the active scope, resume only that scope and rotate on persona changes", async t => {
  const f = fixture(t);
  f.replies.push(action("memory_read", {path: "public/test.md"}), action("qq_send_message", {text:"first"}),
    action("silent"), action("qq_send_message", {text:"second"}), action("silent"));
  const first = await f.chat();
  assert.equal(first.error, undefined);
  assert.equal(first.lastStepContextTokens, 99);
  assert.equal(first.cumulativeInputTokens, 234);
  assert.equal(f.requests.length, 2);
  assert.equal((await f.chat()).conversationId, first.conversationId);
  assert.notEqual((await f.chat("private:54321")).conversationId, first.conversationId);
  f.snap.personaText += " v2";
  assert.notEqual((await f.chat()).conversationId, first.conversationId);
  assert.deepEqual(f.sends, [group + "/first", "private:54321/second"]);
  assert.equal(f.events.filter(x => x === "thread/resume").length, 1);
  assert.equal(f.events.filter(x => x === "account/rateLimits/read").length, 5);
});

test("selecting a new main model takes effect next turn and preserves separate sleep settings", async t => {
  const f = fixture(t);
  f.replies.push(action("silent"),action("silent"),action("silent"),'{"text":"ok"}');
  const first = await f.chat();
  f.snap.config.codex.model = "other-model";
  f.snap.config.codex.reasoning_effort = "high";
  f.driver.onConfigOrPersonaUpdated("unchanged");
  const next = await f.chat();
  assert.equal(next.error, undefined);
  assert.notEqual(next.conversationId, first.conversationId);
  assert.equal(f.requests[1].effort, "high");
  assert.equal(f.db.getScopeSession(group)?.model_id, "other-model");
  assert.equal((await f.chat()).conversationId, next.conversationId);
  await f.driver.runOneShotJson("sleep", {type:"object",properties:{text:{type:"string"}}});
  assert.deepEqual(f.openedModels, ["test-model","other-model","other-model","test-sleep"]);
});

test("sleep model changes preserve the chat session and follow the main selection or CLI default when cleared", async t => {
  const f = fixture(t);
  const codex = f.snap.config.codex;
  const distill = async () => {
    f.replies.push('{"text":"ok"}');
    await f.driver.runOneShotJson("sleep", {type:"object",properties:{text:{type:"string"}}});
  };
  f.replies.push(action("silent"));
  const first = await f.chat();
  assert.equal(first.error, undefined);
  codex.sleep_model = "other-sleep";
  f.driver.onConfigOrPersonaUpdated("unchanged");
  await distill();
  assert.equal(f.driver.targetChatModel, "test-model");
  assert.equal(f.requests[1].effort, "medium");
  f.replies.push(action("silent"));
  assert.equal((await f.chat()).conversationId, first.conversationId);
  codex.sleep_model = "";
  await distill();
  codex.model = "new-main";
  await distill();
  codex.model = "";
  await distill();
  assert.deepEqual(f.openedModels, ["test-model", "other-sleep", "test-model", "test-model", "new-main", undefined]);
  assert.deepEqual(f.sends, []);
});

test("distillation effort can be pinned or follow changing chat effort independently of the model", async t => {
  const f = fixture(t);
  const codex = f.snap.config.codex;
  const schema = {type:"object", properties:{text:{type:"string"}}};
  const distill = async (model: string, effort: string) => {
    f.replies.push('{"text":"ok"}');
    await f.driver.runOneShotJson("sleep", schema);
    assert.equal(f.openedModels.at(-1), model);
    assert.equal(f.requests.at(-1)?.effort, effort);
  };
  f.replies.push(action("silent"));
  const first = await f.chat();
  assert.equal(first.error, undefined);
  codex.sleep_reasoning_effort = "low";
  f.driver.onConfigOrPersonaUpdated("unchanged");
  await distill("test-sleep", "low");
  // Morning briefs still use the distillation model with the chat effort.
  f.replies.push('{"text":"ok"}');
  await f.driver.runOneShotJson("brief", schema, undefined, "brief");
  assert.equal(f.openedModels.at(-1), "test-sleep");
  assert.equal(f.requests.at(-1)?.effort, "medium");
  codex.sleep_model = "";
  codex.reasoning_effort = "xhigh";
  await distill("test-model", "low");
  f.replies.push(action("silent"));
  assert.equal((await f.chat()).conversationId, first.conversationId);
  assert.equal(f.requests.at(-1)?.effort, "xhigh");
  codex.sleep_reasoning_effort = "";
  await distill("test-model", "xhigh");
  codex.sleep_model = "test-sleep";
  codex.reasoning_effort = "high";
  await distill("test-sleep", "high");
  assert.deepEqual(f.sends, []);
});

test("Missing, exhausted and blocked subscription windows prevent any inference", async t => {
  const f = fixture(t);
  for (const allowed of [null, false]) {
    f.limits.ordinaryUsageAllowed = allowed;
    assert.ok((await f.chat()).error);
  }
  f.limits.ordinaryUsageAllowed = true;
  f.limits.rateLimits.primary.usedPercent = 100;
  assert.ok((await f.chat()).error);
  f.limits.rateLimits.primary.usedPercent = 12;
  f.limits.rateLimits.spendControlReached = true;
  assert.ok((await f.chat()).error);
  assert.equal(schedulingMode(f.driver), "emergency");
  assert.equal(f.events.includes("thread/start"), false);
  f.limits.rateLimits.spendControlReached = false;
  f.replies.push(action("silent"));
  assert.ok(!(await f.chat()).error);
  assert.equal(schedulingMode(f.driver), "normal");
});

test("A second message in the same group gets a reply before search finishes, then the original is quoted", async t => {
  const queries: string[] = [];
  const delayed = Promise.withResolvers<string>();
  const f = fixture(t, async (_root,_network,query) => {
    queries.push(query);
    return delayed.promise;
  });
  f.snap.config.codex.reasoning_effort = "high";
  f.snap.config.codex.sleep_reasoning_effort = "low";
  f.replies.push(action("search_web",{query:"最新 LTS",intent:"requested", source_msg_id:"101"}),
    action("qq_send_message",{text:"在呢"}), JSON.stringify({text:"查到了 https://example.org/"}));
  f.inbound("101","帮我查最新 LTS");
  await until(() => f.sends.length === 1 && !f.queue.activeScopeCount);
  assert.match(f.sends[0]!, /派分身/);
  assert.equal(f.db.reviews.list({msgId:"101"}).items[0]?.status, "pending");
  assert.deepEqual(queries,["最新 LTS"]);
  const primary = f.db.getScopeSession(group)!.conversation_id;
  f.inbound("102","你还在吗");
  await until(() => f.sends.length === 2 && !f.queue.activeScopeCount);
  assert.equal(f.sends[1], group + "/在呢");
  assert.equal(f.driver.tasks.pool.stats().running, 1);
  assert.match(JSON.stringify(f.requests[1]!.input),/尚未回送/);
  delayed.resolve("检索成功 https://example.org/");
  await until(() => !f.driver.tasks.pool.list(group).length);
  assert.match(JSON.stringify(f.requests[2]!.input),/https:\/\/example.org/);
  assert.match(JSON.stringify(f.requests[2]!.input),/你还在吗/);
  assert.deepEqual(f.requests.map(r => r.effort), ["high", "high", "high"]);
  assert.deepEqual(f.ephemeralModels, ["test-model"]);
  assert.deepEqual(f.quotes,["101",undefined,"101"]);
  assert.equal(f.sends[2],group+"/查到了 https://example.org/");
  const review = f.db.reviews.list({msgId:"101"}).items[0]!;
  assert.equal(review.status,"sent");
  assert.equal(review.sent,2);
  assert.equal(f.db.reviews.list({msgId:"102"}).items[0]?.sent,1);
  assert.ok(review.events.some(event => event.stage === "分身回传" && event.taskId));
  assert.doesNotMatch(JSON.stringify(review.events),/example.org|最新 LTS/);
  assert.equal(f.db.getScopeSession(group)!.conversation_id,primary);
});

test("follow-up model and effort resolve independently at delivery without changing chat or distillation", async t => {
  let pending: PromiseWithResolvers<string>;
  const f = fixture(t, async () => pending.promise);
  f.snap.config.codex.sleep_reasoning_effort = "low";
  const run = async (id: string, picks: Partial<typeof f.snap.config.codex>, model: string | undefined, effort: string) => {
    pending = Promise.withResolvers<string>();
    const query = "公开资料 " + id;
    f.replies.push(action("search_web", {query, intent:"requested"}), '{"text":"整理好了"}');
    f.inbound(id, "请帮我查" + query);
    await until(() => f.driver.tasks.pool.stats().running === 1 && !f.queue.activeScopeCount);
    const chatThread = f.db.getScopeSession(group)!.conversation_id;
    assert.equal(f.openedModels.at(-1), f.snap.config.codex.model || undefined);
    assert.equal(f.requests.at(-1)?.effort, f.snap.config.codex.reasoning_effort);
    // Replace the settings object after the search has started, as on a hot reload.
    f.snap.config.codex = { ...f.snap.config.codex, ...picks };
    f.driver.onConfigOrPersonaUpdated("unchanged");
    const previousReplies = f.ephemeralModels.length;
    pending.resolve("公开资料 https://example.org/");
    await until(() => !f.driver.tasks.pool.list(group).length);
    assert.equal(f.ephemeralModels.length, previousReplies + 1);
    assert.equal(f.ephemeralModels.at(-1), model);
    assert.equal(f.requests.at(-1)?.effort, effort);
    assert.notEqual(f.requests.at(-1)?.threadId, chatThread);
    assert.equal(f.db.getScopeSession(group)!.conversation_id, chatThread);
    assert.equal(f.sends.at(-1), group + "/整理好了");
    assert.equal(f.quotes.at(-1), id);
    return chatThread;
  };
  const original = await run("111", {followup_model:"reply-model", followup_reasoning_effort:"xhigh"}, "reply-model", "xhigh");
  f.replies.push('{"text":"ok"}');
  await f.driver.runOneShotJson("sleep", {type:"object", properties:{text:{type:"string"}}});
  assert.equal(f.ephemeralModels.at(-1), "test-sleep");
  assert.equal(f.requests.at(-1)?.effort, "low");
  const resumed = await run("112", {followup_reasoning_effort:"", reasoning_effort:"high"}, "reply-model", "high");
  assert.equal(resumed, original);
  await run("113", {followup_model:"", model:"new-main", followup_reasoning_effort:"medium"}, "new-main", "medium");
  await run("114", {model:"", followup_reasoning_effort:""}, undefined, "high");
});

test("A recall aborts the pending Grok lookup and no further action is executed", async t => {
  const searching = Promise.withResolvers<AbortSignal>();
  const f = fixture(t, async (_root,_network,_query,signal) => {
    searching.resolve(signal);
    return new Promise<string>(resolve => signal.addEventListener("abort",()=>resolve("late result")));
  });
  f.replies.push(action("search_web",{query:"公开搜索",intent:"autonomous"}),action("qq_send_message",{text:"late"}));
  f.inbound("201","一条普通问题");
  await until(() => f.driver.tasks.pool.stats().running === 1 && !f.queue.activeScopeCount);
  const signal = await searching.promise;
  await f.queue.handleRecall({scopeKey:group, groupId:"12345", isGroup:true, platformMsgId:"201", userId:"54321", operatorId:"54321"});
  assert.ok(signal.aborted);
  assert.equal(f.db.reviews.list({msgId:"201"}).items[0]?.status,"canceled");
  assert.equal(f.driver.tasks.pool.list(group).length,0);
  assert.equal(f.requests.length,1);
  assert.deepEqual(f.sends,[]);
});

test("Malformed output, unlisted actions, and attempted target override cannot send", async t => {
  const f = fixture(t);
  f.replies.push("text", action("shell"), action("qq_send_message", {text:"should fail", group_id:"12345"}));
  for (let i = 0; i < 3; i++) assert.ok((await f.chat()).error);
  assert.deepEqual(f.sends, []);
});

test("recalling an old task preserves a different unread message without replaying the task", async t => {
  const f = fixture(t, async (_root,_network,_query,signal) =>
    new Promise<string>(resolve => signal.addEventListener("abort",()=>resolve("discard"))));
  f.replies.push(action("search_web", {intent:"requested", query:"test weather"}));
  f.inbound("301","请帮我查天气");
  await until(() => f.sends.length === 1 && !f.queue.activeScopeCount);
  f.inbound("302","这是一条新消息");
  await until(() => f.requests.length === 2);
  f.replies.push(action("qq_send_message",{text:"收到新消息"}));
  await f.queue.handleRecall({scopeKey:group, groupId:"12345", isGroup:true, platformMsgId:"301",
    userId:"54321", operatorId:"54321"});
  await until(() => f.sends.length === 2 && !f.queue.activeScopeCount);
  assert.equal(f.sends[1],group+"/收到新消息");
  assert.equal(f.requests.length,3);
  assert.doesNotMatch(JSON.stringify(f.requests[2]!.input),/请帮我查天气/);
  assert.equal(f.driver.tasks.pool.list(group).length,0);
  f.inbound("302","这是一条新消息");
  assert.equal(f.queue.pendingScopeCount,0);
});

test("a follow-up being composed holds no chat lock, and recalling it interrupts only its formatter", async t => {
  const f = fixture(t, async () => "public sources");
  f.replies.push(action("search_web", {intent:"requested", query:"news"}));
  f.inbound("401","请帮我查新闻");
  await until(() => f.requests.length === 2 && !f.queue.activeScopeCount);
  assert.equal(f.driver.tasks.pool.stats().delivering,1);
  f.replies.push(action("qq_send_message",{text:"聊天继续"}));
  f.inbound("402","你好");
  await until(() => f.sends.length === 2 && !f.queue.activeScopeCount);
  assert.equal(f.sends[1],group+"/聊天继续");
  assert.equal(f.requests[0]!.threadId,f.requests[2]!.threadId);
  assert.notEqual(f.requests[0]!.threadId,f.requests[1]!.threadId);
  await f.queue.handleRecall({scopeKey:group, groupId:"12345", isGroup:true, platformMsgId:"401",
    userId:"54321", operatorId:"54321"});
  await until(() => f.events.includes("turn/interrupt"));
  assert.equal(f.sends.length,2);
});

test("Recall interrupts an unfinished first turn and prevents later resume", async t => {
  const f = fixture(t);
  const running = f.chat();
  await f.started.promise;
  await f.driver.invalidateScopeConversation(group, "message_recalled");
  assert.match((await running).error!, /撤销/);
  assert.ok(f.events.includes("turn/interrupt"));
  assert.equal(f.db.getScopeSession(group), undefined);
  assert.equal(f.sends.length, 0);
});

test("Timeout or CLI disconnect ends the turn without replay or fallback", async t => {
  const f = fixture(t);
  f.snap.config.models.turn_timeout_ms = 30;
  assert.equal((await f.chat()).timedOut, true);
  const next = f.chat();
  await new Promise(resolve => setImmediate(resolve));
  f.disconnect();
  assert.match((await next).error!, /断开/);
  assert.equal(f.driver.getCodexStatus().available, false);
  assert.equal(f.requests.length, 2);
});

test("Background structured JSON jobs use a separate model and cannot call QQ", async t => {
  const f = fixture(t);
  const schema = { type: "object", properties: { value: {type:"array",items:{type:"string"}} } };
  f.replies.push(action("qq_send_message", {text:"no"}), '{"value":["ok"]}');
  await assert.rejects(f.driver.runOneShotJson("test", schema), /结构校验/);
  assert.deepEqual(await f.driver.runOneShotJson("test", schema), {value:["ok"]});
  assert.deepEqual(f.openedModels, ["test-sleep", "test-sleep"]);
  assert.equal(f.sends.length, 0);
  assert.equal(f.db.listAllScopeSessions().length, 0);
  assert.equal((f.requests[0]!.outputSchema as Fields).additionalProperties, false);
});

// The outer decision is valid. Only the string holding the QQ arguments is malformed.
const brokenSend = JSON.stringify({ action: "qq_send_message", arguments_json: '{"text":"损坏的虚构草稿' });

test("Codex preserves raw LF, CRLF and tabs in nested QQ text without another model turn", async t => {
  const f = outboundFixture(t);
  const text = '第一行 "引号"\n第二行\r\n第三行\t路径 A\\B';
  const inner = JSON.stringify({ text, quote_msg_id: "903" }, null, 2)
    .replaceAll("\\n", "\n").replaceAll("\\r", "\r").replaceAll("\\t", "\t");
  f.replies.push(JSON.stringify({ action: "qq_send_message", arguments_json: inner }));
  f.inbound("903", "多行回复");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.sent, [[{ type: "reply", data: { id: "903" } }, { type: "text", data: { text } }]]);
  assert.deepEqual(f.attempts(), ["confirmed"]);
  const events = f.db.reviews.list({ msgId: "903" }).items[0]!.events;
  assert.equal(events.filter(e => e.stage === "格式修复").length, 1);
  assert.equal(f.db.reviews.list({ status: "format_error" }).items[0]?.status, "sent");
  assert.doesNotMatch(JSON.stringify(events), /格式纠错|第一行|第二行|第三行/);
});

test("a correction during shortening keeps the original quote, and both budgets are bounded", async t => {
  const f = outboundFixture(t);
  f.replies.push(longDraft, brokenSend, JSON.stringify({ text: "短回复" }));
  assert.equal((await f.chat()).error, undefined);
  assert.equal(f.requests.length, 3);
  assert.equal(f.sent[0][0].data.id, "100");
  assert.deepEqual(f.attempts(), ["confirmed"]);

  const g = outboundFixture(t);
  g.replies.push(brokenSend, JSON.stringify({ text: "长".repeat(701) }), brokenSend,
    JSON.stringify({ text: "不能再次纠错" }));
  assert.match((await g.chat()).error!, /格式错误/);
  assert.equal(g.requests.length, 3);
  assert.deepEqual(g.attempts(), []);
});

test("format recovery never bypasses the outbound guard or accepts target overrides", async t => {
  for (const replies of [
    [brokenSend, JSON.stringify({text:"agent-home"})],
    [JSON.stringify({ action:"qq_send_message", arguments_json:'{"text":"正文\n下一行","group_id":"999"}' })],
    [JSON.stringify({ action:"qq_send_message", arguments_json:'{"text":"正文","quote_msg_id":"1\n2"}' })],
  ]) {
    const f = outboundFixture(t);
    f.replies.push(...replies);
    assert.ok((await f.chat()).error);
    assert.equal(f.requests.length,replies.length);
    assert.deepEqual(f.attempts(), []);
    assert.deepEqual(f.sent, []);
  }
});

test("unconfirmed receipts before or after correction cannot trigger another send", async t => {
  const f = outboundFixture(t, "unknown");
  f.replies.push(brokenSend, JSON.stringify({text:"修好"}), action("qq_send_message", {text:"重复"}));
  assert.ok((await f.chat()).error);
  assert.equal(f.requests.length,2);
  assert.deepEqual(f.attempts(), ["unknown"]);
  assert.equal(f.sent.length,1);
  const g = outboundFixture(t);
  g.db.registerOutboundAttempt("fixture-turn", 1, group, "已提交");
  g.replies.push(brokenSend, JSON.stringify({text:"重复"}));
  assert.ok((await g.chat()).error);
  assert.equal(g.requests.length,1);
  assert.deepEqual(g.attempts(), ["in_flight"]);
  assert.deepEqual(g.sent,[]);
});

test("Codex repairs a malformed QQ draft once in the same thread with a text-only schema and a redacted review", async t => {
  const f = outboundFixture(t);
  const text = "修改后的虚构回答";
  f.replies.push(brokenSend, JSON.stringify({ text }));
  f.inbound("904", "帮我看看测试图");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length, 2);
  assert.equal(f.requests[1].threadId, f.requests[0].threadId);
  assert.equal(f.openedModels.length, 1);
  const schema = f.requests[1].outputSchema as Fields;
  assert.equal(schema.type, "object");
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ["text"]);
  assert.deepEqual(schema.properties, { text: { type: "string" } });
  assert.deepEqual(f.calls, ["qq_send_message"]);
  assert.deepEqual(f.sent, [[{ type: "reply", data: { id: "904" } }, { type: "text", data: { text } }]]);
  assert.deepEqual(f.attempts(), ["confirmed"]);
  const review = f.db.reviews.list({ msgId: "904" });
  assert.equal(review.total, 1);
  const item = review.items[0]!;
  assert.equal(item.status, "sent");
  assert.equal(item.sent, 1);
  assert.equal(item.events.filter(e => e.stage === "参数解析失败").length, 1);
  assert.equal(item.events.filter(e => e.stage === "格式纠错").length, 2);
  assert.doesNotMatch(JSON.stringify(item.events), /损坏的虚构草稿|修改后的虚构回答|重新确认/);
});

test("Codex rejects a second malformed result, tool switch or quote override without any QQ attempt", async t => {
  for (const correction of [
    '{"text":"仍然损坏',
    action("memory_read", { path: "public/test.md" }),
    JSON.stringify({ text: "错发引用", quote_msg_id: "999" }),
  ]) {
    const f = outboundFixture(t);
    f.replies.push(brokenSend, correction, JSON.stringify({ text: "不应再次纠错" }));
    f.inbound("905", "测试纠错边界");
    await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.sent, []);
    assert.deepEqual(f.attempts(), []);
    const item = f.db.reviews.list({ msgId: "905" }).items[0]!;
    assert.equal(item.status, "error");
    assert.equal(item.events.filter(e => e.stage === "格式纠错").length, 2);
    assert.doesNotMatch(JSON.stringify(item.events), /损坏的虚构草稿|仍然损坏|public\/test|错发引用|重新确认/);
  }
});

test("Codex never offers QQ repair for a broken outer envelope, unauthorized action or unrelated tool", async t => {
  for (const input of [
    '{"action":"qq_send_message","arguments_json":',
    JSON.stringify({ action: "qq_send_message", arguments_json: { text: "非字符串参数" } }),
    JSON.stringify({ action: "qq_send_message", arguments_json: "{", group_id: "54321" }),
    JSON.stringify({ action: "unknown_action", arguments_json: "{" }),
    JSON.stringify({ action: "memory_read", arguments_json: "{" }),
  ]) {
    const f = outboundFixture(t);
    f.replies.push(input, JSON.stringify({ text: "不应发出" }));
    assert.ok((await f.chat()).error);
    assert.equal(f.requests.length, 1);
    assert.deepEqual(f.calls, []);
    assert.deepEqual(f.attempts(), []);
  }
});

test("Codex repairs the final text after inspecting a card without re-reading the card or submitting twice", async t => {
  const f = outboundFixture(t);
  const dispatch = f.router.dispatchToolCall;
  f.router.dispatchToolCall = async (...args) => {
    if (args[1] !== "qq_inspect_card") return dispatch(...args);
    f.calls.push(args[1]);
    return { isError: false, text: "虚构卡片说明" };
  };
  f.replies.push(action("qq_inspect_card", { msg_id: "906" }), brokenSend, JSON.stringify({ text: "卡片摘要" }));
  f.inbound("906", "这张卡片讲了什么");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length, 3);
  assert.equal(new Set(f.requests.map(r => r.threadId)).size, 1);
  assert.match(JSON.stringify(f.requests[1].input), /虚构卡片说明/);
  assert.deepEqual(f.calls, ["qq_inspect_card", "qq_send_message"]);
  assert.deepEqual(f.sent, [[{ type: "reply", data: { id: "906" } }, { type: "text", data: { text: "卡片摘要" } }]]);
  assert.deepEqual(f.attempts(), ["confirmed"]);
  const item = f.db.reviews.list({ msgId: "906" }).items[0]!;
  assert.equal(item.status, "sent");
  assert.doesNotMatch(JSON.stringify(item.events), /虚构卡片说明|损坏的虚构草稿|卡片摘要|重新确认/);
});

test("Codex repair timeout does not restart a direct question or consume a second repair", async t => {
  const f = outboundFixture(t);
  f.snap.config.models.turn_timeout_ms = 100;
  f.replies.push(brokenSend);
  f.inbound("907", "测试格式纠错超时");
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.equal(f.requests.length, 2);
  assert.equal(f.openedModels.length, 1);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.attempts(), []);
  const item = f.db.reviews.list({ msgId: "907" }).items[0]!;
  assert.equal(item.status, "timeout");
  assert.ok(item.events.some(e => e.stage === "格式纠错"));
  assert.ok(!item.events.some(e => e.stage === "重新确认"));
});

test("Codex interrupts a pending text repair on recall before submitting to QQ", async t => {
  const f = outboundFixture(t);
  f.replies.push(brokenSend);
  f.inbound("908", "即将撤回的测试消息");
  await until(() => f.requests.length === 2);
  await f.queue.handleRecall({
    scopeKey: group, groupId: "12345", isGroup: true, platformMsgId: "908", userId: "54321", operatorId: "54321",
  });
  await until(() => !f.queue.activeScopeCount && !f.queue.pendingScopeCount);
  assert.ok(f.events.includes("turn/interrupt"));
  assert.equal(f.requests.length, 2);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.attempts(), []);
  const item = f.db.reviews.list({ msgId: "908" }).items[0]!;
  assert.equal(item.status, "canceled");
  assert.doesNotMatch(JSON.stringify(item), /即将撤回的测试消息|损坏的虚构草稿/);
});
