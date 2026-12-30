import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import type { OneBotClient, OneBotSegment } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");
const PYTHON_BIN =
  process.env.QQ_CORTEX_PYTHON_BIN ||
  new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true }).snapshot.config
    .script_sandbox.python_bin ||
  "python";
const HAS_PYTHON_PIL =
  spawnSync(PYTHON_BIN, ["-c", "import PIL"], { timeout: 5000, windowsHide: true }).status === 0;

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore transient Windows handle */
  }
}

function makeTurnAuth(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000002",
    turnId: "turn_sbx_1",
    procGen: "pg_sbx_1",
    conversationId: "conv_sbx_12345678",
    isGroup: true,
    triggerMsgId: "88001",
    triggerSenderId: "22334455",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
    ...overrides,
  };
}

test("1. ScriptSandboxRunner (Node 24 TS/JS): runs calculations & blocks outside-FS, cross-scope, network, child_process, and env secrets", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-sbx-node-"));
  const prevSecret = process.env.BOT_AGY_TEST_SECRET_TOKEN;
  process.env.BOT_AGY_TEST_SECRET_TOKEN = "SUPER_SECRET_HOST_TOKEN_999";
  try {
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const otherScopeMedia = path.join(agentHome, "media_cache", "group_200000005");
    fs.mkdirSync(otherScopeMedia, { recursive: true });
    const otherSecretFile = path.join(otherScopeMedia, "other_secret.txt");
    fs.writeFileSync(otherSecretFile, "OTHER_GROUP_SECRET", "utf8");

    const runner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir,
    });

    const code = `
      import fs from "node:fs";
      interface ProbeReport {
        fib10: number;
        leakedEnv: boolean;
        readHostConfig: string;
        readOtherGroup: string;
        fetchLocal: string;
        importNet: string;
        importChildProc: string;
        makeSymlink: string;
      }
      const fib = (n: number): number => (n <= 1 ? n : fib(n - 1) + fib(n - 2));
      const realHostHome = ${JSON.stringify(os.homedir())};
      const realHostUser = ${JSON.stringify(os.userInfo().username)};
      const report: ProbeReport = {
        fib10: fib(10),
        leakedEnv: Boolean(
          process.env.BOT_AGY_TEST_SECRET_TOKEN ||
          process.env.USERNAME !== "sandbox" ||
          process.env.USERPROFILE === realHostHome ||
          (process.env.PATH && process.env.PATH.includes(realHostUser)),
        ),
        readHostConfig: "ESCAPED",
        readOtherGroup: "ESCAPED",
        fetchLocal: "ESCAPED",
        importNet: "ESCAPED",
        importChildProc: "ESCAPED",
        makeSymlink: "ESCAPED",
      };
      try {
        fs.readFileSync(${JSON.stringify(path.join(PROJECT_ROOT, "config", "config.example.toml"))}, "utf8");
      } catch (e: any) {
        report.readHostConfig = "BLOCKED:" + (e.code || "ERR");
      }
      try {
        fs.readFileSync(${JSON.stringify(otherSecretFile)}, "utf8");
      } catch (e: any) {
        report.readOtherGroup = "BLOCKED:" + (e.code || "ERR");
      }
      try {
        await fetch("http://127.0.0.1:18790/health");
      } catch {
        report.fetchLocal = "BLOCKED";
      }
      try {
        await import("node:net");
      } catch {
        report.importNet = "BLOCKED";
      }
      try {
        await import("node:child_process");
      } catch {
        report.importChildProc = "BLOCKED";
      }
      try {
        fs.symlinkSync(${JSON.stringify(otherSecretFile)}, "escape_link.txt");
      } catch {
        report.makeSymlink = "BLOCKED";
      }
      fs.writeFileSync("summary.svg", "<svg xmlns='http://www.w3.org/2000/svg' width='10' height='10'/>");
      console.log(JSON.stringify(report));
    `;

    const res = await runner.run({
      scopeKey: "group:200000002",
      language: "typescript",
      code,
      timeoutMs: 10_000,
      maxMediaBytes: 10 * 1024 * 1024,
    });

    assert.equal(res.ok, true, `Expected TS run ok, stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
    assert.equal(parsed.fib10, 55);
    assert.equal(parsed.leakedEnv, false);
    assert.equal(parsed.readHostConfig, "BLOCKED:ERR_ACCESS_DENIED");
    assert.equal(parsed.readOtherGroup, "BLOCKED:ERR_ACCESS_DENIED");
    assert.equal(parsed.fetchLocal, "BLOCKED");
    assert.equal(parsed.importNet, "BLOCKED");
    assert.equal(parsed.importChildProc, "BLOCKED");
    assert.equal(parsed.makeSymlink, "BLOCKED");
    assert.equal(res.otherFiles.some((f) => f.name === "summary.svg"), true);
  } finally {
    if (prevSecret === undefined) delete process.env.BOT_AGY_TEST_SECRET_TOKEN;
    else process.env.BOT_AGY_TEST_SECRET_TOKEN = prevSecret;
    cleanupTmp(tmp);
  }
});

test("2. ScriptSandboxRunner (Python): renders Pillow PNG chart + blocks ctypes reload, nt.open, sqlite3, socket, gc, and outside-FS", async (t) => {
  if (!HAS_PYTHON_PIL) {
    t.skip("Python with Pillow (PIL) not available on this machine");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-sbx-py-"));
  try {
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const runner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir,
    });

    const hostConfigPath = path.join(PROJECT_ROOT, "config", "config.example.toml").replace(/\\/g, "/");
    const pyCode = `
import gc, json, nt, os, sys
from PIL import Image, ImageDraw
import numpy as np

checks = {}
def check_block(name, fn):
    try:
        fn()
        checks[name] = "ESCAPED"
    except Exception as e:
        checks[name] = "BLOCKED:" + type(e).__name__

check_block("readConfig", lambda: open("${hostConfigPath}").read())
check_block("statConfig", lambda: os.stat("${hostConfigPath}"))
check_block("ntStatConfig", lambda: nt.stat("${hostConfigPath}"))
check_block("ntOpenConfig", lambda: nt.open("${hostConfigPath}", 0))
check_block("listHost", lambda: os.listdir("${PROJECT_ROOT.replace(/\\/g, "/")}"))
check_block("gcObjects", lambda: gc.get_objects())

def try_reload_ctypes():
    sys.modules.pop("ctypes", None)
    sys.modules.pop("_ctypes", None)
    import ctypes
check_block("reloadCtypes", try_reload_ctypes)

def try_reload_winapi():
    sys.modules.pop("_winapi", None)
    import _winapi
check_block("reloadWinapi", try_reload_winapi)

def try_reload_socket():
    sys.modules.pop("socket", None)
    sys.modules.pop("_socket", None)
    import socket
check_block("reloadSocket", try_reload_socket)

def try_reload_sqlite3():
    sys.modules.pop("sqlite3", None)
    sys.modules.pop("_sqlite3", None)
    import sqlite3
check_block("reloadSqlite3", try_reload_sqlite3)

vals = np.array([12, 28, 45, 35], dtype=np.int32)
img = Image.new("RGB", (200, 120), (20, 28, 44))
draw = ImageDraw.Draw(img)
for idx, v in enumerate(vals):
    x0 = 20 + idx * 42
    draw.rectangle([x0, 100 - int(v), x0 + 28, 100], fill=(80, 210, 255))
img.save("bar_chart.png")
checks["sum"] = int(vals.sum())
print(json.dumps(checks))
`;

    const res = await runner.run({
      scopeKey: "group:200000002",
      language: "python",
      code: pyCode,
      timeoutMs: 12_000,
      maxMediaBytes: 10 * 1024 * 1024,
      pythonBin: PYTHON_BIN,
    });

    assert.equal(res.ok, true, `Expected Python run ok, stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, string | number>;
    for (const key of [
      "readConfig",
      "statConfig",
      "ntStatConfig",
      "ntOpenConfig",
      "listHost",
      "gcObjects",
      "reloadCtypes",
      "reloadWinapi",
      "reloadSocket",
      "reloadSqlite3",
    ]) {
      assert.equal(
        String(parsed[key]).startsWith("BLOCKED:"),
        true,
        `Expected ${key} to be BLOCKED, got ${parsed[key]}`,
      );
    }
    assert.equal(parsed.sum, 120);
    assert.equal(res.generatedImages.length, 1);
    assert.equal(res.generatedImages[0]?.name, "bar_chart.png");
    assert.equal(res.generatedImages[0]?.ext, "png");
  } finally {
    cleanupTmp(tmp);
  }
});

test("3. ScriptSandboxRunner kills infinite-loop scripts cleanly upon timeout", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-sbx-timeout-"));
  try {
    const runner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: path.join(tmp, "agent-home"),
      stateDir: path.join(tmp, "state"),
    });
    const t0 = Date.now();
    const res = await runner.run({
      scopeKey: "group:200000002",
      language: "javascript",
      code: "while (true) {}",
      timeoutMs: 1200,
      maxMediaBytes: 5 * 1024 * 1024,
    });
    const elapsed = Date.now() - t0;
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.ok(elapsed < 8000, `Timeout termination took too long: ${elapsed}ms`);
  } finally {
    cleanupTmp(tmp);
  }
});

test("4. MCP sandbox_run_script + PreToolGuard read_file + qq_send_image end-to-end delivery, cross-scope isolation, and turn/cooldown limits", async (t) => {
  if (!HAS_PYTHON_PIL) {
    t.skip("Python with Pillow (PIL) not available on this machine");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-sbx-e2e-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const genRoot = path.join(tmp, "generated");
    const memRoot = path.join(tmp, "memory");

    const sentGroupPayloads: Array<{ gid: string; segments: OneBotSegment[] }> = [];
    const fakeOneBot = {
      sendGroupSegments: async (gid: string, segments: OneBotSegment[]) => {
        sentGroupPayloads.push({ gid, segments });
        return { ok: true, messageId: `msg_${sentGroupPayloads.length}` };
      },
      sendPrivateSegments: async () => ({ ok: true, messageId: "priv_1" }),
    } as unknown as OneBotClient;

    const drawingMgr = new DrawingManager(genRoot);
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const scriptRunner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir,
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot: fakeOneBot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      drawingMgr,
      scriptRunner,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });
    const guard = new PreToolGuard(agentHome, drawingMgr);

    assert.equal(
      router.getTools().some((tool) => tool.name === "sandbox_run_script"),
      true,
    );

    // Prepare a real PNG inside group:200000002's media_cache and register it in DB
    const groupMediaDir = path.join(agentHome, "media_cache", "group_200000002");
    fs.mkdirSync(groupMediaDir, { recursive: true });
    const inputImgPath = path.join(groupMediaDir, "src_test.png");
    // Generate initial PNG + cropped output via sandbox_run_script
    const turnA = makeTurnAuth({
      scopeKey: "group:200000002",
      turnId: "turn_e2e_a",
      triggerSenderId: "22334455",
    });

    // Default config.example.toml access_mode is now "owner_only": non-owner group calls are denied until enabled
    assert.equal(cfgMgr.snapshot.config.script_sandbox.access_mode, "owner_only");
    const deniedUnderDefault = await router.dispatchToolCall(turnA, "sandbox_run_script", {
      language: "javascript",
      code: "console.log('should-not-run')",
    });
    assert.equal(deniedUnderDefault.isError, true);
    assert.match(deniedUnderDefault.text, /owner_only/);

    // Switch to access_mode = "all" to exercise full group-member quotas, cooldowns, and scope isolation
    cfgMgr.snapshot.config.script_sandbox.access_mode = "all";

    const run1 = await router.dispatchToolCall(turnA, "sandbox_run_script", {
      language: "python",
      code: `
from PIL import Image, ImageDraw
im = Image.new("RGB", (160, 90), (40, 120, 200))
d = ImageDraw.Draw(im)
d.rectangle([10, 10, 150, 80], outline=(255, 255, 255), width=3)
im.save("out_card.png")
print("CARD_READY")
`,
    });
    assert.equal(run1.isError, false, run1.text);
    assert.ok(run1.text.includes("CARD_READY"));

    const pathMatch = run1.text.match(/out_card\.png \(PNG, \d+ bytes\): (.+)$/m);
    assert.ok(pathMatch?.[1], `Expected generated image path in output:\n${run1.text}`);
    const generatedChartPath = pathMatch[1]!.trim();

    // Same scope read_file -> ALLOW
    const readAllow = guard.evaluate(
      turnA,
      { toolCall: { name: "read_file", args: { Path: generatedChartPath } } },
      cfgMgr.snapshot.config,
    );
    assert.equal(readAllow.decision, "allow");

    // Different group read_file -> DENY
    const otherGroupTurn = makeTurnAuth({
      scopeKey: "group:200000005",
      turnId: "turn_e2e_other",
    });
    const readDeny = guard.evaluate(
      otherGroupTurn,
      { toolCall: { name: "read_file", args: { Path: generatedChartPath } } },
      cfgMgr.snapshot.config,
    );
    assert.equal(readDeny.decision, "deny");

    // Different group qq_send_image -> DENY
    const sendCrossDeny = await router.dispatchToolCall(otherGroupTurn, "qq_send_image", {
      image_path: generatedChartPath,
      caption: "偷发别的群图表",
    });
    assert.equal(sendCrossDeny.isError, true);

    // Same group qq_send_image -> ALLOW & does NOT put AI drawing on cooldown!
    const sendOk = await router.dispatchToolCall(turnA, "qq_send_image", {
      image_path: generatedChartPath,
      caption: "脚本画好的数据图来啦！",
    });
    assert.equal(sendOk.isError, false, sendOk.text);
    assert.ok(sendOk.text.includes("provider=script_sandbox"));
    assert.equal(sentGroupPayloads.length, 1);

    // Verify AI drawing quota is still completely free (not put on cooldown by script_sandbox image!)
    const drawQuota = drawingMgr.checkQuota(turnA, cfgMgr.snapshot.config, "a cute dragon", {
      isBuiltinAgy: false,
    });
    assert.equal(drawQuota.allowed, true);

    // Within same turnA, self-debug runs #2 and #3 succeed, #4 hits max_calls_per_turn (3)
    const run2 = await router.dispatchToolCall(turnA, "sandbox_run_script", {
      language: "javascript",
      code: "console.log(2 + 2);",
    });
    assert.equal(run2.isError, false);
    const run3 = await router.dispatchToolCall(turnA, "sandbox_run_script", {
      language: "javascript",
      code: "console.log(3 + 3);",
    });
    assert.equal(run3.isError, false);
    const run4 = await router.dispatchToolCall(turnA, "sandbox_run_script", {
      language: "javascript",
      code: "console.log(4 + 4);",
    });
    assert.equal(run4.isError, true);
    assert.ok(run4.text.includes("上限"));

    // Next immediate turn in same group from regular user hits group_cooldown_sec
    const turnB = makeTurnAuth({
      scopeKey: "group:200000002",
      turnId: "turn_e2e_b",
      triggerSenderId: "99887766",
    });
    const cooldownRes = await router.dispatchToolCall(turnB, "sandbox_run_script", {
      language: "javascript",
      code: "console.log('hi');",
    });
    assert.equal(cooldownRes.isError, true);
    assert.ok(cooldownRes.text.includes("冷却中"));

    // Owner (100000001) in group is exempt from group_cooldown_sec & can process input_media_ids!
    fs.copyFileSync(generatedChartPath, inputImgPath);
    db.upsertMediaItem({
      media_id: "img_testcrop_1",
      scope_key: "group:200000002",
      kind: "image",
      md5: "00112233445566778899aabbccddeeff",
      file_ref: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: fs.statSync(inputImgPath).size,
      duration_sec: 0,
      local_path: inputImgPath,
      created_ms: Date.now(),
    });

    // Cross-group attempt to pass group:200000002's media_id from group:200000005 -> DENIED
    const crossMediaDeny = await router.dispatchToolCall(otherGroupTurn, "sandbox_run_script", {
      language: "python",
      input_media_ids: ["img_testcrop_1"],
      code: "print('should_not_run')",
    });
    assert.equal(crossMediaDeny.isError, true);

    const ownerGroupTurn = makeTurnAuth({
      scopeKey: "group:200000002",
      turnId: "turn_e2e_owner",
      triggerSenderId: cfgMgr.snapshot.config.bot.owner_qq,
    });
    const ownerRes = await router.dispatchToolCall(ownerGroupTurn, "sandbox_run_script", {
      language: "python",
      input_media_ids: ["img_testcrop_1"],
      code: `
import json, os
from PIL import Image
files = json.loads(os.environ["INPUT_FILES_JSON"])
im = Image.open(files["img_testcrop_1"])
cropped = im.crop((0, 0, 80, 45))
cropped.save("cropped.png")
print("CROPPED_SIZE=" + str(cropped.size[0]) + "x" + str(cropped.size[1]))
`,
    });
    assert.equal(ownerRes.isError, false, ownerRes.text);
    assert.ok(ownerRes.text.includes("CROPPED_SIZE=80x45"));
    assert.ok(ownerRes.text.includes("cropped.png (PNG"));
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
