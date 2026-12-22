import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setImmediate as flush } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { TaskPool, type TaskOutput } from "../src/scheduler/task-pool.ts";

type Submission = Parameters<TaskPool["enqueue"]>[0];
function setup(t: TestContext, limits?: ConstructorParameters<typeof TaskPool>[1]) {
  const db = new DatabaseSync(":memory:");
  const pool = new TaskPool(db, limits);
  t.after(() => { pool.shutdown(); db.close(); });
  return { db, pool };
}
function task(msgId: string, extra: Partial<Submission> = {}): Submission {
  return {
    scopeKey: "group:example", senderId: "sender", msgId, kind: "search_web", requested: true,
    fingerprint: "query-" + msgId, work: async () => ({ text: "ok" }), deliver: async () => {}, ...extra,
  };
}

test("workers are deferred and respect global, scope and user limits without blocking unrelated groups", async t => {
  const { pool } = setup(t, { global: 2, perScope: 1, perUser: 1 });
  const started: string[] = [];
  const ready = new Map<string, () => void>();
  function submit(id: string, scopeKey: string, senderId: string) {
    const gate = Promise.withResolvers<TaskOutput>();
    ready.set(id, () => gate.resolve({ text: id }));
    assert.equal(pool.enqueue(task(id, {
      scopeKey, senderId, work: async () => { started.push(id); return gate.promise; },
    })), "accepted");
  }
  submit("1", "A", "alice");
  submit("2", "A", "bob");
  submit("3", "B", "alice");
  submit("4", "B", "carol");
  submit("5", "C", "dave");
  assert.deepEqual(started, []);
  await flush();
  assert.deepEqual(started, ["1", "4"]);
  assert.deepEqual(pool.stats(), { pending: 3, running: 2, delivering: 0 });
  const info = pool.list("A");
  assert.deepEqual(info.map(i => i.msgId), ["1", "2"]);
  assert.ok(!("fingerprint" in info[0]) && !("work" in info[0]));
  info[0].scopeKey = "C";
  assert.equal(pool.list("A").length, 2);
  ready.get("4")!();
  await flush();
  assert.deepEqual(started, ["1", "4", "5"]);
  ready.get("1")!();
  ready.get("5")!();
  await flush();
  assert.deepEqual(started, ["1", "4", "5", "2", "3"]);
  ready.get("2")!();
  ready.get("3")!();
  await flush();
  assert.deepEqual(pool.stats(), { pending: 0, running: 0, delivering: 0 });
});

test("pending delivery releases worker capacity but counts against the backlog", async t => {
  const { pool } = setup(t, { global: 1, maxPending: 2 });
  const release = Promise.withResolvers<void>();
  const delivered: string[] = [];
  const deliver: Submission["deliver"] = async info => {
    delivered.push(info.msgId);
    await release.promise;
  };
  pool.enqueue(task("1", { deliver }));
  pool.enqueue(task("2", { deliver }));
  await flush();
  assert.deepEqual(delivered, ["1", "2"]);
  assert.deepEqual(pool.stats(), { pending: 0, running: 0, delivering: 2 });
  assert.equal(pool.enqueue(task("3")), "full");
  release.resolve();
  await flush();
  assert.equal(pool.enqueue(task("3")), "accepted");
});

test("recall cancels queued, running and delivering work only for the original scope and message", async t => {
  const { pool } = setup(t, { global: 1 });
  const signals: AbortSignal[] = [];
  const touched: string[] = [];
  const late = Promise.withResolvers<TaskOutput>();
  const release = Promise.withResolvers<void>();
  const deliver: Submission["deliver"] = async (info, _result, signal) => {
    signals.push(signal);
    await release.promise;
    if (!signal.aborted) touched.push(info.scopeKey);
  };
  pool.enqueue(task("1", { work: async signal => { signals.push(signal); return late.promise; }, deliver }));
  pool.enqueue(task("2", { work: async () => { touched.push("queued"); return { text: "" }; } }));
  pool.enqueue(task("1", { scopeKey: "other", deliver }));
  pool.enqueue(task("3", { work: async signal => { signals.push(signal); return { text: "" }; }, deliver }));
  await flush();
  pool.cancel("group:example", "2");
  pool.cancel("group:example", "1");
  await flush();
  assert.deepEqual(signals.map(s => s.aborted), [true, false, false, false]);
  pool.cancel("group:example");
  assert.deepEqual(signals.map(s => s.aborted), [true, false, true, true]);
  release.resolve();
  late.resolve({ text: "late" });
  await flush();
  assert.deepEqual(touched, ["other"]);
  assert.deepEqual(pool.stats(), { pending: 0, running: 0, delivering: 0 });
});

test("timeouts abort work, deliver one safe failure and ignore late results", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const { pool } = setup(t);
  const late = Promise.withResolvers<TaskOutput>();
  const workers: AbortSignal[] = [];
  const failures: TaskOutput[] = [];
  for (const [i, kind] of (["search_web", "search_images", "qq_draw_fallback", "qq_draw_local"] as const).entries()) {
    pool.enqueue(task(String(i), {
      kind, scopeKey: "group:" + i, senderId: "u" + i,
      work: async signal => { workers.push(signal); return late.promise; },
      deliver: async (_task, result, signal) => { if (!signal.aborted) failures.push(result); },
    }));
  }
  await flush();
  for (const [advance, count] of [[59_999, 0], [1, 1], [30_000, 2], [90_000, 4]]) {
    t.mock.timers.tick(advance);
    await flush();
    assert.equal(workers.filter(s => s.aborted).length, count);
    assert.equal(failures.length, count);
  }
  late.resolve({ text: "late" });
  await flush();
  assert.equal(failures.length, 4);
  assert.ok(failures.every(r => r.isError && /超时/.test(r.text)));
});

test("deduplication is scoped by sender, group and kind, with only a hash and expiry persisted", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: 123_456 });
  const { db, pool } = setup(t);
  const original = task("secret-message", { fingerprint: "secret prompt" });
  assert.equal(pool.enqueue(original), "accepted");
  assert.equal(pool.enqueue({ ...original, msgId: "repeat" }), "duplicate");
  assert.equal(pool.enqueue({ ...original, senderId: "other" }), "accepted");
  assert.equal(pool.enqueue({ ...original, scopeKey: "other" }), "accepted");
  assert.equal(pool.enqueue({ ...original, kind: "search_images" }), "accepted");
  await flush();
  const records = db.prepare("SELECT * FROM codex_task_dedup").all();
  assert.equal(records.length, 4);
  for (const record of records) {
    assert.deepEqual(Object.keys(record), ["digest", "expires_ms"]);
    assert.match(String(record.digest), /^[a-f0-9]{64}$/);
    assert.equal(record.expires_ms, Date.now() + 60_000);
  }
  pool.shutdown();
  assert.equal(pool.enqueue(task("new")), "full");
  const restarted = new TaskPool(db);
  t.mock.timers.tick(59_999);
  assert.equal(restarted.enqueue(original), "duplicate");
  t.mock.timers.tick(1);
  assert.equal(restarted.enqueue(original), "accepted");
  assert.equal(db.prepare("SELECT * FROM codex_task_dedup").all().length, 1);
  restarted.shutdown();
});

test("crash recovery holds open reservations without replaying work", async t => {
  const { db, pool } = setup(t);
  db.prepare("INSERT INTO codex_task_dedup(digest) VALUES(?)").run("open");
  pool.shutdown();
  const restarted = new TaskPool(db);
  assert.equal(Number(db.prepare("SELECT expires_ms FROM codex_task_dedup WHERE digest='open'").get()?.expires_ms) > Date.now(), true);
  assert.deepEqual(restarted.stats(), { pending: 0, running: 0, delivering: 0 });
  restarted.shutdown();
});

test("worker and delivery exceptions cannot leak provider details or trigger retries", async t => {
  const { pool } = setup(t);
  const seen: TaskOutput[] = [];
  const payload = task("failed", {
    work: async () => { throw new Error("sensitive"); },
    deliver: async (_info, result) => { seen.push(result); throw new Error("uncertain send"); },
  });
  pool.enqueue(payload);
  await flush();
  assert.deepEqual(pool.list("group:example"), []);
  assert.equal(pool.enqueue(payload), "duplicate");
  assert.equal(seen.length, 1);
  assert.ok(seen[0].isError);
  assert.doesNotMatch(seen[0].text, /sensitive/);
});
