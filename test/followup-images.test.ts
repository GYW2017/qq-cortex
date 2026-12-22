import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { scopeToSafeDir } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  bindFollowupImages, followupImageSources, followupImagesValid, followupInput, rememberViewedImage,
} from "../src/drivers/followup-images.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { TurnTrace } from "../src/scheduler/turn-trace.ts";

const group = "group:12345";
const sender = "54321";
const other = "99999";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

function setup(t: TestContext) {
  // Scope checks use realpath; Windows can deny traversal of the user profile in offline tests.
  const tmp = fs.mkdtempDisposableSync(path.join(import.meta.dirname, ".followup-images-"));
  const home = tmp.path;
  const db = new RuntimeDB(":memory:", "codex");
  t.after(() => { db.close(); tmp.remove(); });
  const turn: ActiveTurnAuth = {
    backend: "codex", scopeKey: group, isGroup: true, triggerMsgId: "ask", triggerSenderId: sender,
    taskSources: [], triggeredByHumanAt: true, targetIsPeerBot: false, turnId: "test",
    trace: new TurnTrace(db, group, "test"), conversationId: "", procGen: "", webSearchCount: 0,
    usedBrowserSubagent: false, outboundChars: 0, outboundBubbles: 0, configVersion: 1, cancelled: false,
  };
  function image(id: string, scope = group, bytes = png) {
    const dir = path.join(home, "media_cache", scopeToSafeDir(scope));
    fs.mkdirSync(dir, {recursive: true});
    const file = path.join(dir, id + ".png");
    fs.writeFileSync(file, bytes);
    db.upsertMediaItem({
      media_id: id, scope_key: scope, kind: "image", local_path: file, size_bytes: bytes.length,
      md5: "", file_ref: "", url: "", package_id: "", emoji_id: "", sub_type: 0, duration_sec: 0, created_ms: Date.now(),
    });
    return {file, url: "data:image/png;base64," + bytes.toString("base64")};
  }
  function message(id: string, media: string[], who = sender, replyToMsgId = "", raw = "") {
    db.insertMessage({
      scope_key: group, platform_msg_id: id, sender_id: who, sender_name: "fixture", is_bot: 0, is_self: 0,
      media_json: JSON.stringify(media), raw_text: raw, rendered_text: raw || "图片", ts_ms: Date.now(),
    });
    turn.taskSources!.push({msgId: id, senderId: who, direct: id === "ask", humanAt: id === "ask", replyToMsgId});
  }
  function bind() {
    return {...turn, ...bindFollowupImages(db, turn, "ask"), taskSources: undefined};
  }
  const attach = (origin: ActiveTurnAuth) => followupInput(db, home, origin, "fixture").slice(1);
  return {home, db, turn, image, message, bind, attach};
}

test("only previously viewed media owned by the selected question can reach a follow-up", t => {
  const { db, turn, message, image, bind, attach } = setup(t);
  const a = image("a");
  const b = image("b", group, Buffer.concat([png, Buffer.from("other")]));
  const foreign = image("x", "group:22222");
  message("other", ["b"], other);
  message("ask", ["a", "x", "unseen"], sender, "", "引用 other (msg_id=other) img_b");
  image("unseen");
  rememberViewedImage(turn, "b", b.url);
  rememberViewedImage(turn, "x", foreign.url);
  rememberViewedImage(turn, "a", a.url);
  rememberViewedImage(turn, "a", a.url);
  const origin = bind();
  assert.equal(origin.viewedImages, undefined);
  assert.doesNotMatch(JSON.stringify(origin.followupImages), /base64|media_cache|other|unseen/);
  assert.deepEqual(attach(origin), [{type: "image", url: a.url}]);
  for (const change of [{scopeKey:"group:22222"}, {triggerSenderId:other}, {triggerMsgId:"other"}]) {
    assert.equal(followupImagesValid(db, {...origin, ...change}), false);
    assert.throws(() => attach({...origin, ...change}), /失效/);
  }
  db.markMessageRecalled(group, "ask");
  assert.equal(followupImagesValid(db, origin), false);
  assert.doesNotMatch(JSON.stringify(db.reviews.list()), /base64|media_cache|img_b|other/);
});

test("structured replies can point to another sender's image, and recalling it invalidates the follow-up", t => {
  const { db, turn, message, image, bind, attach } = setup(t);
  const a = image("quoted");
  message("post", ["quoted"], other);
  turn.taskSources = [];
  message("ask", [], sender, "post", "这张图是什么");
  rememberViewedImage(turn, "quoted", a.url);
  const origin = bind();
  assert.deepEqual(followupImageSources(origin), ["post"]);
  assert.deepEqual(attach(origin), [{type:"image", url:a.url}]);
  db.markMessageRecalled(group, "post");
  assert.equal(followupImagesValid(db, origin), false);
  assert.throws(() => attach(origin), /失效/);
});

test("an adjacent standalone photo only belongs to the same sender and batch", t => {
  const { turn, message, image, bind, attach } = setup(t);
  const a = image("photo");
  message("earlier", ["photo"]);
  message("ask", [], sender, "", "帮忙看看");
  rememberViewedImage(turn, "photo", a.url);
  assert.deepEqual(attach(bind()), [{type: "image", url:a.url}]);
  turn.taskSources![0].senderId = other;
  assert.deepEqual(attach(bind()), []);
  turn.taskSources!.shift();
  assert.deepEqual(attach(bind()), []);
});

test("a cache replacement, deletion or redirect to a different scope cannot substitute an image", t => {
  const { turn, db, message, image, bind, attach } = setup(t);
  const a = image("photo");
  message("ask", ["photo"]);
  rememberViewedImage(turn, "photo", a.url);
  const origin = bind();
  fs.writeFileSync(a.file, Buffer.concat([png, Buffer.from("changed")]));
  assert.deepEqual(attach(origin), []);
  db.updateMediaLocalPath("photo", group, image("another", "group:98765").file);
  assert.deepEqual(attach(origin), []);
  db.updateMediaLocalPath("photo", group, "");
  assert.deepEqual(attach(origin), []);
  assert.ok(db.reviews.list().items[0].events.every(e => e.stage === "看图信息" && e.note.includes("0 张")));
});

test("follow-up image count and cumulative bytes are bounded without retaining image data in a task", t => {
  const { turn, message, image, bind, attach } = setup(t);
  const big = image("big", group, Buffer.concat([png, Buffer.alloc(6 * 1024 * 1024)]));
  const small = image("small");
  message("ask", ["big", "again", "small", "third"]);
  rememberViewedImage(turn, "big", big.url);
  rememberViewedImage(turn, "again", image("again", group, Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024)])).url);
  rememberViewedImage(turn, "small", small.url);
  rememberViewedImage(turn, "third", image("third").url);
  const origin = bind();
  assert.ok(JSON.stringify(origin).length < 2048);
  const pictures = attach(origin);
  assert.equal(pictures.length, 2);
  assert.deepEqual(pictures[1], {type:"image", url:small.url});
});
