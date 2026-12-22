import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import type { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { AssistantTasks } from "../src/scheduler/assistant-tasks.ts";
import { TurnTrace } from "../src/scheduler/turn-trace.ts";

const requested = { intent: "requested", query: "  mountain weather  " };
const autonomous = { ...requested, intent: "autonomous" };
const found = JSON.stringify({ summary: "晴天", sources: ["https://example.org/weather"] });

function setup(t: TestContext, trigger: "legacyAt" | "at" | "quote" | "name" | "ambient" = "legacyAt") {
  const db = new RuntimeDB(":memory:", "codex");
  const config = {
    network: { outbound_enabled: true },
    gate: { silent_groups: [] as string[], blocked_groups: [] as string[] },
    limits: { group_max_chars: 700, group_max_bubbles: 1, group_max_web_search_per_turn: 3 },
  };
  const turn: ActiveTurnAuth = {
    backend: "codex", scopeKey: "group:11111", isGroup: true, turnId: "turn-1",
    triggerSenderId: "22222", triggerMsgId: "100", triggeredByHumanAt: trigger === "legacyAt" || trigger === "at",
    targetIsPeerBot: false,
    procGen: "test", conversationId: "thread", quotaMode: "normal", configVersion: 1,
    webSearchCount: 0, usedBrowserSubagent: false, outboundChars: 0, outboundBubbles: 0, cancelled: false,
  };
  if (trigger !== "legacyAt" && trigger !== "ambient") {
    turn.taskSources = [{ msgId: "100", senderId: "22222", direct: true,
      humanAt: trigger === "at", replyToSelf: trigger === "quote" }];
  }
  function message(id: string, text: string, sender = "22222", scope = "group:11111") {
    db.insertMessage({
      scope_key: scope, platform_msg_id: id, raw_text: text, rendered_text: text,
      sender_id: sender, sender_name: "test", is_bot: 0, is_self: 0, media_json: "[]", ts_ms: Date.now(),
    });
  }
  const original = trigger === "legacyAt" ? "帮我查一下山上的天气" : "山上现在是晴天吗？";
  message("100", original);
  const web = Promise.withResolvers<string>();
  const calls: { query: string; signal: AbortSignal }[] = [];
  const pictures: { scope: string; query: string }[] = [];
  const drawings: { worker: ActiveTurnAuth; reference?: string }[] = [];
  const prompts: string[] = [];
  const sent: { id: string; quote?: string; text: string; files?: string[]; sender?: string }[] = [];
  const control = {
    allowDraw: true, ack: undefined as Promise<void> | undefined,
    unknownDelivery: false, attempts: 0, composeError: undefined as Error | undefined,
    draft: undefined as string | undefined, credits: undefined as string[] | undefined,
    response: "山上是晴天 https://example.org/weather" as string | Promise<string>,
  };
  function lostReceipt(auth: ActiveTurnAuth, text: string) {
    control.attempts++;
    if (!control.unknownDelivery) return false;
    db.registerOutboundAttempt(auth.turnId, 1, auth.scopeKey, text);
    db.finalizeOutboundAttempt(auth.turnId, 1, "unknown");
    return true;
  }
  const draw: QqMcpService["drawWithFallbackChain"] = async (worker, args) => {
    drawings.push({ worker, reference: args.reference_media_id });
    worker.background?.captureImage("internal-drawing.png");
    return { ok: true, text: "internal-provider-details" };
  };
  const qq: Partial<QqMcpService> = {
    drawWithFallbackChain: draw, drawWithLocalEngine: draw,
    sendMessage: async (auth, args) => {
      if (auth.turnId === "turn-1") await control.ack;
      if (lostReceipt(auth, args.text!)) return { ok: false, text: "lost receipt" };
      sent.push({ id: auth.turnId, quote: args.quote_msg_id, text: args.text!, sender: auth.triggerSenderId });
      auth.outboundBubbles++;
      return { ok: true, text: "" };
    },
  };
  const router = new DaemonMcpRouter({ qqMcp: qq as QqMcpService, lifeMcp: {} as never, memoryMcp: {} as never });
  const service = new AssistantTasks({
    configMgr: { snapshot: { config, version: 1 }, rootDir: "." } as unknown as ConfigManager,
    db, router, agentHomeDir: ".",
    search: async (_dir, _network, query, signal) => {
      calls.push({ query, signal });
      return web.promise;
    },
    imageSearch: async (_dir, scope, query) => {
      pictures.push({ scope, query });
      return { text: "已找到真实图片 https://example.org/source", files: ["internal-photo.png"], credits: control.credits };
    },
    checkDraw: () => control.allowDraw,
    sendImages: async (auth, files, text, quote) => {
      if (lostReceipt(auth, text)) return { isError: true, text: "lost receipt" };
      sent.push({ id: auth.turnId, quote, text, files, sender: auth.triggerSenderId });
      return { text: "", isError: false };
    },
  }, async prompt => {
    prompts.push(prompt);
    if (control.composeError) throw control.composeError;
    return prompts.length === 1 && control.draft !== undefined ? control.draft : control.response;
  });
  t.after(() => { service.pool.shutdown(); db.close(); });
  return { service, db, config, turn, message, original, web, calls, pictures, drawings, prompts, sent, control };
}

test("an explicit request acknowledges immediately, then replies to the original message with fresh scoped context", async t => {
  const { service, turn, calls, web, message, sent, prompts } = setup(t);
  await service.submit(turn, "search_web", requested);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /分身/);
  assert.equal(calls[0].query, "mountain weather");
  assert.match(service.context(turn.scopeKey), /search_web/);
  assert.doesNotMatch(service.context(turn.scopeKey), /mountain weather/);
  assert.equal(service.context("group:99999"), "");
  turn.cancelled = true; // The originating model turn has finished.
  message("101", "雨衣已经带上了");
  message("102", "another-group", "22222", "group:99999");
  web.resolve(found);
  await flush();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent.map(item => item.quote), ["100", "100"]);
  assert.notEqual(sent[0].id, sent[1].id);
  assert.match(sent[1].text, /晴天/);
  assert.match(prompts[0], /雨衣已经带上了/);
  assert.doesNotMatch(prompts[0], /another-group/);
  assert.equal(service.context(turn.scopeKey), "");
});

test("an oversized follow-up is shortened once before delivery without repeating the lookup", async t => {
  const { service, turn, calls, web, message, control, prompts, sent } = setup(t);
  control.draft = "晴".repeat(703);
  message("102", "other-group", "22222", "group:99999");
  web.resolve(found);
  await service.submit(turn, "search_web", requested);
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(prompts.length, 2);
  assert.ok(prompts[1].includes(control.draft));
  assert.match(prompts[1], /703.*700/);
  assert.doesNotMatch(prompts[1], /other-group/);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, control.response);
  assert.equal(sent[1].quote, "100");
});

test("an oversized image caption reserves room for attribution and reuses the original attachment", async t => {
  const { service, turn, pictures, control, prompts, sent } = setup(t);
  control.draft = "图".repeat(690);
  control.response = "雪山";
  control.credits = ["Author · CC BY · https://example.org/source"];
  await service.submit(turn, "search_images", requested);
  await flush();
  assert.equal(pictures.length, 1);
  assert.equal(prompts.length, 2);
  assert.doesNotMatch(prompts[1], /internal-photo/);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].files, ["internal-photo.png"]);
  assert.equal(sent[1].text, "雪山\n" + control.credits[0]);
});

test("a second oversized follow-up falls back, and a forbidden draft is never rewritten", async t => {
  for (const forbidden of [false, true]) {
    const { service, turn, web, control, prompts, sent } = setup(t);
    control.response = (forbidden ? "agent-home " : "") + "长".repeat(701);
    web.resolve(found);
    await service.submit(turn, "search_web", requested);
    await flush();
    assert.equal(prompts.length, forbidden ? 1 : 2);
    assert.equal(sent.length, 2);
    assert.match(sent[1].text, /没能整理好/);
  }
});

test("recalling a message while shortening suppresses the result", async t => {
  const { service, turn, web, control, prompts, sent } = setup(t);
  const revised = Promise.withResolvers<string>();
  control.draft = "长".repeat(701);
  control.response = revised.promise;
  web.resolve(found);
  await service.submit(turn, "search_web", requested);
  await flush();
  assert.equal(prompts.length, 2);
  service.pool.cancel(turn.scopeKey, turn.triggerMsgId);
  revised.resolve("迟到的结果");
  await flush();
  assert.equal(sent.length, 1);
});

test("a fast provider cannot race the acknowledgement, even when the transport stalls", async t => {
  const { service, turn, control, sent, prompts, web } = setup(t);
  const ack = Promise.withResolvers<void>();
  control.ack = ack.promise;
  web.resolve(found);
  const submitted = service.submit(turn, "search_web", requested);
  await flush();
  assert.equal(service.pool.stats().delivering, 1);
  assert.equal(prompts.length + sent.length, 0);
  ack.resolve();
  await submitted;
  await flush();
  assert.equal(sent.length, 2);
  assert.match(sent[0].text, /分身/);
  assert.match(sent[1].text, /晴天/);
});

test("follow-ups serialize in each group without delaying work or replies in other groups", async t => {
  const { service, turn, control, web, message, prompts, sent } = setup(t);
  const slowReply = Promise.withResolvers<string>();
  control.response = slowReply.promise;
  web.resolve(found);
  await service.submit(turn, "search_web", requested);
  await flush();
  assert.equal(prompts.length, 1);
  control.response = "天气正常 https://example.org/weather";
  message("101", "查另一个地方");
  message("102", "另一个群的问题", "33333", "group:99999");
  await service.submit({ ...turn, turnId: "next", triggerMsgId: "101", outboundBubbles: 0 }, "search_web",
    { ...requested, query: "valley weather" });
  await service.submit({ ...turn, turnId: "other", triggerMsgId: "102", triggerSenderId: "33333",
    scopeKey: "group:99999", outboundBubbles: 0 }, "search_web", requested);
  await flush();
  assert.equal(prompts.length, 2);
  assert.match(prompts[1], /另一个群的问题/);
  assert.deepEqual(sent.map(s => s.quote), ["100", "101", "102", "102"]);
  assert.deepEqual(service.pool.stats(), { pending: 0, running: 0, delivering: 2 });
  slowReply.resolve("山上是晴天 https://example.org/weather");
  await flush();
  assert.deepEqual(sent.slice(4).map(s => s.quote), ["100", "101"]);
});

test("autonomous lookups are silent on dispatch and reply naturally without a quote if relevant", async t => {
  const { service, turn, web, sent } = setup(t, "ambient");
  await service.submit(turn, "search_web", autonomous);
  assert.equal(sent.length, 0);
  web.resolve(found);
  await flush();
  assert.equal(sent.length, 1);
  assert.ok(!sent[0].quote);
  assert.doesNotMatch(sent[0].text, /分身/);
  assert.match(sent[0].text, /晴天/);
});

for (const reason of ["stale", "already answered", "failed"] as const) {
  test("autonomous results stay silent when " + reason, async t => {
    const { service, turn, message, control, web, sent, prompts, db } = setup(t, "ambient");
    turn.trace = new TurnTrace(db, turn.scopeKey, turn.turnId);
    await service.submit(turn, "search_web", autonomous);
    if (reason === "stale") for (let i = 0; i < 20; i++) message(String(200 + i), "新话题");
    if (reason === "already answered") control.response = "";
    if (reason === "failed") web.reject(new Error("secret-provider-output"));
    else web.resolve(found);
    await flush();
    assert.equal(prompts.length, reason === "already answered" ? 1 : 0);
    assert.equal(sent.length, 0);
    assert.equal(service.pool.list(turn.scopeKey).length, 0);
    const status = reason === "already answered" ? "silent" : reason === "stale" ? "stale" : "task_failed";
    assert.equal(db.reviews.list({ turnId: turn.turnId }).items[0]?.status, status);
  });
}

test("a batch can only select a matching sender and message in the current authorized batch", async t => {
  const { service, turn, message, calls, web, sent } = setup(t);
  message("99", "历史消息");
  message("101", "别人的问题", "33333");
  message("102", "错误的发送人", "33333");
  turn.triggerSenderId = "33333";
  turn.triggerMsgId = "101";
  turn.taskSources = [
    { msgId: "100", senderId: "22222", direct: true, humanAt: true },
    { msgId: "101", senderId: "33333", direct: false, humanAt: false },
    { msgId: "102", senderId: "22222", direct: true, humanAt: true },
  ];
  for (const id of [undefined, "99", "102", "404"]) await service.submit(turn, "search_web", { ...requested, source_msg_id: id });
  assert.equal(calls.length + sent.length, 0);
  await service.submit(turn, "search_web", { ...requested, source_msg_id: "100" });
  assert.equal(service.pool.list(turn.scopeKey)[0].senderId, "22222");
  web.resolve(found);
  await flush();
  assert.deepEqual(sent.map(s => s.quote), ["100", "100"]);
  assert.equal(sent[1].sender, "22222");
});

test("another speaker cannot cancel an existing request but the original user can", async t => {
  const { service, turn, message, calls, web, sent, prompts } = setup(t);
  await service.submit(turn, "search_web", requested);
  message("101", "别查了", "33333");
  await service.cancelOwn({ ...turn, turnId: "other", triggerMsgId: "101", triggerSenderId: "33333" }, { msg_id: "100" });
  assert.equal(calls[0].signal.aborted, false);
  message("102", "不用查了");
  const mixed = {...turn, triggerMsgId:"102", taskSources: [
    {msgId:"101", senderId:"33333", direct:true, humanAt:true},
    {msgId:"102", senderId:"22222", direct:true, humanAt:true},
  ]};
  await service.cancelOwn(mixed,{msg_id:"100"});
  assert.equal(calls[0].signal.aborted,false);
  await service.cancelOwn({ ...turn, turnId: "cancel", triggerMsgId: "102" }, { msg_id: "100" });
  assert.equal(calls[0].signal.aborted, true);
  web.resolve(found);
  await flush();
  assert.equal(prompts.length, 0);
  assert.deepEqual(sent.map(s => s.quote), ["100", "101", "102"]);
});

test("silent research never masks a later explicit request for the same keywords", async t => {
  const { service, turn, web, sent, message, calls } = setup(t, "ambient");
  await service.submit(turn,"search_web",autonomous);
  message("101","请帮我查一下这个");
  await service.submit({...turn,triggerMsgId:"101"},"search_web",requested);
  assert.equal(calls.length,1);
  assert.equal(service.pool.list(turn.scopeKey)[0]!.msgId,"101");
  assert.equal(sent[0].quote,"101");
  web.resolve(found);
  await flush();
  assert.ok(sent.some(s=>s.quote==="101" && s.text.includes("晴天")));
  assert.equal(sent.length,2);
});

test("different viewed screenshots with the same search words each receive an answer", async t => {
  const { service, turn, message, db, calls, web, sent } = setup(t,"at");
  message("101","另一张图呢？");
  for (const msgId of ["100","101"]) {
    const mediaId = "img_" + msgId;
    db.updateMessageRenderedText(turn.scopeKey,msgId,"图 " + msgId,JSON.stringify([mediaId]));
    db.upsertMediaItem({media_id:mediaId, scope_key:turn.scopeKey,kind:"image",md5:"",file_ref:"",url:"",
      package_id:"",emoji_id:"",sub_type:0,size_bytes:0,duration_sec:0,local_path:"",created_ms:Date.now()});
    await service.submit({...turn, turnId:"question-"+msgId,triggerMsgId:msgId,
      taskSources:[{msgId,senderId:"22222",direct:true,humanAt:true}],
      viewedImages:[{scopeKey:turn.scopeKey,mediaId,digest:"different-"+msgId}]}, "search_web", autonomous);
  }
  assert.equal(calls.length,2);
  assert.equal(sent.length,0);
  web.resolve(found);
  await flush();
  assert.deepEqual(sent.map(s=>s.quote).sort(),["100","101"]);
});

test("no autonomous interjection if a new answer arrived during composition", async t => {
  const { service, turn, web, sent, control, message } = setup(t, "ambient");
  const composed = Promise.withResolvers<string>();
  control.response = composed.promise;
  await service.submit(turn,"search_web",autonomous);
  web.resolve(found);
  await flush();
  message("101","已经解决了");
  composed.resolve("刚好查到了");
  await flush();
  assert.equal(sent.length,0);
});

for (const [trigger, label] of [["at", "an @"], ["quote", "a quote"], ["legacyAt", "an @ without source metadata"]] as const) {
  test("a silent lookup for " + label + " still answers the original question after a flood and another answer", async t => {
    const { service, turn, message, original, calls, control, web, sent, prompts } = setup(t, trigger);
    const composed = Promise.withResolvers<string>();
    control.response = composed.promise;
    await service.submit(turn, "search_web", autonomous);
    assert.equal(sent.length, 0);
    const [task] = service.pool.list(turn.scopeKey);
    assert.equal(task.requested, false);
    assert.equal(task.mustReply, true);
    turn.cancelled = true; // The chat turn has ended normally.
    for (let i = 0; i < 25; i++) message(String(200 + i), "讨论新话题", "33333");
    web.resolve(found);
    await flush();
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(original));
    assert.doesNotMatch(prompts[0], /text 必须为空/);
    message("300", "我已经回答过了", "33333");
    composed.resolve("山上是晴天 https://example.org/weather");
    await flush();
    assert.equal(calls.length, 1);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].sender, "22222");
    assert.equal(sent[0].quote, "100");
    assert.match(sent[0].text, /晴天/);
    assert.doesNotMatch(sent[0].text, /分身/);
  });
}

test("a quoted question still gets its answer outside the ambient two-minute window", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_800_000_000_000 });
  const { service, turn, web, sent } = setup(t, "quote");
  await service.submit(turn, "search_web", autonomous);
  t.mock.timers.tick(121_000);
  web.resolve(found);
  await flush();
  assert.deepEqual(sent.map(s => s.quote), ["100"]);
  assert.match(sent[0].text, /晴天/);
});

for (const problem of ["blank draft", "reply model failure", "empty search", "provider failure"] as const) {
  test("a silent lookup for an @ mention reports " + problem + " once without private diagnostics", async t => {
    const { service, turn, control, web, prompts, sent, db } = setup(t, "at");
    turn.trace = new TurnTrace(db, turn.scopeKey, turn.turnId);
    await service.submit(turn, "search_web", autonomous);
    assert.equal(sent.length, 0);
    control.response = "   ";
    if (problem === "reply model failure") control.composeError = new Error("secret-reply-error");
    if (problem === "provider failure") web.reject(new Error("secret-provider-output"));
    else web.resolve(problem === "empty search" ? "" : found);
    await flush();
    const composeFailed = problem === "blank draft" || problem === "reply model failure";
    assert.equal(prompts.length, composeFailed ? 1 : 0);
    assert.deepEqual(sent.map(s => s.quote), ["100"]);
    assert.ok(sent[0].text.trim());
    assert.doesNotMatch(sent[0].text, /secret-|派分身/);
    const status = composeFailed ? "compose_failed" : "task_failed";
    const record = db.reviews.list({ turnId: turn.turnId, status }).items[0]!;
    assert.equal(record.status, "sent");
    assert.equal(record.sent, 1);
    assert.doesNotMatch(JSON.stringify(record.events), /secret-/);
  });
}

test("a quoted autonomous image lookup returns the source image once even if the caption is blank", async t => {
  const { service, turn, pictures, control, sent } = setup(t, "quote");
  control.response = "";
  control.credits = ["Author · CC BY · https://example.org/source"];
  await service.submit(turn, "search_images", autonomous);
  await flush();
  assert.equal(pictures.length, 1);
  assert.deepEqual(sent.map(s => s.quote), ["100"]);
  assert.deepEqual(sent[0].files, ["internal-photo.png"]);
  assert.ok(sent[0].text.includes(control.credits[0]));
});

test("a rejected addressed lookup answers without disclosing the query or claiming a worker started", async t => {
  const { service, turn, calls, sent } = setup(t, "at");
  await service.submit(turn, "search_web", { ...autonomous, query: "QQ 123456" });
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(turn.webSearchCount, 0);
  assert.deepEqual(sent.map(s => s.quote), ["100"]);
  assert.doesNotMatch(sent[0].text, /123456|派分身/);
});

test("an alias alone does not turn an autonomous lookup into a mandatory reply", async t => {
  const { service, turn, control, web, sent, prompts } = setup(t, "name");
  control.response = "";
  await service.submit(turn, "search_web", autonomous);
  web.resolve(found);
  await flush();
  assert.equal(prompts.length, 1);
  assert.equal(sent.length, 0);
});

test("an @ takes over an ambient lookup once, with delivery and recall bound to the new question", async t => {
  const { service, turn, web, message, calls, sent } = setup(t, "ambient");
  await service.submit(turn, "search_web", autonomous);
  message("101", "山上天气怎么样？");
  const addressed = { ...turn, triggerMsgId: "101", triggeredByHumanAt: true, turnId: "turn-2",
    taskSources: [{ msgId: "101", senderId: "22222", humanAt: true, direct: true }] };
  await service.submit(addressed, "search_web", autonomous);
  await service.submit(addressed, "search_web", autonomous);
  const jobs = service.pool.list(turn.scopeKey);
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].mustReply, true);
  assert.equal(jobs[0].msgId, "101");
  assert.equal(sent.length, 0);
  service.pool.cancel(turn.scopeKey, "100");
  assert.equal(calls[0].signal.aborted, false);
  web.resolve(found);
  await flush();
  assert.equal(calls.length, 1);
  assert.deepEqual(sent.map(s => s.quote), ["101"]);
  assert.match(sent[0].text, /晴天/);
});

test("reply obligations follow the selected source in a mixed batch, never the batch-wide @ flag", async t => {
  for (const selected of ["101", "102"]) {
    const { service, turn, control, web, sent, message } = setup(t, "at");
    message("101", "旁听资料", "33333");
    message("102", "引用追问", "44444");
    turn.taskSources!.push(
      { msgId: "101", senderId: "33333", direct: false, humanAt: false },
      { msgId: "102", senderId: "44444", direct: true, humanAt: false, replyToSelf: true },
    );
    control.response = "";
    await service.submit(turn, "search_web", { ...autonomous, source_msg_id: selected });
    assert.equal(sent.length, 0);
    const [task] = service.pool.list(turn.scopeKey);
    assert.equal(task.msgId, selected);
    assert.equal(task.senderId, selected === "101" ? "33333" : "44444");
    assert.equal(!!task.mustReply, selected === "102");
    web.resolve(found);
    await flush();
    assert.deepEqual(sent.map(s => [s.quote, s.sender]), selected === "102" ? [["102", "44444"]] : []);
  }
});

test("an addressed lookup can be canceled by its author without delivering a late result", async t => {
  const { service, turn, message, calls, web, sent } = setup(t, "at");
  await service.submit(turn, "search_web", autonomous);
  for (const [id, sender] of [["101", "33333"], ["102", "22222"]]) {
    message(id, "别查了", sender);
    await service.cancelOwn({ ...turn, turnId: "cancel-" + id, triggerMsgId: id, triggerSenderId: sender,
      taskSources: [{ msgId: id, senderId: sender, direct: true, humanAt: true }] }, { msg_id: "100" });
    assert.equal(calls[0].signal.aborted, sender === "22222");
  }
  web.resolve(found);
  await flush();
  assert.deepEqual(sent.map(s => s.quote), ["101", "102"]);
  assert.equal(service.pool.list(turn.scopeKey).length, 0);
});

for (const kind of ["search_web", "search_images"] as const) {
  test("an unknown " + kind + " receipt ends the lookup without a duplicate or fallback message", async t => {
    const { service, turn, control, db, web, sent } = setup(t, "quote");
    turn.trace = new TurnTrace(db, turn.scopeKey, turn.turnId);
    control.unknownDelivery = true;
    await service.submit(turn, kind, autonomous);
    web.resolve(found);
    await flush();
    assert.equal(control.attempts, 1);
    assert.equal(sent.length, 0);
    assert.equal(db.reviews.list({ turnId: turn.turnId }).items[0]?.status, "unknown");
    assert.equal(service.pool.list(turn.scopeKey).length, 0);
  });
}

for (const change of ["recall", "cancel", "mute", "block", "disable outbound", "disable search"] as const) {
  test("an addressed lookup rechecks " + change + " before even a fallback reply", async t => {
    const { service, turn, control, db, config, web, prompts, sent } = setup(t, "quote");
    const composed = Promise.withResolvers<string>();
    control.response = composed.promise;
    await service.submit(turn, "search_web", autonomous);
    web.resolve(found);
    await flush();
    assert.equal(prompts.length, 1);
    if (change === "recall") db.markMessageRecalled(turn.scopeKey, turn.triggerMsgId);
    if (change === "cancel") service.pool.cancel(turn.scopeKey, turn.triggerMsgId);
    if (change === "mute") config.gate.silent_groups.push("11111");
    if (change === "block") config.gate.blocked_groups.push("11111");
    if (change === "disable outbound") config.network.outbound_enabled = false;
    if (change === "disable search") config.limits.group_max_web_search_per_turn = 0;
    composed.resolve("");
    await flush();
    assert.equal(control.attempts, 0);
    assert.deepEqual(sent, []);
    assert.equal(service.context(turn.scopeKey), "");
  });
}

for (const change of ["recall", "mute", "disable outbound"] as const) {
  test("delivery rechecks permissions after composing a reply when state changes via " + change, async t => {
    const { service, turn, control, db, config, web, prompts, sent } = setup(t);
    const composed = Promise.withResolvers<string>();
    control.response = composed.promise;
    await service.submit(turn, "search_web", requested);
    web.resolve(found);
    await flush();
    assert.equal(prompts.length, 1);
    if (change === "recall") db.markMessageRecalled(turn.scopeKey, turn.triggerMsgId);
    if (change === "mute") config.gate.silent_groups.push("11111");
    if (change === "disable outbound") config.network.outbound_enabled = false;
    composed.resolve("不要发送");
    await flush();
    assert.equal(sent.length, 1);
    assert.equal(service.context(turn.scopeKey), "");
  });
}

for (const kind of ["search_images", "qq_draw_fallback", "qq_draw_local"] as const) {
  test(kind + " passes only trusted attachments to a separate result turn", async t => {
    const { service, turn, sent, drawings, pictures, calls, prompts, control } = setup(t);
    const photo = kind === "search_images";
    const edit = kind === "qq_draw_fallback";
    control.response = "图来啦 https://example.org/source";
    await service.submit(turn, kind, {
      intent: "requested", ...(photo ? { query: "snow peak" } : { prompt: "snow peak" }),
      ...(edit ? { reference_media_id: "img_1" } : {}),
    });
    await flush();
    assert.equal(calls.length, 0);
    assert.equal(sent.length, 2);
    assert.match(sent[0].text, photo ? /找图/ : edit ? /改图/ : /画图/);
    assert.equal(sent[0].files, undefined);
    assert.deepEqual(sent[1].files, [photo ? "internal-photo.png" : "internal-drawing.png"]);
    assert.equal(sent[1].quote, "100");
    assert.doesNotMatch(prompts[0], /internal-/);
    if (photo) {
      assert.deepEqual(pictures, [{ scope: turn.scopeKey, query: "snow peak" }]);
      assert.equal(drawings.length, 0);
    } else {
      assert.equal(pictures.length, 0);
      assert.equal(drawings.length, 1);
      assert.equal(drawings[0].reference, edit ? "img_1" : undefined);
      assert.ok(drawings[0].worker.background && drawings[0].worker.cancelled);
      assert.notEqual(drawings[0].worker.turnId, sent[1].id);
    }
  });
}

test("unsafe image queries, raw local references, disabled drawing and exhausted search budget never run", async t => {
  const { service, turn, config, drawings, pictures, control, sent } = setup(t, "ambient");
  await service.submit(turn, "search_images", { intent: "autonomous", query: "QQ 123456" });
  await service.submit(turn, "qq_draw_fallback", { intent: "autonomous", prompt: "snow", reference_image_path: "fake.png" });
  control.allowDraw = false;
  await service.submit(turn, "qq_draw_local", { intent: "autonomous", prompt: "snow" });
  assert.equal(turn.webSearchCount, 0);
  config.limits.group_max_web_search_per_turn = 0;
  await service.submit(turn, "search_images", { intent: "autonomous", query: "snow peak" });
  await flush();
  assert.equal(drawings.length + pictures.length + sent.length, 0);
});

for (const input of [requested, autonomous]) {
  test(input.intent + " lookup for an @ reports timeout once without a late result or internal details", async t => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
    const { service, turn, web, calls, prompts, sent } = setup(t, "at");
    await service.submit(turn, "search_web", input);
    const acknowledgements = input.intent === "requested" ? 1 : 0;
    assert.equal(sent.length, acknowledgements);
    t.mock.timers.tick(60_000);
    await flush();
    assert.ok(calls[0].signal.aborted);
    web.resolve("private late result");
    await flush();
    assert.equal(sent.length, acknowledgements + 1);
    const result = sent[acknowledgements];
    assert.match(result.text, /没能|超时/);
    assert.equal(result.quote, "100");
    assert.doesNotMatch(result.text, /private/);
    assert.equal(prompts.length, 0);
  });
}
