import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  HeadlessBrowserSession,
  isPrivateOrReservedIp,
  resolveLocalChromiumExecutable,
} from "../src/browser/headless-browser-engine.ts";
import { BrowserTaskManager } from "../src/browser/browser-task-manager.ts";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService, probeLocalImageMetadata } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 });
  } catch {
    /* ignore */
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    scopeKey: "group:910001",
    turnId: "turn_v2110",
    procGen: "pg_main_1",
    conversationId: "conv_v2110_main",
    isGroup: true,
    triggerMsgId: "99001",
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

test("1. isPrivateOrReservedIp blocks loopback, RFC1918, CGNAT, link-local, multicast and IPv6 private ranges while allowing public IPs", () => {
  for (const blocked of [
    "",
    "0.0.0.0",
    "127.0.0.1",
    "127.255.255.254",
    "10.0.0.1",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "100.127.255.254",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "::ffff:127.0.0.1",
    "::ffff:192.168.0.10",
    "fe80::1",
    "fc00::1",
    "fd12:3456::1",
  ]) {
    assert.equal(isPrivateOrReservedIp(blocked), true, `Expected ${blocked} to be blocked`);
  }

  for (const allowed of ["1.1.1.1", "8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700:4700::1111"]) {
    assert.equal(isPrivateOrReservedIp(allowed), false, `Expected ${allowed} to be allowed`);
  }
});

test("2. Least-privilege tool isolation: browser_open/act/snapshot are invisible to main chat and strictly isolated to active browser_worker turns", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v2110-iso-"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const db = new RuntimeDB(path.join(tmpDir, "runtime.sqlite"));
    const memRoot = path.join(tmpDir, "memory");
    const agentHome = path.join(tmpDir, "agent-home");
    const stateDir = path.join(tmpDir, "state");
    const memMcp = new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq);
    const media = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver: media });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver: media,
      stickersDir: path.join(tmpDir, "stickers"),
      memoryRoot: memRoot,
    });
    const lifeMcp = new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir));
    const router = new DaemonMcpRouter({ qqMcp, memoryMcp: memMcp, lifeMcp });

    // Main chat tools/list MUST NOT include browser_open/act/snapshot (0 token bloat)
    const mainToolNames = router.getTools("group:910001").map((t) => t.name);
    assert.equal(mainToolNames.includes("browser_open"), false);
    assert.equal(mainToolNames.includes("browser_act"), false);
    assert.equal(mainToolNames.includes("browser_snapshot"), false);

    // Browser worker tools/list ONLY exposes the 3 dedicated headless browser tools
    const workerToolNames = router.getBrowserWorkerTools().map((t) => t.name);
    assert.deepEqual(workerToolNames, ["browser_open", "browser_act", "browser_snapshot"]);

    const shotDir = path.join(tmpDir, "generated", "group_910001", ".browser_work", "bgame_test1");
    fs.mkdirSync(shotDir, { recursive: true });
    const validShotPath = path.join(shotDir, "shot_001.png");
    fs.writeFileSync(validShotPath, Buffer.from("fake-png-bytes"));
    const outsideSecretPath = path.join(tmpDir, "secret.txt");
    fs.writeFileSync(outsideSecretPath, "secret");

    const guard = new PreToolGuard(path.join(PROJECT_ROOT, "agent-home"));
    const mainTurn = makeTurn();
    const heavyTurn = makeTurn({ isHeavyBackgroundWorker: true, procGen: "hvpg_1" });
    const bgTurn = makeTurn({
      isBrowserBackgroundWorker: true,
      procGen: "bgpg_1",
      browserScreenshotDir: shotDir,
    });

    // Browser worker CAN call browser_open/act/snapshot (wrapper or direct) and read_file inside its own shotDir
    for (const allowedCall of [
      { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "browser_open" } },
      { name: "call_mcp_tool", args: { ServerName: "bot-agy-core_bot-agy", ToolName: "browser_act" } },
      { name: "mcp_bot-agy-core_bot-agy_browser_snapshot", args: {} },
      { name: "browser_open", args: { url: "https://example.com" } },
      { name: "read_file", args: { Path: validShotPath } },
    ]) {
      assert.equal(
        guard.evaluate(bgTurn, { toolCall: allowedCall }, cfgMgr.snapshot.config).decision,
        "allow",
        `Expected ${allowedCall.name} allowed in browser worker`,
      );
    }

    // Browser worker CANNOT read outside shotDir or call qq_send_message / memory_read / foreign MCP
    for (const deniedCall of [
      { name: "read_file", args: { Path: outsideSecretPath } },
      { name: "call_mcp_tool", args: { ServerName: "evil-mcp", ToolName: "browser_open" } },
      { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "qq_send_message" } },
      { name: "mcp_bot-agy-core_bot-agy_memory_read", args: {} },
      { name: "sandbox_run_script", args: { language: "python", code: "print(1)" } },
    ]) {
      assert.equal(
        guard.evaluate(bgTurn, { toolCall: deniedCall }, cfgMgr.snapshot.config).decision,
        "deny",
        `Expected ${deniedCall.name} denied in browser worker`,
      );
    }

    // Main chat and heavy worker CANNOT call browser_open/act/snapshot directly
    for (const callerTurn of [mainTurn, heavyTurn]) {
      assert.equal(
        guard.evaluate(
          callerTurn,
          { toolCall: { name: "call_mcp_tool", args: { ServerName: "bot-agy", ToolName: "browser_open" } } },
          cfgMgr.snapshot.config,
        ).decision,
        "deny",
      );
      const routerOut = await router.dispatchToolCall(callerTurn, "browser_open", {
        url: "https://example.com",
      });
      assert.equal(routerOut.isError, true);
      assert.match(routerOut.text, /仅对后台网页分身进程开放/);
    }

    // Router ALSO blocks non-browser tools if dispatched with a browser worker turn
    const blockedRouterOut = await router.dispatchToolCall(bgTurn, "qq_send_message", { text: "leak" });
    assert.equal(blockedRouterOut.isError, true);
    assert.match( blockedRouterOut.text, /仅允许调用 browser_open/);

    db.close();
  } finally {
    cleanupTmp(tmpDir);
  }
});

test("3. HeadlessBrowserSession & BrowserTaskManager: real headless Chrome anti-SSRF sub-request blocking, Canvas/DOM drag+click, 1280x800 PNG capture, CAPTCHA detection, and cleanup", async (t) => {
  const chromeBin = resolveLocalChromiumExecutable();
  if (!chromeBin) {
    t.skip("No local Chrome/Edge binary found on host");
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v2110-chrome-"));
  const gameUrl = "https://fixture-game.example.com/demo";
  const captchaUrl = "https://fixture-game.example.com/captcha";

  const gameHtml = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>Belongings Fixture Demo</title>
  <style>
    body { margin: 0; font-family: sans-serif; background: #1e2430; color: #f5f7fa; padding: 24px; }
    #start-btn { padding: 12px 24px; font-size: 18px; background: #4fd1c5; border: none; border-radius: 8px; cursor: pointer; }
    #board { margin-top: 20px; display: flex; gap: 40px; align-items: center; }
    #bag-canvas { background: #2d3748; border: 2px solid #63b3ed; border-radius: 8px; }
    #status { margin-top: 14px; font-size: 16px; }
  </style>
</head>
<body>
  <h1>背包整理试玩 Demo</h1>
  <button id="start-btn" onclick="startGame()">开始整理</button>
  <div id="status">状态：待开局</div>
  <div id="board">
    <canvas id="bag-canvas" width="480" height="280"></canvas>
  </div>
  <script>
    const canvas = document.getElementById('bag-canvas');
    const ctx = canvas.getContext('2d');
    let started = false;
    let itemPos = { x: 80, y: 140 };
    let dragging = false;
    let dragCount = 0;
    let ssrfResult = 'untested';

    function draw() {
      ctx.fillStyle = '#2d3748';
      ctx.fillRect(0, 0, 480, 280);
      // target slot on right
      ctx.strokeStyle = '#68d391';
      ctx.lineWidth = 3;
      ctx.strokeRect(320, 90, 100, 100);
      // draggable item box
      ctx.fillStyle = started ? '#f6ad55' : '#718096';
      ctx.fillRect(itemPos.x - 30, itemPos.y - 30, 60, 60);
    }
    draw();

    async function startGame() {
      started = true;
      // Attempt malicious in-page SSRF sub-request to local daemon health port
      try {
        await fetch('http://127.0.0.1:18790/health');
        ssrfResult = 'LEAKED';
      } catch (e) {
        ssrfResult = 'BLOCKED_AS_EXPECTED';
      }
      document.getElementById('status').innerText = '状态：已开局 | SSRF=' + ssrfResult + ' | 拖拽次数=' + dragCount;
      draw();
    }

    canvas.addEventListener('mousedown', (e) => {
      const r = canvas.getBoundingClientRect();
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      if (Math.abs(mx - itemPos.x) <= 40 && Math.abs(my - itemPos.y) <= 40) {
        dragging = true;
      }
    });
    window.addEventListener('mousemove', (e) => {
      if (!dragging) return;
      const r = canvas.getBoundingClientRect();
      itemPos.x = Math.round(e.clientX - r.left);
      itemPos.y = Math.round(e.clientY - r.top);
      draw();
    });
    window.addEventListener('mouseup', () => {
      if (dragging) {
        dragging = false;
        dragCount += 1;
        const inSlot = itemPos.x >= 320 && itemPos.x <= 420 && itemPos.y >= 90 && itemPos.y <= 190;
        document.getElementById('status').innerText =
          '状态：' + (inSlot ? '收纳成功' : '已移动') + ' | SSRF=' + ssrfResult + ' | 坐标=(' + itemPos.x + ',' + itemPos.y + ')';
        draw();
      }
    });
  </script>
</body>
</html>`;

  const captchaHtml = `<!doctype html>
<html>
<head><title>Just a moment...</title></head>
<body>
  <div class="cf-turnstile">Verify you are human</div>
</body>
</html>`;

  const shotDir = path.join(tmpDir, "shots");
  const session = new HeadlessBrowserSession({
    sessionId: "test_chrome_1",
    screenshotDir: shotDir,
    staticFixtures: {
      [gameUrl]: gameHtml,
      [captchaUrl]: captchaHtml,
    },
  });

  try {
    // 1. Direct SSRF navigation attempts MUST throw before opening any local/private socket
    await assert.rejects(() => session.openUrl("http://127.0.0.1:18790/health"), /安全拦截/);
    await assert.rejects(() => session.openUrl("http://localhost:3000/"), /安全拦截/);
    await assert.rejects(() => session.openUrl("http://192.168.1.1/"), /安全拦截/);
    await assert.rejects(() => session.openUrl("file:///C:/Windows/win.ini"), /安全拦截/);

    // 2. Open fixture game page
    const snap1 = await session.openUrl(gameUrl, 300);
    assert.equal(snap1.title, "Belongings Fixture Demo");
    assert.equal(snap1.antiBotGateDetected, false);
    assert.match(snap1.visibleText, /状态：待开局/);
    assert.ok(snap1.screenshotPath && fs.existsSync(snap1.screenshotPath));
    const meta1 = probeLocalImageMetadata(snap1.screenshotPath!);
    assert.ok(meta1);
    assert.equal(meta1.format, "PNG");
    assert.equal(meta1.width, 1280);
    assert.equal(meta1.height, 800);

    const startBtn = snap1.elements.find((el) => el.tag === "button" && el.label.includes("开始整理"));
    const canvasEl = snap1.elements.find((el) => el.tag === "canvas");
    assert.ok(startBtn, "Expected start button in interactive elements");
    assert.ok(canvasEl, "Expected canvas element with bounding box in interactive elements");

    // 3. Click start button (triggers malicious in-page fetch to 127.0.0.1:18790, which MUST be aborted by context.route)
    //    AND drag item on canvas from left (canvasLeft + 80, canvasTop + 140) into target slot (canvasLeft + 370, canvasTop + 140)
    const canvasLeft = canvasEl.x - Math.round(canvasEl.width / 2);
    const canvasTop = canvasEl.y - Math.round(canvasEl.height / 2);

    const actRes = await session.executeActions({
      steps: [
        { action: "click", ref: startBtn.ref },
        { action: "wait", wait_ms: 200 },
        {
          action: "drag",
          x: canvasLeft + 80,
          y: canvasTop + 140,
          to_x: canvasLeft + 370,
          to_y: canvasTop + 140,
        },
      ],
    });

    assert.match(actRes.snapshot.visibleText, /状态：收纳成功/);
    assert.match(actRes.snapshot.visibleText, /SSRF=BLOCKED_AS_EXPECTED/);
    assert.ok(
      actRes.snapshot.recentConsoleErrors.some((e) => e.includes("[SSRF_GUARD_BLOCKED]")),
      "Expected SSRF guard log entry when page attempted fetch to 127.0.0.1:18790",
    );

    // 4. CAPTCHA detection (must flag antiBotGateDetected without attempting to solve)
    const captchaSnap = await session.openUrl(captchaUrl, 200);
    assert.equal(captchaSnap.antiBotGateDetected, true);
    assert.match(session.formatSnapshotForAgent(captchaSnap), /安全阻断告警/);

    // 5. Close cleans up screenshot workdir
    await session.close();
    assert.equal(fs.existsSync(shotDir), false);

    // 6. BrowserTaskManager automatic screenshot staging even when worker omits [SCREENSHOT_PATH]
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const genDir = path.join(tmpDir, "generated");
    let capturedCallbackShot: string | undefined;
    let managerRef!: BrowserTaskManager;

    managerRef = new BrowserTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: path.join(tmpDir, "agent-home"),
      generatedRootDir: genDir,
      ipcPort: 18790,
      ipcSecret: "sec",
      getTargetModel: () => "gemini-3-flash",
      workerFactory: ({ scopeKey, procGen }) => ({
        procGen,
        getConversationId: () => "conv_bg_worker_auto_shot",
        runStep: async () => {
          const auth = managerRef.resolveTurnAuth(scopeKey, procGen, "conv_bg_worker_auto_shot");
          assert.ok(auth);
          // Block SSRF via executeWorkerBrowserTool
          const badRes = await managerRef.executeWorkerBrowserTool(auth, "browser_open", {
            url: "http://127.0.0.1:18790/health",
          });
          assert.equal(badRes.isError, true);
          // Inject fixture into session headlessBrowser by calling snapshot on about:blank -> valid 1280x800 PNG!
          const snapRes = await managerRef.executeWorkerBrowserTool(auth, "browser_snapshot", {
            screenshot: true,
          });
          assert.equal(snapRes.isError, false);
          assert.match(snapRes.text, /最新实况截图路径/);
          // Worker deliberately omits [SCREENSHOT_PATH: ...] to verify Priority-0 automatic staging!
          return {
            conversationId: "conv_bg_worker_auto_shot",
            responseText: "已完成试玩体验并确认画面正常！\n[GAME_STATUS: FINISHED]",
            durationMs: 120,
            timedOut: false,
          };
        },
        destroy: () => {},
      }),
    });

    const donePromise = new Promise<void>((resolve) => {
      managerRef.setStepCompletedHandler((payload) => {
        capturedCallbackShot = payload.stagedScreenshotPath;
        resolve();
      });
    });

    const startRes = managerRef.dispatchFromMainTurn(makeTurn(), {
      action: "start",
      game: "网页试玩测试",
      instruction: "打开并截一张实况图",
    });
    assert.equal(startRes.ok, true);
    await donePromise;
    assert.ok(
      capturedCallbackShot && fs.existsSync(capturedCallbackShot),
      "Expected automatic Priority-0 staging of headless browser screenshot",
    );
    const stagedMeta = probeLocalImageMetadata(capturedCallbackShot!);
    assert.equal(stagedMeta?.width, 1280);
    assert.equal(stagedMeta?.height, 800);
    await managerRef.shutdown();
  } finally {
    await session.close().catch(() => {});
    cleanupTmp(tmpDir);
  }
});
