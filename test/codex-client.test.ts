import assert from "node:assert/strict";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { CodexClient, type CodexClientOptions } from "../src/drivers/codex-client.ts";

interface Frame {
  id?: string | number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

function sandbox(t: TestContext): CodexClientOptions {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-client-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return { bin: "mock-codex", home: path.join(tmp, "home"), cwd: path.join(tmp, "work") };
}

function mockServer(t: TestContext, options: Partial<CodexClientOptions> = {}) {
  const opts = { ...sandbox(t), ...options };
  const wire: Frame[] = [];
  const stdout = new PassThrough();
  const incoming = (frame: Frame) => stdout.write(JSON.stringify(frame) + "\r\n");
  const features: Record<string, boolean> = {};
  const config: Record<string, unknown> = {
    features, chatgpt_base_url: "https://chatgpt.com/backend-api/",
    memories: { use_memories: false, generate_memories: false },
  };
  const auth = { type: "chatgpt", planType: "plus" };
  const proc = new EventEmitter();
  const stdin = new Writable({
    write(chunk, _encoding, cb) {
      const frame = JSON.parse(String(chunk)) as Frame;
      wire.push(frame);
      const { id, method } = frame;
      if (method === "initialize") incoming({ id, result: { codexHome: opts.home } });
      if (method === "config/read") incoming({ id, result: { config } });
      if (method === "account/read") incoming({ id, result: { account: auth } });
      if (method === "thread/start" || method === "thread/resume") {
        incoming({ id, result: { modelProvider: "openai", approvalPolicy: "never", sandbox: { type: "readOnly" } } });
      }
      if (method === "turn/start") incoming({ id, result: { turn: { id: "turn-id" } } });
      cb();
    },
    final(cb) {
      proc.emit("close", 0);
      cb();
    },
  });
  const client = new CodexClient(opts, (bin, args, launch) => {
    assert.equal(bin, opts.bin);
    assert.deepEqual(args.slice(0, 2), ["app-server", "--stdio"]);
    assert.equal(launch.env?.CODEX_HOME, opts.home);
    assert.equal(launch.cwd, opts.cwd);
    for (const key of ["BOT_AGY_IPC_SECRET", "OPENAI_API_KEY", "CODEX_API_KEY", "SNOWLUMA_TOKEN"]) {
      assert.ok(!(key in launch.env!));
    }
    for (let i = 2; i < args.length; i += 2) {
      const flag = args[i], item = args[i + 1]!;
      if (flag === "--disable" || flag === "--enable") features[item] = flag === "--enable";
      if (flag === "-c") {
        const [k, value] = item.split("=");
        config[k!] ??= JSON.parse(value!);
      }
    }
    return Object.assign(proc, { stdin, stdout, stderr: new PassThrough(), pid: 42, exitCode: null, signalCode: null }) as unknown as ChildProcessWithoutNullStreams;
  });
  t.after(async () => { await client.close(); });
  return { client, wire, incoming, auth, features, config, opts, stdout };
}

test("Codex stdio disables tools and host access, preserves outputSchema and checks ChatGPT on every turn", async t => {
  const { client, wire, auth, features, opts } = mockServer(t);
  assert.deepEqual(await client.start(), { plan: "plus" });
  assert.deepEqual(wire.map(f => f.method), ["initialize", "initialized", "config/read", "account/read"]);
  assert.deepEqual(wire[0]!.params!.capabilities, { experimentalApi: true });
  for (const key of ["hooks", "shell_tool", "unified_exec", "memories", "apps", "plugins"]) {
    assert.equal(features[key], false);
  }
  const tools = [{ type: "function", name: "echo", description: "test", inputSchema: {} }];
  await client.request("thread/start", { dynamicTools: tools, cwd: "..", config: {}, sandbox: "danger-full-access" });
  const start = wire.at(-1)!.params!;
  assert.equal(start.cwd, opts.cwd);
  assert.equal(start.config, undefined);
  assert.deepEqual(start.dynamicTools, []);
  assert.deepEqual(start.environments, []);
  assert.equal(start.sandbox, "read-only");
  await client.request("thread/resume", { threadId: "thread", path: "forbidden" });
  assert.equal(wire.at(-1)!.params!.path, undefined);
  await assert.rejects(client.request("command/exec", {}), /允许列表/);
  await assert.rejects(client.request("turn/start", { input: [{ type: "localImage", path: "forbidden" }] }), /内联图片/);
  const turn = {
    threadId: "thread", input: [{ type: "text", text: "你好" }],
    outputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"], additionalProperties: false },
  };
  await client.request("turn/start", turn);
  assert.equal(wire.at(-2)!.method, "account/read");
  assert.deepEqual(wire.at(-1)!.params!.environments, []);
  assert.deepEqual(wire.at(-1)!.params!.outputSchema, turn.outputSchema);
  assert.deepEqual(wire.at(-1)!.params!.sandboxPolicy, { type: "readOnly", networkAccess: false });
  auth.type = "apiKey";
  await assert.rejects(client.request("turn/start", turn), /ChatGPT/);
  assert.equal(wire.filter(f => f.method === "turn/start").length, 1);
  assert.equal(client.connected, false);
});

test("Codex stdio rejects unsafe effective settings and a non-ChatGPT account during startup", async t => {
  const a = mockServer(t);
  a.config.mcp_servers = { unwanted: {} };
  await assert.rejects(a.client.start(), /隔离配置/);
  assert.equal(a.wire.some(f => f.method === "account/read"), false);
  const b = mockServer(t);
  b.auth.type = "apiKey";
  await assert.rejects(b.client.start(), /ChatGPT/);
});

test("Codex stdio multiplexes RPCs, rejects all server requests and redacts RPC errors", async t => {
  const received: string[] = [];
  const { client, wire, incoming } = mockServer(t, {
    onNotification: method => { received.push(method); },
  });
  await client.start();
  const first = client.request("model/list");
  const second = client.request("account/rateLimits/read");
  const [a, b] = wire.slice(-2);
  incoming({ id: b!.id, result: { available: true } });
  const requests = [
    ["tool", "item/tool/call"], [0, "item/permissions/requestApproval"],
    ["auth", "account/chatgptAuthTokens/refresh"], [a!.id!, "unknown"],
  ] as const;
  for (const [id, method] of requests) {
    incoming({ id, method, params: {} });
    assert.deepEqual(wire.at(-1), { id, error: { code: -32601, message: "Request denied" } });
  }
  incoming({ method: "turn/completed", params: {} });
  incoming({ id: a!.id, error: { code: -32000, message: "private content" } });
  await assert.rejects(first, { message: "Codex model/list failed (-32000)" });
  assert.deepEqual(await second, { available: true });
  assert.deepEqual(received, ["turn/completed"]);
});

test("Codex stdio ignores late replies, rejects pending RPCs on disconnect and closes once", async t => {
  let dropped = 0;
  const { client, wire, incoming, stdout } = mockServer(t, { onDisconnect: () => { dropped++; } });
  await client.start();
  await assert.rejects(client.request("model/list", {}, 15), /timed out/);
  incoming({ id: wire.at(-1)!.id, result: {} });
  const pending = client.request("model/list");
  const done = once(stdout, "end");
  stdout.end();
  await assert.rejects(pending, /disconnected/);
  await done;
  assert.equal(dropped, 1);
  assert.equal(client.connected, false);
  await Promise.all([client.close(), client.close()]);
  assert.equal(dropped, 1);
});

// Opt in via $env:BOT_AGY_TEST_CODEX_BIN=(Get-Command codex.exe).Source
// Empty auth home, no user environment, no model calls. A login rejection proves
// initialize + config/read both completed with the expected effective settings.
test("Installed Codex accepts isolated startup settings without login", {
  skip: !process.env.BOT_AGY_TEST_CODEX_BIN,
}, async t => {
  const client = new CodexClient({
    ...sandbox(t), bin: process.env.BOT_AGY_TEST_CODEX_BIN!, proxyUrl: "http://127.0.0.1:1",
  });
  try {
    await assert.rejects(client.start(), /尚未使用 ChatGPT 登录/);
  } finally {
    await client.close();
  }
});
