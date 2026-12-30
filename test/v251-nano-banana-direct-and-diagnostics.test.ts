import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ensureAgentHomeWorkspace } from "../src/bootstrap-agent-home.ts";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  detectUnmodifiedOriginalImage,
  DrawingManager,
} from "../src/drawing/image-provider.ts";
import { parseStructuredJsonResponse } from "../src/drivers/agy-session-pool.ts";
import {
  prefersDirectBuiltinDraw,
  PreToolGuard,
  type ActiveTurnAuth,
} from "../src/guard/pre-tool-hook.ts";
import {
  HeavyTaskManager,
  type HeavyTaskCallbackPayload,
} from "../src/scheduler/heavy-task-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function setupTempWorkspace(prefix: string): {
  tmp: string;
  cfgMgr: ConfigManager;
  agentHomeDir: string;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const agentHomeDir = path.join(tmp, "agent-home");
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "private"), { recursive: true });
  fs.mkdirSync(agentHomeDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, "data", "state"), { recursive: true });

  const rawToml = fs
    .readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8")
    .replace(/owner_qq\s*=\s*"[^"]*"/, 'owner_qq = "100000001"')
    .replace(/provider\s*=\s*"agy_builtin"/, 'provider = "grok_first"');
  fs.writeFileSync(path.join(tmp, "config", "config.toml"), rawToml, "utf8");
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
    path.join(tmp, "config", "persona", "agent.md"),
  );
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
    path.join(tmp, "config", "persona", "attention_rules.md"),
  );
  const cfgMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
  return { tmp, cfgMgr, agentHomeDir };
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    scopeKey: "group:200000001",
    turnId: "turn_v251_test",
    procGen: "pg_v251",
    conversationId: "conv_v251_123456",
    isGroup: true,
    triggerMsgId: "99001",
    triggerSenderId: "100000001",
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

function cleanupTmp(tmp: string): void {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

test("v2.5.1-1: Explicit Nano Banana ('大香蕉') bypasses grok_first gate while keeping Grok-first default & 3-image cap", () => {
  assert.equal(prefersDirectBuiltinDraw("帮我画一只戴眼镜的狼"), false);
  assert.equal(prefersDirectBuiltinDraw("把这个角色改成男的"), false);
  assert.equal(prefersDirectBuiltinDraw("前面狗狗眼里没有菱形，让分身用大香蕉接口画"), true);
  assert.equal(prefersDirectBuiltinDraw("用 Nano Banana 直出一张"), true);
  assert.equal(prefersDirectBuiltinDraw("不要用 Grok，直接用反重力内置生图"), true);

  const { tmp, cfgMgr, agentHomeDir } = setupTempWorkspace("cortex-v251-banana-");
  try {
    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    drawingMgr.saveFallbacksFromWebUi([
      {
        id: "grok_cli_direct",
        name: "Grok CLI",
        enabled: true,
        protocol: "grok_cli",
        baseUrl: "grok://cli",
        model: "grok-4.7-build-fast",
        supportsEdit: true,
      },
    ]);
    const guard = new PreToolGuard(agentHomeDir, drawingMgr);
    const scopeCacheDir = path.join(agentHomeDir, "media_cache", "group_200000001");
    fs.mkdirSync(scopeCacheDir, { recursive: true });
    const refs = [1, 2, 3, 4].map((i) => {
      const p = path.join(scopeCacheDir, `ref_${i}.jpg`);
      fs.writeFileSync(p, Buffer.from([0xff, 0xd8, 0xff, 0xe0, i]));
      return p;
    });

    const cfg = cfgMgr.snapshot.config;
    assert.equal(cfg.drawing.provider, "grok_first");

    // 1. Ordinary turn without explicit Nano Banana -> blocked by grok_first priority
    const normalTurn = makeTurn();
    const blockedByGrokFirst = guard.evaluate(
      normalTurn,
      {
        toolCall: {
          name: "generate_image",
          args: { Prompt: "draw a dog", ImagePaths: refs.slice(0, 2) },
        },
      },
      cfg,
    );
    assert.equal(blockedByGrokFirst.decision, "deny");
    assert.ok(blockedByGrokFirst.reason?.includes("Grok 套餐优先"), blockedByGrokFirst.reason);

    // 2. Explicit Nano Banana turn with 4 reference images -> blocked specifically by 3-image cap
    const bananaTurn = makeTurn({ explicitBuiltinDraw: true, unlockedBuiltinFallback: true });
    const blocked4Images = guard.evaluate(
      bananaTurn,
      {
        toolCall: {
          name: "generate_image",
          args: { Prompt: "refine dog eyes", ImagePaths: refs },
        },
      },
      cfg,
    );
    assert.equal(blocked4Images.decision, "deny");
    assert.ok(blocked4Images.reason?.includes("最多仅支持传入 3 张参考图"), blocked4Images.reason);

    // 3. Explicit Nano Banana turn with <= 3 reference images -> ALLOWED directly!
    const allowedBanana = guard.evaluate(
      bananaTurn,
      {
        toolCall: {
          name: "generate_image",
          args: { Prompt: "refine dog eyes", ImagePaths: refs.slice(0, 3) },
        },
      },
      cfg,
    );
    assert.equal(allowedBanana.decision, "allow", allowedBanana.reason);
  } finally {
    cleanupTmp(tmp);
  }
});

test("v2.5.1-2: HeavyTaskManager auto-unlocks Nano Banana, distinguishes single-step idle timeout vs 9m total limit & surfaces denied tools", async () => {
  const { tmp, cfgMgr, agentHomeDir } = setupTempWorkspace("cortex-v251-heavy-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const callbacks: HeavyTaskCallbackPayload[] = [];
    let observedPrompt = "";
    let observedUnlocked = false;
    let simulateMode: "banana_ok" | "idle_timeout_after_deny" = "banana_ok";

    let defaultObservedIdle = 0;
    let defaultObservedMaxTotal = 0;
    const defaultCheckMgr = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir,
      generatedRootDir: path.join(tmp, "data", "generated"),
      ipcPort: 18790,
      ipcSecret: "test_secret",
      getTargetModel: () => "gemini-4-neon-high",
      workerRunner: async (input) => {
        defaultObservedIdle = input.idleTimeoutMs;
        defaultObservedMaxTotal = input.maxTotalTimeoutMs;
        return { conversationId: "c0", responseText: "ok", durationMs: 5, timedOut: false };
      },
    });
    const workerMd = fs.readFileSync(
      path.join(agentHomeDir, ".agents", "agents", "heavy-worker", "agent.md"),
      "utf8",
    );
    assert.match(workerMd, /严禁解压后用 `read_file` 逐个文件翻页耗光步数/);
    await defaultCheckMgr.shutdown();
    void defaultObservedIdle;
    void defaultObservedMaxTotal;

    let mgr!: HeavyTaskManager;
    mgr = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir,
      generatedRootDir: path.join(tmp, "data", "generated"),
      ipcPort: 18790,
      ipcSecret: "test_secret",
      getTargetModel: () => "gemini-4-neon-high",
      idleTimeoutMs: 150_000,
      maxTotalTimeoutMs: 540_000,
      groupDispatchCooldownMs: 0,
      workerRunner: async (input) => {
        observedPrompt = input.promptText;
        const auth = mgr.resolveTurnAuth(input.scopeKey, input.procGen, "conv_worker_v251");
        observedUnlocked = Boolean(auth?.unlockedBuiltinFallback && auth?.explicitBuiltinDraw);
        if (simulateMode === "idle_timeout_after_deny") {
          mgr.noteToolProgress(input.procGen, "read_file");
          mgr.notePreToolDenial(
            input.procGen,
            "generate_image",
            "内置 generate_image 的 ImagePaths 硬上限最多仅支持传入 3 张参考图",
          );
          return {
            conversationId: "conv_worker_timeout",
            responseText: "",
            durationMs: 229_000,
            timedOut: true,
            timeoutKind: "idle",
            error: "Heavy worker timeout (idle=150005ms, total=229000ms)",
          };
        }
        return {
          conversationId: "conv_worker_banana",
          responseText: "已通过大香蕉完成精修。",
          durationMs: 12_000,
          timedOut: false,
        };
      },
    });
    mgr.setTaskCompletedHandler((p) => callbacks.push(p));

    // 1. Task brief mentioning "大香蕉" auto-unlocks generate_image and injects authorization line
    const d1 = mgr.dispatchFromMainTurn(makeTurn(), {
      task_brief: "主人指示：请用大香蕉接口精修前排狗狗眼睛，不要用 Grok",
      media_ids: ["img_1", "img_2", "img_3"],
    });
    assert.equal(d1.ok, true, d1.text);
    while (callbacks.length < 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(observedUnlocked, true);
    assert.ok(observedPrompt.includes("本任务已直接解锁内置 generate_image（大香蕉接口）"), observedPrompt);
    const firstTaskId = callbacks[0]!.taskId;

    // 2. Resuming that task without repeating "大香蕉" inherits unlockedBuiltinFallback
    observedUnlocked = false;
    const dResume = mgr.dispatchFromMainTurn(makeTurn(), {
      task_brief: "把背景亮度再调暗一点点",
      resume_task_id: firstTaskId,
    });
    assert.equal(dResume.ok, true, dResume.text);
    while (callbacks.length < 2) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(observedUnlocked, true, "Resumed Nano Banana task should inherit builtin unlock");

    // 3. Single-step idle timeout at 229s reports 150s single-step stall + denied tool reason (NOT 9-minute total limit!)
    simulateMode = "idle_timeout_after_deny";
    const dTimeout = mgr.dispatchFromMainTurn(makeTurn(), {
      task_brief: "普通多图分析任务",
    });
    assert.equal(dTimeout.ok, true);
    while (callbacks.length < 3) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const timeoutCb = callbacks[2]!;
    assert.equal(timeoutCb.status, "timed_out");
    assert.ok(
      timeoutCb.reportText.includes("150 秒单步无输出上限") &&
        timeoutCb.reportText.includes("并非触及 9 分钟总时长上限"),
      timeoutCb.reportText,
    );
    assert.ok(
      timeoutCb.reportText.includes("期间曾遇前置策略拦截：generate_image:"),
      timeoutCb.reportText,
    );
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.5.1-3: JPG original-image comparison works cleanly via both .venv Python and Windows PowerShell env-var fallback", (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows System.Drawing fallback test runs on win32");
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex v251 jpg diff "));
  try {
    const imgSameA = path.join(tmp, "grok_cli_direct_1.jpg");
    const imgSameB = path.join(tmp, "grok_cli_direct_2.jpg");
    const imgEdited = path.join(tmp, "grok_cli_direct_edited.jpg");

    // Use PowerShell System.Drawing to generate two visually identical re-encoded JPEGs (different file sizes/quality) and one edited JPEG
    const genPs = [
      "Add-Type -AssemblyName System.Drawing",
      "$b1 = New-Object System.Drawing.Bitmap(96, 96)",
      "$g1 = [System.Drawing.Graphics]::FromImage($b1)",
      "$g1.Clear([System.Drawing.Color]::FromArgb(24, 48, 96))",
      "$g1.Dispose()",
      "$b1.Save($env:TEST_JPG_A, [System.Drawing.Imaging.ImageFormat]::Jpeg)",
      "$codec = [System.Drawing.Imaging.ImageCodecInfo]::GetImageEncoders() | Where-Object { $_.MimeType -eq 'image/jpeg' }",
      "$ep = New-Object System.Drawing.Imaging.EncoderParameters(1)",
      "$ep.Param[0] = New-Object System.Drawing.Imaging.EncoderParameter([System.Drawing.Imaging.Encoder]::Quality, 82L)",
      "$b1.Save($env:TEST_JPG_B, $codec, $ep)",
      "$g2 = [System.Drawing.Graphics]::FromImage($b1)",
      "$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(250, 220, 40))",
      "$g2.FillRectangle($brush, 20, 20, 50, 50)",
      "$brush.Dispose(); $g2.Dispose()",
      "$b1.Save($env:TEST_JPG_EDITED, [System.Drawing.Imaging.ImageFormat]::Jpeg)",
      "$b1.Dispose()",
    ].join("; ");

    const genRun = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", genPs],
      {
        windowsHide: true,
        env: {
          ...process.env,
          TEST_JPG_A: imgSameA,
          TEST_JPG_B: imgSameB,
          TEST_JPG_EDITED: imgEdited,
        },
      },
    );
    assert.equal(genRun.status, 0, genRun.stderr?.toString("utf8"));

    // Force PowerShell fallback (passing a non-existent pythonBin) on paths containing spaces!
    const psSame = detectUnmodifiedOriginalImage(imgSameB, [imgSameA], "__missing_python_v251__");
    assert.equal(psSame.isSameAsOriginal, true, JSON.stringify(psSame));
    assert.ok(psSame.reason?.startsWith("pixel_nearly_identical"), psSame.reason);

    const psEdited = detectUnmodifiedOriginalImage(imgEdited, [imgSameA], "__missing_python_v251__");
    assert.equal(psEdited.isSameAsOriginal, false, JSON.stringify(psEdited));
  } finally {
    cleanupTmp(tmp);
  }
});

test("v2.5.1-4: sleep_distill PreToolUse allows finish tool only & parseStructuredJsonResponse handles multi-step glued JSON", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-v251-sleep-"));
  try {
    ensureAgentHomeWorkspace(tmp);
    const hookScript = path.join(tmp, ".agents", "hooks", "pre-tool-check.mjs");

    const finishRes = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolCall: { name: "finish", args: {} } }),
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, BOT_AGY_ROLE_MODE: "sleep_distill" },
    });
    assert.equal(finishRes.status, 0);
    assert.deepEqual(JSON.parse(finishRes.stdout.trim()), { decision: "allow" });

    const otherToolRes = spawnSync(process.execPath, [hookScript], {
      input: JSON.stringify({ toolCall: { name: "run_command", args: {} } }),
      encoding: "utf8",
      windowsHide: true,
      env: { ...process.env, BOT_AGY_ROLE_MODE: "sleep_distill" },
    });
    assert.equal(otherToolRes.status, 0);
    const otherJson = JSON.parse(otherToolRes.stdout.trim()) as { decision: string };
    assert.equal(otherJson.decision, "deny");

    // Glued multi-turn JSON objects ("{...}\n{...}") must cleanly extract the latest valid object
    const glued =
      '{"group_working_note":"first draft","people_updates":[]}\n{"group_working_note":"final clean note with {braces}","people_updates":[]}';
    const parsedGlued = parseStructuredJsonResponse<{ group_working_note: string }>(glued);
    assert.equal(parsedGlued.group_working_note, "final clean note with {braces}");

    // Multiple fenced JSON blocks must also extract the latest valid block
    const multiFenced =
      "```json\n{\"private_working_note\":\"draft 1\"}\n```\n```json\n{\"private_working_note\":\"draft 2\"}\n```";
    const parsedFenced = parseStructuredJsonResponse<{ private_working_note: string }>(multiFenced);
    assert.equal(parsedFenced.private_working_note, "draft 2");
  } finally {
    cleanupTmp(tmp);
  }
});
