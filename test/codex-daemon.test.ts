import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { stringify } from "smol-toml";
import { WebSocketServer } from "ws";

async function listen(server: http.Server): Promise<number> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return address.port;
}

// Synthetic pre-Codex config. Do not read config/, data/, memory/ or agent-home/ from the live bot.
function legacyConfig(port: number, mockUrl: string) {
  return {
    bot: { self_qq: "10001", owner_qq: "10002", primary_name: "Offline fixture", aliases: ["fixture"] },
    network: {
      proxy_url: "", no_proxy: "127.0.0.1", snowluma_http: mockUrl,
      snowluma_ws: mockUrl.replace("http:", "ws:"), snowluma_config_path: "", ntqq_data_dir: "",
      daemon_ipc_host: "127.0.0.1", daemon_ipc_port: port, outbound_enabled: false,
    },
    models: {
      agy_bin: "not-installed", agent_name: "offline", allowed_model_prefix: "gemini-4-",
      primary_model: "gemini-4-neon-high", stepdown_model: "gemini-4-neon-low", sleep_model: "gemini-4-neon-high",
      stepdown_5h_threshold: 0.2, recover_5h_threshold: 0.4, emergency_5h_threshold: 0.05,
      session_pool_max_warm: 1, turn_timeout_ms: 10000, browser_turn_timeout_ms: 15000, quota_poll_interval_sec: 60,
    },
    gate: {
      llama_url: mockUrl, timeout_ms: 1000, default_threshold: 0.5, stepdown_threshold_delta: 0.1,
      at_only_groups: [], silent_groups: [], blocked_groups: [], nsfw_sticker_blocked_groups: [], peer_bots: [],
      peer_bot_cooldown_sec: 300, icebreaker_window_sec: 60, icebreaker_min_msgs: 5,
      icebreaker_skip_batches: 3, icebreaker_threshold_delta: -0.1, group_thresholds: {},
    },
    limits: {
      private_debounce_ms: 200, group_debounce_ms: 400, max_batch_wait_ms: 2000, max_pending_queue: 10,
      user_burst_window_sec: 30, user_burst_max_direct: 4, user_burst_mute_sec: 60, group_max_chars: 700,
      group_max_bubbles: 1, group_max_web_search_per_turn: 0, group_heavy_tool_cooldown_sec: 60,
      max_media_bytes: 1048576,
    },
    sleep: {
      context_token_threshold: 20000, night_start_hour: 1, night_end_hour: 7,
      night_idle_minutes: 30, min_interval_minutes: 30, media_cache_ttl_days: 1,
    },
    grok_sync: {
      enabled: false, feed_json_path: "", tunnel_log_path: "", bridge_health_url: mockUrl,
      primary_news_group: "", fallback_news_group: "", poll_interval_sec: 60,
    },
    drawing: { enabled: false, local_api_url: mockUrl }, music: { enabled: false }, video_card: { enabled: false },
  };
}

test("Offline Codex daemon serves health and WebUI, preserves legacy settings and defers backend changes", async () => {
  const source = path.resolve(import.meta.dirname, "..");
  // The Windows sandbox can block Node's realpath walk through %LOCALAPPDATA%.
  // Keep the disposable copy outside all watched and copied directories.
  const root = fs.mkdtempSync(path.join(source, ".bot-agy-daemon-"));
  const unexpected: string[] = [];
  const mock = http.createServer((req, res) => {
    if (req.headers.authorization || req.headers.cookie) unexpected.push("unexpected credentials");
    if (req.url !== "/health" && req.url !== "/get_group_list") unexpected.push(String(req.url));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ status: "ok", data: [] }));
  });
  const ws = new WebSocketServer({ server: mock });
  ws.on("connection", (socket, req) => {
    if (req.headers.authorization) unexpected.push("unexpected WS credentials");
    socket.on("message", () => unexpected.push("unexpected WS outbound"));
  });
  try {
    const mockUrl = "http://127.0.0.1:" + await listen(mock);
    for (const rel of ["package.json", "src", "node_modules/ws", "node_modules/zod", "node_modules/smol-toml"]) {
      fs.cpSync(path.join(source, rel), path.join(root, rel), { recursive: true });
    }
    const placeholder = "Synthetic fixture for isolated bot startup. ".repeat(3);
    fs.mkdirSync(path.join(root, "config", "persona"), { recursive: true });
    for (const file of ["attention_rules.md", "furry_dragon_agent.md"]) {
      fs.writeFileSync(path.join(root, "config", "persona", file), placeholder);
    }
    // A placeholder for the Windows executable lookup. Node's permission model
    // forbids every child process here, including PowerShell, agy and real Codex.
    fs.writeFileSync(path.join(root, "codex.exe"), "");
    fs.writeFileSync(path.join(root, "offline.mjs"), `
      import fs from "node:fs";
      import { CodexClient } from "./src/drivers/codex-client.ts";
      CodexClient.prototype.start = async function () {
        fs.writeFileSync("auth-checked", "offline");
        if (!fs.existsSync("fixture-login")) throw new Error("机器人专用 Codex 尚未使用 ChatGPT 登录。");
        this.ready = true;
        return { plan: "plus" };
      };
      CodexClient.prototype.request = async function (method, { cursor } = {}) {
        if (!this.connected) throw new Error("No fixture login");
        if (method === "account/read") return { account: { type: "chatgpt", planType: "plus" } };
        if (method === "account/rateLimits/read") return {
          ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 20 } },
        };
        if (method !== "model/list") {
          fs.writeFileSync("unexpected-rpc", method);
          throw new Error("No inference in offline tests");
        }
        const entry = (model, displayName, isDefault, efforts) => ({
          id: "opaque-" + model, model, displayName, isDefault, hidden: false,
          inputModalities: ["text", "image"], defaultReasoningEffort: efforts[0],
          supportedReasoningEfforts: efforts.map(reasoningEffort => ({ reasoningEffort })),
          description: "private metadata",
        });
        if (!cursor) return {
          data: [
            entry("fixture-model", "Default model", true, ["low", "high", "ultra"]),
            { ...entry("hidden-model", "Hidden", false, ["low"]), hidden: true },
          ],
          nextCursor: "page-two",
        };
        if (cursor !== "page-two") throw new Error("Unexpected cursor");
        const label = fs.existsSync("fixture-updated") ? "Updated model" : "Other model";
        return { data: [entry("other-model", label, false, ["medium", "high"])], nextCursor: null };
      };
      const localFetch = globalThis.fetch;
      globalThis.fetch = async (req, opts) => {
        if (new URL(req.url ?? req).origin !== process.env.MOCK_URL) {
          fs.writeFileSync("unexpected-network", "blocked");
          throw new Error("Only the local fixture is available");
        }
        return localFetch(req, { ...opts, redirect: "error" });
      };
      process.stdin.resume();
      process.stdin.once("end", () => process.emit("SIGTERM"));
      await import("./src/index.ts");
    `);
    const probe = http.createServer();
    const port = await listen(probe);
    await new Promise<void>(resolve => probe.close(() => resolve()));
    const legacy = legacyConfig(port, mockUrl);
    const startup = {
      ...legacy, models: { ...legacy.models, backend: "codex" },
      codex: { model: "fixture-model", reasoning_effort: "low", sleep_model: "fixture-memory" },
    };
    fs.writeFileSync(path.join(root, "config", "config.toml"), stringify(startup));
    const nodeMajor = Number(process.versions.node.split(".")[0] ?? 24);
    const child = spawn(process.execPath, [
      "--permission",
      ...(nodeMajor >= 25 ? ["--allow-net"] : []),
      "--allow-fs-read=" + root,
      "--allow-fs-write=" + root,
      "offline.mjs",
    ], {
      cwd: root, windowsHide: true,
      env: { HOME: root, USERPROFILE: root, PATH: root, TMP: root, TEMP: root, TMPDIR: root, MOCK_URL: mockUrl },
    });
    const exited = once(child, "close");
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output += String(chunk); });
    try {
      const origin = "http://127.0.0.1:" + port;
      const get = (url: string, init?: RequestInit) =>
        fetch(origin + url, { ...init, redirect: "error", signal: AbortSignal.timeout(3000) });
      for (let i = 0; i < 200 && child.exitCode === null; i++) {
        if (ws.clients.size && fs.existsSync(path.join(root, "auth-checked"))) break;
        await pause(40);
      }
      assert.ok(ws.clients.size && fs.existsSync(path.join(root, "auth-checked")), "Daemon failed to start: " + output);
      const unauthHealth = await (await get("/health")).json();
      assert.deepEqual(unauthHealth, { ok: true });
      const loginGateHtml = await (await get("/")).text();
      assert.match(loginGateHtml, /id="loginForm"/);
      assert.doesNotMatch(loginGateHtml, /name="botagy-csrf"/);
      const accessKey = fs.readFileSync(path.join(root, "data/state/webui_access.key"), "utf8").trim();
      assert.ok(accessKey.length >= 16);
      const loginRes = await get("/auth/webui-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ passcode: accessKey }),
      });
      assert.equal(loginRes.status, 200);
      const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] ?? "";
      assert.match(cookie, /^botagy_ui_sess=[a-f0-9]+$/);
      const health = await (await get("/health", { headers: { Cookie: cookie } })).json();
      assert.equal(health.ok, true);
      assert.equal(health.backend, "codex");
      assert.equal(health.configuredBackend, "codex");
      assert.equal(health.outboundEnabled, false);
      assert.equal(health.snowlumaWsConnected, true);
      assert.equal(health.quota, null);
      assert.equal(health.codex.login, "unavailable");
      assert.equal(health.activeChatModel, "fixture-model");
      assert.deepEqual(health.queue.tasks, {pending:0, running:0, delivering:0});
      assert.equal((await get("/internal/mcp", { method: "POST" })).status, 401);
      assert.equal((await get("/api/webui/overview")).status, 403);
      assert.equal((await get("/api/webui/codex/models")).status, 403);
      const html = await (await get("/", { headers: { Cookie: cookie } })).text();
      assert.match(html, /<option value="codex">/);
      const selects = new Map(Array.from(html.matchAll(/<select\b[^>]*\bid="(cfCodex\w+)"[^>]*>([\s\S]*?)<\/select>/g),
        m => [m[1], m[2]] as const));
      assert.ok(selects.has("cfCodexModel"));
      for (const prefix of ["cfCodexSleep", "cfCodexFollowup"]) {
        assert.match(selects.get(prefix + "Model") ?? "", /^\s*<option value="">跟随主对话模型/, prefix);
        const efforts = selects.get(prefix + "Effort") ?? "";
        assert.match(efforts, /^\s*<option value="">跟随主对话推理力度/, prefix);
        assert.deepEqual(Array.from(efforts.matchAll(/<option value="([^"]*)"/g), m => m[1]),
          ["", "low", "medium", "high", "xhigh"], prefix);
      }
      const token = html.match(/name="botagy-csrf"\s+content="([a-f0-9]+)"/)?.[1];
      assert.ok(token);
      const api = async (route: string, body?: unknown, expected = 200) => {
        const res = await get("/api/webui/" + route, {
          headers: { "X-BotAgy-Token": token, Cookie: cookie, "Content-Type": "application/json" },
          method: body ? "PUT" : "GET", body: body ? JSON.stringify(body) : undefined,
        });
        assert.equal(res.status, expected, route);
        return res.json();
      };
      const overview = await api("overview");
      assert.equal(overview.services.gate4b, true);
      assert.equal(overview.backend, "codex");
      assert.deepEqual(overview.queue.tasks, health.queue.tasks);
      assert.equal(overview.restartRequired, false);
      assert.equal(overview.codexStatus.login, "unavailable");
      assert.equal(overview.activeChatModel, health.activeChatModel);
      assert.equal(overview.stats.totalMsgs, 0);
      const offline = await api("codex/models", undefined, 503);
      assert.equal(offline.ok, false);
      assert.ok(offline.error);
      const oldPage = await api("config/visual", { config: legacy });
      assert.equal(oldPage.config.models.backend, "codex");
      assert.equal(oldPage.config.codex.model, "fixture-model");
      assert.equal(oldPage.config.codex.sleep_model, "fixture-memory");
      assert.equal(oldPage.config.codex.sleep_reasoning_effort, "");
      assert.equal(oldPage.config.codex.followup_model, "");
      assert.equal(oldPage.config.codex.followup_reasoning_effort, "");

      fs.writeFileSync(path.join(root, "fixture-login"), "");
      const catalog = await api("codex/models?refresh=1");
      assert.equal(catalog.ok, true);
      assert.deepEqual(catalog.models, [
        { id: "fixture-model", displayName: "Default model", isDefault: true,
          efforts: ["low", "high"], defaultEffort: "low" },
        { id: "other-model", displayName: "Other model", isDefault: false,
          efforts: ["medium", "high"], defaultEffort: "medium" },
      ]);
      fs.writeFileSync(path.join(root, "fixture-updated"), "");
      assert.deepEqual((await api("codex/models")).models, catalog.models);
      assert.equal((await api("codex/models?refresh=1")).models[1].displayName, "Updated model");
      type Picks = Partial<typeof startup.codex> & {
        sleep_reasoning_effort?: string; followup_model?: string; followup_reasoning_effort?: string;
      };
      const savePicks = (picks: Picks, expected = 200) =>
        api("config/visual", { config: { ...oldPage.config, codex: {
          ...oldPage.config.codex, ...picks,
        } } }, expected);
      const unmodified = (await api("config")).rawToml;
      await savePicks({ model: "hidden-model" }, 400);
      await savePicks({ model: "other-model", reasoning_effort: "xhigh" }, 400);
      await savePicks({ sleep_model: "hidden-model" }, 400);
      await savePicks({ sleep_model: "other-model" }, 400); // Follows low, unsupported on other-model.
      await savePicks({ sleep_reasoning_effort: "ultra" }, 400);
      await savePicks({ followup_model: "hidden-model" }, 400);
      await savePicks({ followup_model: "other-model" }, 400);
      await savePicks({ followup_reasoning_effort: "ultra" }, 400);
      assert.equal((await api("config")).rawToml, unmodified);
      const main = { model: "other-model", reasoning_effort: "high" };
      const selected = await savePicks(main);
      assert.equal(selected.restartRequired, false);
      const saved = await api("config");
      assert.equal(saved.config.codex.model, "other-model");
      assert.equal(saved.config.codex.reasoning_effort, "high");
      assert.equal(saved.config.codex.sleep_model, "fixture-memory");
      assert.equal(saved.config.models.primary_model, legacy.models.primary_model);
      assert.equal((await api("overview")).activeChatModel, "other-model");
      assert.equal((await (await get("/health", { headers: { Cookie: cookie } })).json()).activeChatModel, "other-model");
      const pinned = await savePicks({ ...main, sleep_model: "fixture-model" });
      assert.equal(pinned.restartRequired, false);
      const separate = (await api("config")).config;
      assert.equal(separate.codex.model, "other-model");
      assert.equal(separate.codex.sleep_model, "fixture-model");
      assert.equal(separate.codex.reasoning_effort, "high");
      assert.equal(separate.models.sleep_model, legacy.models.sleep_model);
      assert.equal((await api("overview")).activeChatModel, "other-model");
      // While distillation follows, only efforts supported by both models work.
      await savePicks({ ...main, sleep_model: "fixture-model", reasoning_effort: "medium" }, 400);
      await savePicks({ ...main, sleep_model: "fixture-memory" }, 400);
      assert.deepEqual((await api("config")).config.codex, separate.codex);

      // Each chosen effort is unsupported on the other model.
      const split = { model: "other-model", reasoning_effort: "medium",
        sleep_model: "fixture-model", sleep_reasoning_effort: "low" };
      assert.equal((await savePicks(split)).restartRequired, false);
      const splitSaved = (await api("config")).config.codex;
      assert.deepEqual(splitSaved, { ...separate.codex, ...split });
      await savePicks({ ...split, sleep_reasoning_effort: "" }, 400);
      await savePicks({ ...split, sleep_reasoning_effort: "medium" }, 400);
      await savePicks({ ...split, sleep_model: "" }, 400);
      await savePicks({ ...split, reasoning_effort: "low" }, 400);
      assert.deepEqual((await api("config")).config.codex, splitSaved);

      // Pin a third effort independently of chat and distillation.
      const reply = { ...split, followup_model: "fixture-model", followup_reasoning_effort: "high" };
      assert.equal((await savePicks(reply)).restartRequired, false);
      const replySaved = (await api("config")).config;
      assert.deepEqual(replySaved.codex, { ...splitSaved, ...reply });
      assert.deepEqual(replySaved.models, separate.models);
      assert.equal((await api("overview")).activeChatModel, "other-model");
      await savePicks({ ...reply, followup_reasoning_effort: "medium" }, 400);
      await savePicks({ ...reply, followup_reasoning_effort: "" }, 400);
      await savePicks({ ...reply, followup_model: "", followup_reasoning_effort: "low" }, 400);
      assert.deepEqual((await api("config")).config.codex, replySaved.codex);

      // An older WebUI omits newer fields when changing the main effort.
      await savePicks({ ...split, reasoning_effort: "high", sleep_reasoning_effort: undefined,
        followup_model: undefined, followup_reasoning_effort: undefined });
      assert.deepEqual((await api("config")).config.codex, { ...replySaved.codex, reasoning_effort: "high" });
      const followEffort = { ...reply, reasoning_effort: "high", followup_reasoning_effort: "" };
      assert.deepEqual((await savePicks(followEffort)).config.codex, { ...splitSaved, ...followEffort });
      await savePicks({ ...followEffort, reasoning_effort: "medium" }, 400);
      const followModel = { ...followEffort, followup_model: "", followup_reasoning_effort: "medium" };
      assert.deepEqual((await savePicks(followModel)).config.codex, { ...splitSaved, ...followModel });
      await savePicks({ ...followModel, model: "" }, 400); // CLI default does not support medium.
      await savePicks({ ...split, followup_model: "", followup_reasoning_effort: "" });
      assert.deepEqual((await api("config")).config.codex, splitSaved);
      await savePicks({ ...main, sleep_model: "fixture-model", sleep_reasoning_effort: "" });
      assert.deepEqual((await api("config")).config.codex, separate.codex);
      await savePicks({ ...main, sleep_model: "", sleep_reasoning_effort: "medium" });
      assert.equal((await api("config")).config.codex.sleep_reasoning_effort, "medium");
      await savePicks({ model: "", sleep_model: "", sleep_reasoning_effort: "medium" }, 400);
      const follow = await savePicks({ ...main, sleep_model: "" });
      assert.equal(follow.restartRequired, false);
      assert.equal(follow.config.codex.model, "other-model");
      assert.equal((await api("config")).config.codex.sleep_model, "");
      assert.equal(follow.config.codex.sleep_reasoning_effort, "");
      const auto = await savePicks({ model: "", sleep_model: "" });
      assert.equal(auto.restartRequired, false);
      assert.equal((await api("config")).config.codex.model, "");
      assert.equal((await api("overview")).activeChatModel, "fixture-model");
      assert.equal(fs.existsSync(path.join(root, "unexpected-rpc")), false);
      const raw = (await api("config")).rawToml;
      await api("config/raw", { rawToml: raw + '\n[codex.invalid]\nendpoint = "forbidden"' }, 400);
      assert.equal((await api("config")).rawToml, raw);
      const changed = await api("config/raw", { rawToml: stringify(legacy) });
      assert.equal(changed.configuredBackend, "agy");
      assert.equal(changed.backend, "codex");
      assert.equal(changed.restartRequired, true);
      const pending = await (await get("/health", { headers: { Cookie: cookie } })).json();
      assert.equal(pending.backend, "codex");
      assert.equal(pending.configuredBackend, "agy");
      assert.equal((await api("overview")).restartRequired, true);
      const restored = await savePicks({ sleep_model: "" });
      assert.equal(restored.restartRequired, false);
      assert.equal(restored.configuredBackend, "codex");
      assert.deepEqual(unexpected, []);
      assert.equal(fs.existsSync(path.join(root, "unexpected-network")), false);
      assert.equal(fs.existsSync(path.join(root, "data/state/drawing_fallbacks.secret.json")), false);
    } finally {
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 2000);
      try { await exited; } finally { clearTimeout(timer); }
    }
    assert.equal(child.exitCode, 0, output);
    assert.equal(fs.existsSync(path.join(root, "data/state/daemon.lock")), false);
  } finally {
    for (const socket of ws.clients) socket.terminate();
    ws.close();
    mock.close();
    assert.equal(path.dirname(fs.realpathSync(root)), fs.realpathSync(source));
    assert.ok(path.basename(root).startsWith(".bot-agy-daemon-"));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
