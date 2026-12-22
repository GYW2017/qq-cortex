import assert from "node:assert/strict";
import fs from "node:fs";
import type http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test, { type TestContext } from "node:test";
import { RuntimeDB } from "../src/db.ts";
import { ActivityBus } from "../src/webui/activity-bus.ts";
import { WebUiController } from "../src/webui/webui-server.ts";

const scopeKey = "group:12345";
const base = { scopeKey, turnId: "a", stage: "接收", note: "直接唤醒" };

function setup(t: TestContext) {
  const db = new RuntimeDB(":memory:");
  t.after(() => db.close());
  for (const scope of [scopeKey, "private:12345"]) {
    db.insertMessage({
      scope_key: scope, platform_msg_id: "100", sender_id: "12345", sender_name: "用户",
      raw_text: "原始消息", rendered_text: scope === scopeKey ? "群聊问题" : "私人问题",
      is_bot: 0, is_self: 0, media_json: "[]", ts_ms: Date.now(),
    });
  }
  return db;
}

test("turn reviews correlate multiple events, aggregate confirmations and read scoped previews only on demand", t => {
  const db = setup(t);
  const store = db.reviews;
  store.record({ ...base, messageIds: ["100"], tier: 1 });
  store.record({ ...base, status: "timeout", messageIds: ["100"], note: "首轮超时" });
  store.record({ ...base, status: "pending", sent: 1, backend: "codex", model: "test", durationMs: 4500 });
  store.record({ ...base, status: "sent", sent: 1, note: "分身已回复", taskId: "background" });
  store.record({ ...base, scopeKey: "private:12345", note: "不应覆盖同名轮次", status: "silent" });
  store.record({ ...base, turnId: "b", scopeKey: "private:12345", messageIds: ["100"], status: "silent" });
  const result = store.list({ scope: scopeKey, q: "100", tier: 1 });
  assert.equal(result.total, 1);
  const item = result.items[0];
  assert.deepEqual(item.messages, [{ msgId: "100", senderName: "用户", preview: "群聊问题", recalled: false, direct: true }]);
  assert.deepEqual(item.events.map(e => e.status), ["", "timeout", "pending", "sent"]);
  assert.equal(item.events.at(-1)?.taskId, "background");
  assert.equal(item.sent, 2);
  assert.equal(store.list({ q: "a" }).total, 1);
  assert.equal(store.list({ msgId: "100" }).total, 2);
  assert.equal(store.list({ status: "timeout" }).items[0].status, "sent");
  assert.equal(store.list({ status: "pending" }).total, 0);
  assert.equal(store.list({ status: "unanswered" }).total, 0);
  db.markMessageRecalled(scopeKey, "100");
  const after = store.list({ turnId: "a" }).items[0];
  assert.deepEqual(after.messages, [{ msgId: "100", senderName: "", preview: "", recalled: true, direct: true }]);
  assert.equal(store.list({ turnId: "b" }).items[0].messages[0].preview, "私人问题");
  for (const table of ["turn_reviews", "turn_review_events", "turn_review_sources"]) {
    assert.doesNotMatch(JSON.stringify(db.db.prepare(`SELECT * FROM ${table}`).all()), /群聊问题|私人问题|原始消息|用户/);
  }
});

test("review filters distinguish silence, stale results and composition failures even after a delivery", t => {
  const store = setup(t).reviews;
  const source = { ...base, tier: 1, messageIds: ["100"], taskId: "task-1" };
  for (const status of ["silent", "stale", "task_failed", "compose_failed"] as const) {
    store.record({ ...source, turnId: status, status });
  }
  store.record({ ...source, turnId: "fallback", status: "pending" });
  store.record({ ...source, turnId: "fallback", status: "compose_failed", note: "改用简短提示" });
  store.record({ ...source, turnId: "fallback", status: "sent", sent: 1 });
  store.record({ ...source, turnId: "fallback-in-status", status: "compose_failed", sent: 1 });
  store.record({ ...source, turnId: "mixed", status: "stale" });
  store.record({ ...source, turnId: "mixed", taskId: "task-2", status: "sent", sent: 1 });

  const ids = (status: string) => store.list({ status, q: "100" }).items.map(item => item.turnId).sort();
  assert.deepEqual(ids("silent"), ["silent"]);
  assert.deepEqual(ids("stale"), ["mixed", "stale"]);
  assert.deepEqual(ids("task_failed"), ["task_failed"]);
  assert.deepEqual(ids("compose_failed"), ["compose_failed", "fallback", "fallback-in-status"]);
  assert.deepEqual(ids("sent"), ["fallback", "mixed"]);
  assert.deepEqual(ids("send_failed"), []);
  const fallback = store.list({ status: "compose_failed", turnId: "fallback" }).items[0];
  assert.equal(fallback.sent, 1);
  assert.equal(fallback.status, "sent");
  assert.deepEqual(fallback.events.map(e => e.status), ["pending", "compose_failed", "sent"]);
  assert.equal(fallback.events[1].taskId, "task-1");
  assert.equal(store.list({ status: "unanswered", turnId: "fallback-in-status" }).total, 0);
});

test("unanswered filter excludes unfinished, canceled, non-P1, delivered and recalled turns", t => {
  const db = setup(t);
  const review = db.reviews;
  const statuses = ["pending", "running", "silent", "canceled", "send_failed", "task_failed", "blocked"] as const;
  for (const [i, status] of statuses.entries()) {
    review.record({
      ...base, turnId: status, status, messageIds: ["100"], tier: status === "silent" ? 2 : 1,
      sent: status === "task_failed" ? 1 : 0, backend: "codex", model: "test", durationMs: (i + 1) * 100,
    });
  }
  const page = review.list({ status: "unanswered", limit: 1, offset: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].status, "send_failed");
  assert.equal(page.models[0].count, 2);
  assert.equal(page.models[0].avgDurationMs, 600);
  db.insertMessage({
    scope_key: scopeKey, platform_msg_id: "101", sender_id: "22222", sender_name: "其他人",
    raw_text: "另外的话题", rendered_text: "另外的话题",
    is_bot: 0, is_self: 0, media_json: "[]", ts_ms: Date.now(),
  });
  review.record({ ...base, status: "skipped", tier: 1, messageIds: ["100"] });
  review.record({ ...base, tier: 1, direct: false, messageIds: ["101"] });
  assert.equal(review.list({ status: "unanswered" }).total, 3);
  db.markMessageRecalled(scopeKey, "100");
  assert.equal(review.list({ status: "unanswered" }).total, 0);
});

test("review data survives restart, marks interrupted work once and prunes events with their turns", () => {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "bot-review-"));
  const file = path.join(tmp.path, "runtime.sqlite");
  let db = new RuntimeDB(file);
  try {
    db.reviews.record({ ...base, status: "pending" });
    db.reviews.record({ ...base, turnId: "b", status: "sent", sent: 1 });
    db.reviews.record({ ...base, turnId: "old", messageIds: ["100"] });
    db.db.exec("UPDATE turn_reviews SET updated_ms=0 WHERE turn_id='old'");
    db.close();
    db = new RuntimeDB(file);
    db.reviews.markInterrupted();
    db.reviews.markInterrupted();
    const result = db.reviews.list();
    assert.equal(result.total, 2);
    assert.equal(db.reviews.list({ status: "unknown" }).items[0].events.length, 2);
    assert.equal(db.reviews.list({ status: "sent" }).items[0].sent, 1);
    assert.equal(db.db.prepare("SELECT 1 FROM turn_review_events WHERE turn_id='old'").get(), undefined);
    assert.equal(db.db.prepare("SELECT 1 FROM turn_review_sources WHERE turn_id='old'").get(), undefined);
  } finally {
    db.close();
    tmp.remove();
  }
});

test("delivery counts use the real outbound log and a failed review write cannot change them", t => {
  const db = setup(t);
  for (let i = 0; i < 4; i++) db.registerOutboundAttempt("a", i, scopeKey, "test");
  db.finalizeOutboundAttempt("a", 0, "confirmed");
  db.finalizeOutboundAttempt("a", 1, "unknown");
  db.finalizeOutboundAttempt("a", 2, "failed");
  db.db.exec("DROP TABLE turn_review_events");
  t.mock.method(console, "warn", () => {});
  assert.doesNotThrow(() => db.reviews.record(base));
  assert.equal(db.db.prepare("SELECT 1 FROM turn_reviews").get(), undefined);
  assert.deepEqual(db.getOutboundCounts("a"), { confirmed: 1, unknown: 1, failed: 1, inFlight: 1 });
  assert.deepEqual(db.getOutboundCounts("other"), { confirmed: 0, unknown: 0, failed: 0, inFlight: 0 });
});

test("review WebUI requires local CSRF, validates filters and clears group topics on session reset", async t => {
  const db = setup(t);
  db.reviews.record({ ...base, messageIds: ["100"], tier: 1, status: "blocked" });
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "bot-review-ui-"));
  t.after(() => tmp.remove());
  const cleared: string[] = [];
  const ui = new WebUiController({
    rootDir: tmp.path, memoryRoot: tmp.path, stickersDir: tmp.path, startedAtMs: Date.now(),
    configMgr: { snapshot: { config: { network: { daemon_ipc_port: 19000 } } } } as never,
    db, activityBus: new ActivityBus(), gate4b: { clearGroupTopic: (id: string) => cleared.push(id) } as never,
    driver: { invalidateScopeConversation: async () => {} } as never,
    onebot: {} as never, turnQueue: {} as never, grokSync: {} as never, sleepRunner: {} as never,
  });
  async function request(url: string, csrf = ui.csrfToken, body?: object) {
    const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
      method: body ? "POST" : "GET", url: "/api/webui/" + url,
      headers: { host: "localhost:19000", "x-botagy-token": csrf },
    }) as unknown as http.IncomingMessage;
    let code = 0;
    let data = "";
    const res = {
      writeHead: (status: number) => { code = status; },
      end: (text: string) => { data = text; },
    } as unknown as http.ServerResponse;
    await ui.handleRequest(req, res);
    return { code, data: JSON.parse(data) };
  }
  assert.equal((await request("reviews", "")).code, 403);
  assert.equal((await request("reviews?tier=0.5")).code, 400);
  assert.equal((await request("reviews?status=invalid")).code, 400);
  assert.equal((await request("reviews?limit=bad")).code, 400);
  assert.equal((await request("reviews?q='OR%201=1")).data.total, 0);
  const result = await request("reviews?tier=1&scope=group%3A12345&q=100&status=unanswered");
  assert.equal(result.code, 200);
  assert.equal(result.data.items[0].messages[0].preview, "群聊问题");
  for (const status of ["compose_failed", "stale"] as const) {
    db.reviews.record({ ...base, turnId: status, status });
    const reply = await request("reviews?status=" + status);
    assert.equal(reply.code, 200);
    assert.equal(reply.data.total, 1);
    assert.equal(reply.data.items[0].status, status);
  }
  await request("chats/reset-session", ui.csrfToken, { scopeKey });
  await request("chats/reset-session", ui.csrfToken, { scopeKey: "private:12345" });
  assert.deepEqual(cleared, ["12345"]);
});
