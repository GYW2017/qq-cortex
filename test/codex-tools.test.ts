import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import type { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { callCodexTool, getCodexTools, readScopedCodexImage } from "../src/mcp/codex-tools.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { CardInspector } from "../src/qq/card-inspector.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import { QqMusicService } from "../src/qq/qq-music.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");

// 独立临时数据、合成配置、模拟下载与发送，避免读取线上配置或初始化旧版凭据。
function setup(t: TestContext) {
  const tmp = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "bot-codex-tools-"));
  const rootDir = tmp.path;
  const agentHomeDir = path.join(rootDir, "agent-home");
  const db = new RuntimeDB(path.join(rootDir, "test.sqlite"), "codex");
  t.after(() => {
    db.close();
    tmp.remove();
  });
  const turn: ActiveTurnAuth = {
    backend: "codex", scopeKey: "group:11111", isGroup: true, triggerSenderId: "22222",
    triggerMsgId: "100", triggeredByHumanAt: true, targetIsPeerBot: false, turnId: "turn_1",
    conversationId: "thread_1", procGen: "proc_1", webSearchCount: 0, usedBrowserSubagent: false,
    outboundChars: 0, outboundBubbles: 0, configVersion: 1, cancelled: false,
  };
  const configMgr = {
    rootDir, snapshot: { config: {
      bot: { self_qq: "33333", owner_qq: "44444", primary_name: "test", aliases: [] },
      gate: { nsfw_sticker_blocked_groups: [], peer_bots: [] },
      limits: { max_media_bytes: 20 * 1024 * 1024, group_max_chars: 700, group_max_bubbles: 1, group_max_web_search_per_turn: 1 },
      network: { ntqq_data_dir: "" },
      video_card: { enabled: true, max_watch_mb: 20, max_watch_duration_sec: 480 },
      music: { enabled: true, group_cooldown_sec: 0 },
      drawing: { enabled: true, provider: "grok_first", strict_sfw_groups: [], disabled_groups: [], group_cooldown_sec: 0 },
    } },
  } as unknown as ConfigManager;
  const urls: string[] = [];
  const fetchImpl: typeof fetch = async input => {
    const url = String(input);
    urls.push(url);
    if (url.includes("/web-interface/view?")) {
      return Response.json({ code: 0, data: { aid: 7, cid: 9, title: "测试标题", duration: 60, pic: "https://i.example.org/cover.png" } });
    }
    if (url.includes("api.bilibili.com")) return Response.json({ code: 0, data: {} });
    return new Response(png);
  };
  const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir, fetchImpl });
  const cardInspector = new CardInspector({ agentHomeDir, fetchImpl, hostLookup: async () => ["203.0.113.50"] });
  const state = { grokCalls: 0, paidCalls: 0, sends: 0, grokOK: false };
  const drawingMgr = new DrawingManager(rootDir, {
    allowLegacySeed: false,
    fetchFn: async () => { state.paidCalls++; throw new Error("Unexpected API"); },
    grokCliRunner: async () => {
      state.grokCalls++;
      if (!state.grokOK) throw new Error("quota exhausted");
      return png;
    },
  });
  const onebot = new OneBotClient({ configMgr, db, mediaResolver });
  onebot.sendGroupSegments = async gid => {
    assert.equal(gid, "11111");
    state.sends++;
    return { ok: true, messageId: "1000" };
  };
  const qqMusic = new QqMusicService(rootDir, fetchImpl);
  const qqMcp = new QqMcpService({
    configMgr, db, mediaResolver, cardInspector, drawingMgr, onebot, qqMusic, stickersDir: path.join(rootDir, "stickers"),
  });
  const router = new DaemonMcpRouter({ qqMcp, memoryMcp: {} as never, lifeMcp: {} as never });
  const call = (name: string, args: Record<string, unknown>) => callCodexTool(router, turn, name, args, agentHomeDir);
  return { router, turn, call, db, configMgr, agentHomeDir, mediaResolver, drawingMgr, state, urls, onebot, qqMusic };
}

test("Codex exposes reviewed tools only, enforces arguments and active turn, preserves agy schemas", async t => {
  const { router, turn, call, state } = setup(t);
  const tools = getCodexTools(router);
  assert.equal(tools.length, 30);
  assert.equal(tools.filter(t => t.name === "qq_delete_sticker").length, 1);
  assert.equal(tools.filter(t => t.name === "qq_send_forward").length, 1);
  assert.equal(tools.filter(t => t.name === "qq_list_tasks").length, 1);
  assert.equal(tools.filter(t => t.name === "qq_resend_pending_image").length, 1);
  assert.equal(tools.filter(t => t.name === "qq_send_voice").length, 0);
  assert.equal(tools.filter(t => t.name === "life_update_alarm").length, 1);
  assert.equal(tools.filter(t => t.name === "search_images").length, 1);
  assert.equal(tools.filter(t => t.name === "search_web").length, 1);
  assert.equal(router.getTools().some(t => t.name === "search_web"), false);
  assert.ok((await call("search_web", { query: "公开资料" })).isError);
  assert.ok((await call("read_url_content", { url: "https://example.org" })).isError);
  assert.doesNotMatch(JSON.stringify(tools), /read_file|generate_image|reference_image_path|qq_send_image/);
  assert.match(JSON.stringify(router.getTools()), /reference_image_path/);
  assert.ok((await call("qq_send_image", { image_path: "foo.png" })).isError);
  assert.ok((await call("qq_draw_fallback", { prompt: "cloud", reference_image_path: "foo.png" })).isError);
  assert.ok((await call("qq_send_message", { text: "test", scopeKey: "group:22222" })).isError);
  assert.ok((await call("qq_send_message", { segments: [1] })).isError);
  assert.ok((await call("qq_cross_group_digest", {})).isError);
  turn.backend = "agy";
  assert.ok((await call("qq_fetch_history", {})).isError);
  turn.backend = "codex";
  turn.cancelled = true;
  assert.ok((await call("qq_send_message", { text: "test" })).isError);
  assert.equal(state.sends, 0);
});

test("a 703-character reply rejected before QQ registration can be sent once after raising the limit", async t => {
  const { call, configMgr, db, state, turn } = setup(t);
  const text = "字".repeat(703);
  const attempts = db.db.prepare("SELECT status FROM turn_sent_log WHERE turn_id = ?");
  const blocked = await call("qq_send_message", { text });
  assert.ok(blocked.isError);
  assert.deepEqual(blocked.lengthExceeded, { limit: 700, actual: 703 });
  assert.deepEqual(attempts.all(turn.turnId), []);
  assert.equal(state.sends, 0);
  assert.equal(turn.outboundChars, 0);
  assert.equal(turn.outboundBubbles, 0);

  configMgr.snapshot.config.limits.group_max_chars = 1500;
  const sent = await call("qq_send_message", { text });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(sent.lengthExceeded, undefined);
  assert.equal(state.sends, 1);
  assert.deepEqual(attempts.all(turn.turnId).map(row => row.status), ["confirmed"]);
  assert.equal(db.getRecentMessages(turn.scopeKey)[0]?.raw_text, text);
});

test("group length errors count cleaned code points across segments and accept exactly 1500", async t => {
  const { call, configMgr, state, turn } = setup(t);
  const limits = configMgr.snapshot.config.limits;
  limits.group_max_chars = 1500;
  limits.group_max_bubbles = 2;
  const half = "🐉".repeat(750);
  const blocked = await call("qq_send_message", { segments: [" **" + half + "** ", half + "！"] });
  assert.ok(blocked.isError);
  assert.deepEqual(blocked.lengthExceeded, { limit: 1500, actual: 1501 });
  assert.equal(state.sends, 0);
  const sent = await call("qq_send_message", { text: "**" + half + half + "**" });
  assert.equal(sent.isError, false, sent.text);
  assert.equal(turn.outboundChars, 1500);
  assert.equal(state.sends, 1);
});

test("other validation failures, uncertain QQ delivery and duplicate attempts never signal a length rewrite", async t => {
  const { call, db, onebot, state, turn } = setup(t);
  for (const args of [{ text: " " }, { text: "agent-home" + "字".repeat(701) }, { segments: ["甲", "乙"] }]) {
    const result = await call("qq_send_message", args);
    assert.ok(result.isError);
    assert.equal(result.lengthExceeded, undefined);
  }
  assert.equal(state.sends, 0);
  onebot.sendGroupSegments = async () => {
    state.sends++;
    return { ok: false, messageId: "", error: "群聊单轮总字数上限为 700 字" };
  };
  const unknown = await call("qq_send_message", { text: "测试" });
  assert.ok(unknown.isError);
  assert.equal(unknown.lengthExceeded, undefined);
  const duplicate = await call("qq_send_message", { text: "测试" });
  assert.ok(duplicate.isError);
  assert.equal(duplicate.lengthExceeded, undefined);
  assert.equal(state.sends, 1);
  assert.equal(db.db.prepare("SELECT status FROM turn_sent_log WHERE turn_id = ?").get(turn.turnId)?.status, "unknown");
});

test("Codex search rejects invalid parameters and private queries before charging or invoking the provider", async t => {
  const { router, turn, configMgr, agentHomeDir } = setup(t);
  const calls: string[] = [];
  const search = { config: configMgr.snapshot.config, run: async (q: string) => { calls.push(q); return "unexpected"; } };
  const invoke = (args: Record<string, unknown>) => callCodexTool(router, turn, "search_web", args, agentHomeDir, search);
  for (const args of [
    {}, { query: 1 }, { query: null }, { query: ["weather"] }, { query: "weather", url: "https://example.org" },
    { query: "news", webSearchCount: 0 }, { query: "news", isGroup: false },
  ]) assert.ok((await invoke(args)).isError);
  for (const query of [
    " ", "A".repeat(161), "字".repeat(161), "API_KEY=hidden", "Bearer not-a-real-token",
    "Cookie: sessionid=abc", "token=abc", "sk-proj-fake-key", "密码：示例", "账号 foo@example.com",
    "192.168.0.1", "10.0.0.2:80", "[::1]", "localhost", "api.internal", "http://home.lan",
    "查一下 QQ 12345", "群号：１２３４５", "群号 12 345", "99887766", "12\u200b3456",
    "C:\\Users\\tester\\notes", "C:/Users/tester", "/home/tester/.ssh/key", "访问/Users/me/data",
  ]) {
    const result = await invoke({ query });
    assert.ok(result.isError);
    assert.match(result.text, /禁止编造/);
  }
  assert.equal(calls.length, 0);
  assert.equal(turn.webSearchCount, 0);

  // Legitimate tech/gaming/social queries (5-7 digit models/AppIDs, YYYYMMDD dates, @handles, normal slashes) must pass!
  configMgr.snapshot.config.limits.group_max_web_search_per_turn = 10;
  const validPublicQueries = [
    "i9-14900K 功耗评测",
    "Steam 2358720 黑神话",
    "20261218 汇率",
    "@OpenAI 最新发布动态",
    "原神/崩铁 圣遗物对比",
    "CI/CD 部署流程",
  ];
  for (const query of validPublicQueries) {
    const ok = await invoke({ query });
    assert.equal(ok.isError, false, `Expected valid public query "${query}" to pass, got: ${ok.text}`);
  }
  assert.deepEqual(calls, validPublicQueries);
});

test("Codex search shares per-turn quota across concurrent calls, resets with each turn, and exempts private chats", async t => {
  const { router, turn, configMgr, agentHomeDir } = setup(t);
  const config = configMgr.snapshot.config;
  const calls: string[] = [];
  const search = { config, run: async (q: string) => { calls.push(q); return "test result"; } };
  const invoke = (auth: ActiveTurnAuth) => callCodexTool(router, auth, "search_web", { query: "  Node.js 24 更新  " }, agentHomeDir, search);
  const [first, second] = await Promise.all([invoke(turn), invoke(turn)]);
  assert.equal(first.isError, false);
  assert.match(first.text, /test result/);
  assert.ok(second.isError);
  assert.match(second.text, /上限/);
  assert.deepEqual(calls, ["Node.js 24 更新"]);
  assert.equal(turn.webSearchCount, 1);
  const next = { ...turn, turnId: "turn_2", webSearchCount: 0 };
  assert.equal((await invoke(next)).isError, false);
  config.limits.group_max_web_search_per_turn = 0;
  assert.ok((await invoke({ ...turn, turnId: "turn_3", webSearchCount: 0 })).isError);
  const priv = { ...turn, isGroup: false, scopeKey: "private:22222", webSearchCount: 0 };
  assert.equal((await invoke(priv)).isError, false);
  assert.equal((await invoke(priv)).isError, false);
  assert.equal(priv.webSearchCount, 2);
  assert.equal(calls.length, 4);
});

test("Codex search drops cancelled results, does not leak exceptions, and charges attempted calls", async t => {
  const { router, turn, configMgr, agentHomeDir } = setup(t);
  const config = configMgr.snapshot.config;
  config.limits.group_max_web_search_per_turn = 3;
  const invoke = (run: () => Promise<string>) =>
    callCodexTool(router, turn, "search_web", { query: "公开资料" }, agentHomeDir, { config, run });
  const failed = await invoke(async () => { throw new Error("private-error"); });
  assert.ok(failed.isError);
  assert.doesNotMatch(failed.text, /private-error/);
  assert.match(failed.text, /禁止编造/);
  assert.ok((await invoke(async () => "  ")).isError);
  const pending = invoke(async () => "sensitive-result");
  turn.cancelled = true;
  const cancelled = await pending;
  assert.ok(cancelled.isError);
  assert.doesNotMatch(cancelled.text, /sensitive-result/);
  assert.equal(turn.webSearchCount, 3);
  let ran = false;
  turn.webSearchCount = 0;
  assert.ok((await invoke(async () => { ran = true; return "unexpected"; })).isError);
  assert.equal(ran, false);
  assert.equal(turn.webSearchCount, 0);
});

test("Codex returns verified image data only for current scope, never for voice/video or oversized files", async t => {
  const { call, turn, agentHomeDir, mediaResolver, db, urls } = setup(t);
  const { mediaId } = mediaResolver.registerInboundMedia(turn.scopeKey, { kind: "image", url: "https://i.example.org/pic" });
  const image = await call("qq_prepare_media", { media_id: mediaId });
  assert.deepEqual(image.images, [`data:image/png;base64,${png.toString("base64")}`]);
  assert.doesNotMatch(image.text, /media_cache|read_file/);
  const local = db.getMediaItem(mediaId, turn.scopeKey)!.local_path;
  assert.equal(readScopedCodexImage(agentHomeDir, "group:22222", local), undefined);
  const foreign = mediaResolver.registerInboundMedia("group:22222", { kind: "image" });
  assert.ok((await call("qq_prepare_media", { media_id: foreign.mediaId })).isError);
  fs.writeFileSync(local, "not a valid image file");
  assert.ok((await call("qq_prepare_media", { media_id: mediaId })).isError);
  fs.writeFileSync(local, png);
  fs.truncateSync(local, 11 * 1024 * 1024);
  assert.ok((await call("qq_prepare_media", { media_id: mediaId })).isError);
  for (const kind of ["voice", "video"] as const) {
    const item = mediaResolver.registerInboundMedia(turn.scopeKey, { kind });
    const out = await call("qq_prepare_media", { media_id: item.mediaId });
    assert.ok(out.isError && !out.images);
    assert.match(out.text, /无法直接/);
  }
  assert.equal(urls.length, 1);
  const avatar = await call("qq_prepare_avatar", {});
  assert.deepEqual(avatar.images, image.images);
  assert.ok((await call("qq_prepare_avatar", { target_type: "group", group_id: "22222" })).isError);
});

test("Codex returns card metadata and cover without MP4 playback claims or downloads", async t => {
  const { call, urls } = setup(t);
  const out = await call("qq_inspect_card", { url: "BV1b3CtzDE3K" });
  assert.equal(out.isError, false, out.text);
  assert.match(out.text, /测试标题/);
  assert.match(out.text, /未读取视频/);
  assert.doesNotMatch(out.text, /read_file|media_cache/);
  assert.equal(out.images?.length, 1);
  assert.ok(!urls.some(url => url.includes("playurl")));
});

test("Codex prioritizes Grok CLI first under grok_first, never unlocks agy builtin, and falls back to configured backup channels when Grok fails", async t => {
  const { call, turn, configMgr, drawingMgr, state } = setup(t);
  drawingMgr.saveFallbacksFromWebUi([
    { protocol: "openai_images", baseUrl: "https://example.org/v1", model: "mock", apiKey: "test-key" },
    { protocol: "grok_cli" },
  ]);
  // When Grok CLI fails, it tries Grok first, never unlocks agy builtin, and attempts configured external fallback
  assert.ok((await call("qq_draw_fallback", { prompt: "a cloud" })).isError);
  assert.equal(state.grokCalls, 1);
  assert.ok(!turn.unlockedBuiltinFallback);
  assert.equal(state.paidCalls, 1);
  assert.equal(state.sends, 0);
  // When Grok CLI succeeds, it returns directly without touching external paid APIs
  turn.failedFallbackIds = [];
  state.grokOK = true;
  const ok = await call("qq_draw_fallback", { prompt: "a cloud" });
  assert.equal(ok.isError, false, ok.text);
  assert.equal(state.grokCalls, 2);
  assert.equal(state.sends, 1);
  assert.equal(state.paidCalls, 1);
  const cfg = configMgr.snapshot.config;
  cfg.drawing.provider = "local_openai";
  cfg.drawing.local_api_url = "https://example.invalid/v1";
  const blocked = await call("qq_draw_local", { prompt: "a cloud" });
  assert.ok(blocked.isError);
  assert.match(blocked.text, /本机回环/);
});

test("Cancellation while drawing suppresses output, further providers and QQ send", async t => {
  const { turn, call, state, drawingMgr, db } = setup(t);
  drawingMgr.saveFallbacksFromWebUi([{ protocol: "grok_cli" }, { protocol: "grok_cli" }]);
  state.grokOK = true;
  const pending = call("qq_draw_fallback", { prompt: "a cloud" });
  assert.equal(state.grokCalls, 1);
  turn.cancelled = true;
  assert.ok((await pending).isError);
  assert.equal(state.grokCalls, 1);
  assert.equal(state.sends, 0);
  assert.equal(db.listGeneratedImages().length, 0);
});

test("Cancellation during a music lookup or the first poke attempt blocks delayed sends", async t => {
  const { call, turn, state, qqMusic, onebot } = setup(t);
  qqMusic.getTrackByMid = async mid => ({
    mid, id: 1, mediaMid: mid, title: "test", subtitle: "", singer: "test", singerMid: "mock",
    album: "test", albumMid: "mock", isVip: false, jumpUrl: "https://example.org/", coverUrl: "https://example.org/c",
  });
  qqMusic.resolveCardPayload = async track => {
    turn.cancelled = true;
    return { track, audioUrl: "https://example.org/audio", hasDirectStream: true, usedAlternateFreeStream: false };
  };
  assert.ok((await call("qq_send_music", { mid: "mock" })).isError);
  assert.equal(turn.cancelled, true);
  assert.equal(state.sends, 0);
  turn.cancelled = false;
  const requests: string[] = [];
  onebot.callApi = async endpoint => {
    requests.push(endpoint);
    turn.cancelled = true;
    return { ok: false };
  };
  assert.ok((await call("qq_poke", { user_id: "22222" })).isError);
  assert.deepEqual(requests, ["/group_poke"]);
});
