import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { scopeToSafeDir, type ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager, type GrokCliDrawRunnerInput } from "../src/drawing/image-provider.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { callCodexTool } from "../src/mcp/codex-tools.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import type { MediaResolver } from "../src/qq/media-resolver.ts";
import type { OneBotClient, OneBotSegment } from "../src/qq/onebot-client.ts";
import { AssistantTasks } from "../src/scheduler/assistant-tasks.ts";

const black = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64");
const white = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC", "base64");

function setup(t: TestContext) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "bot-media-worker-"));
  const rootDir = tmp.path;
  const db = new RuntimeDB(path.join(rootDir, "test.sqlite"), "codex");
  const stop = new AbortController();
  t.after(() => { stop.abort(); db.close(); tmp.remove(); });
  const files: string[] = [];
  const main: ActiveTurnAuth = {
    backend: "codex", scopeKey: "group:10001", turnId: "completion", procGen: "p", conversationId: "c",
    triggerSenderId: "11111", triggerMsgId: "12", isGroup: true, triggeredByHumanAt: false,
    targetIsPeerBot: false, webSearchCount: 0, usedBrowserSubagent: false,
    outboundChars: 0, outboundBubbles: 0, configVersion: 1, cancelled: false,
  };
  const worker: ActiveTurnAuth = {
    ...main, turnId: "worker", background: { signal: stop.signal, captureImage: file => files.push(file) },
  };
  const configMgr = { rootDir, snapshot: { version: 1, config: {
    bot: { self_qq: "22222", owner_qq: "33333", primary_name: "test" },
    gate: { nsfw_sticker_blocked_groups: [], blocked_groups: [], silent_groups: [] },
    network: { outbound_enabled: true },
    limits: { max_media_bytes: 1024, group_max_chars: 80, group_max_bubbles: 1 },
    drawing: { enabled: true, provider: "grok_first", group_cooldown_sec: 60, disabled_groups: [],
      local_api_url: "http://127.0.0.1:7860", local_model_name: "", strict_sfw_groups: [] },
  } } } as unknown as ConfigManager;
  const home = path.join(rootDir, "agent-home");
  const cache = path.join(home, "media_cache", scopeToSafeDir(main.scopeKey));
  fs.mkdirSync(cache, { recursive: true });
  const localPath = path.join(cache, "ref.png");
  fs.writeFileSync(localPath, black);
  const mediaResolver = {
    materializeMedia: async (id: string, scope: string) =>
      id === "img_ref" && scope === main.scopeKey ? { ok: true, localPath } : { ok: false },
  } as MediaResolver;
  const sent: OneBotSegment[][] = [];
  const onebot = {
    sendGroupSegments: async (gid: string, segments: OneBotSegment[]) => {
      assert.equal(gid, "10001");
      sent.push(segments);
      return { ok: true, messageId: String(20 + sent.length) };
    },
  } as OneBotClient;
  const runs: GrokCliDrawRunnerInput[] = [];
  const stub = { run: async (_input: GrokCliDrawRunnerInput) => white };
  const drawingMgr = new DrawingManager(rootDir, {
    allowLegacySeed: false, grokCliRunner: input => { runs.push(input); return stub.run(input); },
  });
  drawingMgr.saveFallbacksFromWebUi([{ protocol: "grok_cli" }]);
  const qq = new QqMcpService({
    configMgr, db, mediaResolver, drawingMgr, onebot, stickersDir: path.join(rootDir, "stickers"),
  });
  const router = new DaemonMcpRouter({ qqMcp: qq, memoryMcp: {} as never, lifeMcp: {} as never });
  const draw = (args = {}, name = "qq_draw_fallback") =>
    callCodexTool(router, worker, name, { prompt: "cloud", ...args }, home);
  return { main, worker, files, db, stop, cache, localPath, sent, stub, runs, onebot,
    cfg: configMgr.snapshot.config, qq, drawingMgr, draw, configMgr, router, home };
}

test("a pending edit does not lock chat, then returns in a new quoted bubble", { timeout: 10_000 }, async t => {
  const { main, db, stub, sent, qq, router, configMgr, home } = setup(t);
  db.insertMessage({
    scope_key: main.scopeKey, platform_msg_id: main.triggerMsgId, sender_id: main.triggerSenderId!,
    sender_name: "test", is_bot: 0, is_self: 0, raw_text: "帮我改图", rendered_text: "帮我改图",
    media_json: '["img_ref"]', ts_ms: Date.now(),
  });
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<typeof white>();
  const delivered = Promise.withResolvers<boolean>();
  stub.run = async () => { started.resolve(); return delayed.promise; };
  const tasks = new AssistantTasks({
    db, configMgr, router, agentHomeDir: home,
    sendImages: async (...args) => {
      const result = await qq.deliverTaskImages(...args);
      delivered.resolve(!result.isError);
      return result;
    },
  }, async () => "改好啦");
  try {
    await tasks.submit(main, "qq_draw_fallback", { intent: "requested", prompt: "cloud", reference_media_id: "img_ref" });
    await started.promise;
    assert.match(JSON.stringify(sent[0]), /分身.*改图/);
    main.cancelled = true;
    const followup = { ...main, turnId: "next", outboundBubbles: 0, outboundChars: 0, cancelled: false };
    assert.ok((await qq.sendMessage(followup, { text: "继续聊" })).ok);
    assert.equal(sent.length, 2);
    delayed.resolve(white);
    assert.equal(await delivered.promise, true);
    assert.equal(sent.length, 3);
    assert.deepEqual(sent[2]!.map(s => s.type), ["reply", "text", "image"]);
    assert.deepEqual(sent[2]![0]!.data, { id: main.triggerMsgId });
    assert.deepEqual(sent[2]![1]!.data, { text: "改好啦\n" });
    assert.equal(db.listGeneratedImages().length, 1);
  } finally {
    tasks.pool.shutdown();
  }
});

test("a background draw can only be sent once by the originating conversation and sender", async t => {
  const { draw, main, worker, qq, files, cfg, db, sent, drawingMgr } = setup(t);
  worker.outboundBubbles = 1; // The dispatch acknowledgement may already have used the last chat bubble.
  const result = await draw({ caption: "old caption" });
  assert.equal(result.isError, false, result.text);
  assert.equal(files.length, 1);
  assert.doesNotMatch(result.text, /generated|\.png/);
  assert.equal(db.listGeneratedImages().length, 0);
  assert.ok(drawingMgr.checkQuota(main, cfg).allowed);
  for (const wrong of [worker, { ...main, scopeKey: "group:99999" }, { ...main, triggerSenderId: "99999" },
    { ...main, cancelled: true }, { ...main, backend: "agy" as const }]) {
    assert.equal((await qq.deliverTaskImages(wrong, files, "blocked")).isError, true);
  }
  assert.equal(sent.length, 0);
  const delivered = await qq.deliverTaskImages(main, files, "云。", "12");
  assert.equal(delivered.isError, false, delivered.text);
  assert.deepEqual(sent[0], [
    { type: "reply", data: { id: "12" } },
    { type: "text", data: { text: "云\n" } },
    { type: "image", data: { file: "base64://" + white.toString("base64"), subType: 0 } },
  ]);
  assert.equal(main.outboundBubbles, 1);
  assert.equal(main.outboundChars, 1);
  assert.equal(db.listGeneratedImages()[0]?.prompt, "cloud");
  assert.equal(drawingMgr.checkQuota(main, cfg).allowed, false);
  assert.ok((await qq.deliverTaskImages({ ...main, turnId: "new", outboundBubbles: 0 }, files, "again")).isError);
  assert.equal(sent.length, 1);
});

test("edit validates reference scope and checks returned originals off the chat thread", async t => {
  const { draw, stub, worker, runs, files, localPath, stop, sent } = setup(t);
  assert.ok((await draw({ reference_media_id: "foreign" })).isError);
  assert.equal(runs.length, 0);
  stub.run = async () => black;
  assert.ok((await draw({ reference_media_id: "img_ref" })).isError);
  assert.deepEqual(runs[0]!.refPaths, [localPath]);
  assert.equal(runs[0]!.signal, stop.signal);
  assert.equal(files.length, 0);
  worker.failedFallbackIds = [];
  stub.run = async () => white;
  const edited = await draw({ reference_media_ids: ["img_ref", "img_ref"] });
  assert.equal(edited.isError, false, edited.text);
  assert.equal(files.length, 1);
  assert.equal(sent.length, 0);
  stop.abort();
  assert.equal(fs.existsSync(files[0]!), false);
});

test("cancellation interrupts the active provider, suppressing capture and delivery", async t => {
  const { stub, draw, stop, runs, files, sent } = setup(t);
  const began = Promise.withResolvers<void>();
  stub.run = ({ signal }) => new Promise((_resolve, reject) => {
    signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
    began.resolve();
  });
  const pending = draw();
  await began.promise;
  stop.abort();
  assert.ok((await pending).isError);
  assert.ok((await draw()).isError);
  assert.equal(runs.length, 1);
  assert.equal(files.length + sent.length, 0);
});

test("drawing delivery rechecks current group rules and rejects changed files", async t => {
  const { draw, cfg, files, qq, main, sent, db } = setup(t);
  assert.equal((await draw()).isError, false);
  cfg.drawing.disabled_groups = ["10001"];
  assert.equal((await qq.deliverTaskImages(main, files, "blocked")).notSent, true);
  assert.equal(fs.existsSync(files[0]!), false);
  cfg.drawing.disabled_groups = [];
  assert.equal((await draw()).isError, false);
  fs.writeFileSync(files[1]!, black);
  assert.equal((await qq.deliverTaskImages(main, [files[1]!], "tampered")).notSent, true);
  assert.equal(sent.length + db.listGeneratedImages().length, 0);
});

test("only preflight failures allow a follow-up, never ambiguous sends or replayed attempts", async t => {
  const { cache, onebot, main, qq } = setup(t);
  const file = path.join(cache, "search_valid.png");
  fs.writeFileSync(file, white);
  assert.equal((await qq.deliverTaskImages(main, [file], "media_cache")).notSent, true);
  let calls = 0;
  onebot.sendGroupSegments = async () => {
    calls++;
    return { ok: false, messageId: "", error: "timeout" };
  };
  for (let i = 0; i < 2; i++) {
    const result = await qq.deliverTaskImages(main, [file], "图");
    assert.ok(result.isError && !result.notSent);
  }
  assert.equal(calls, 1);
});

test("web images share one guarded bubble without affecting the gallery or drawing cooldown", async t => {
  const { cache, localPath, cfg, main, qq, sent, db, drawingMgr } = setup(t);
  const files = ["search_a.png", "search_b.png"].map(name => path.join(cache, name));
  for (const file of files) fs.writeFileSync(file, white);
  const wrong = path.join(cache, "..", "group_99999", "search_a.png");
  fs.mkdirSync(path.dirname(wrong));
  fs.writeFileSync(wrong, white);
  for (const list of [[], [localPath], [files[0]!, wrong], [...files, files[0]!]]) {
    assert.ok((await qq.deliverTaskImages(main, list, "")).isError);
  }
  assert.ok((await qq.deliverTaskImages(main, files, "media_cache")).isError);
  assert.ok((await qq.deliverTaskImages(main, files, "X".repeat(81))).isError);
  cfg.limits.max_media_bytes = 100;
  assert.ok((await qq.deliverTaskImages(main, files, "")).isError);
  cfg.limits.max_media_bytes = 1024;
  main.targetIsPeerBot = true;
  assert.equal((await qq.deliverTaskImages(main, files, "@peer 图", "12")).isError, false);
  assert.deepEqual(sent[0]!.map(s => s.type), ["text", "image", "image"]);
  assert.deepEqual(sent[0]![0]!.data, { text: "图\n" });
  assert.ok((await qq.deliverTaskImages(main, files, "again")).isError);
  assert.equal(sent.length, 1);
  assert.ok(drawingMgr.checkQuota(main, cfg).allowed);
  assert.equal(db.listGeneratedImages().length, 0);
  assert.match(db.getRecentMessages(main.scopeKey)[0]!.rendered_text, /网络图片 2 张/);
});

test("local image workers honour cancellation and do not silently drop edit references", async t => {
  const { cfg, draw, files, stop, sent } = setup(t);
  const began = Promise.withResolvers<void>();
  t.mock.method(globalThis, "fetch", (_input: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
    init.signal!.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
    began.resolve();
  }));
  cfg.drawing.provider = "local_openai";
  assert.ok((await draw({ reference_media_id: "img_ref" }, "qq_draw_local")).isError);
  cfg.drawing.provider = "local_sdwebui";
  const pending = draw({ reference_media_id: "img_ref" }, "qq_draw_local");
  await began.promise;
  stop.abort();
  assert.ok((await pending).isError);
  assert.equal(files.length + sent.length, 0);
});

test("a local draw stays private and is only sent by the new private reply turn", async t => {
  const { cfg, worker, main, draw, files, onebot, sent, qq } = setup(t);
  cfg.drawing.provider = "local_sdwebui";
  worker.scopeKey = main.scopeKey = "private:11111";
  worker.isGroup = main.isGroup = false;
  t.mock.method(globalThis, "fetch", async (target: URL) => {
    assert.equal(target.href, "http://127.0.0.1:7860/sdapi/v1/txt2img");
    return Response.json({ images: [white.toString("base64")] });
  });
  onebot.sendPrivateSegments = async (uid, segments) => {
    assert.equal(uid, "11111");
    sent.push(segments);
    return { ok: true, messageId: "21" };
  };
  assert.equal((await draw({}, "qq_draw_local")).isError, false);
  assert.equal(sent.length, 0);
  assert.equal((await qq.deliverTaskImages(main, files, "云", "12")).isError, false);
  assert.deepEqual(sent[0]!.map(s => s.type), ["text", "image"]);
});
