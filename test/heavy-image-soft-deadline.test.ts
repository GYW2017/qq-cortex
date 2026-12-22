import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService, probeLocalImageMetadata } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import { HeavyTaskManager } from "../src/scheduler/heavy-task-manager.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

/** 构造带指定宽高的最小合法 PNG 文件头 Buffer */
function buildMockPngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

/** 构造带指定宽高的最小合法 JPEG SOF0 文件头 Buffer */
function buildMockJpegBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(24);
  buf[0] = 0xff;
  buf[1] = 0xd8;
  buf[2] = 0xff;
  buf[3] = 0xc0;
  buf.writeUInt16BE(11, 4);
  buf[6] = 8;
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3;
  return buf;
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000002",
    turnId: "turn_img_opt_1",
    procGen: "pg_img_opt_1",
    conversationId: "conv_img_opt_1234",
    isGroup: true,
    triggerMsgId: "-9100009",
    triggerSenderId: "100000104",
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

test("1. probeLocalImageMetadata & qq_prepare_media surface image specs and warn main session against in-turn slicing on large images", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-img-spec-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const scopeMediaDir = path.join(agentHome, "media_cache", "group_200000002");
    fs.mkdirSync(scopeMediaDir, { recursive: true });

    const hdPngPath = path.join(scopeMediaDir, "img_hd_quiz.png");
    const smallJpgPath = path.join(scopeMediaDir, "img_small_thumb.jpg");
    fs.writeFileSync(hdPngPath, buildMockPngBuffer(2121, 1500));
    fs.writeFileSync(smallJpgPath, buildMockJpegBuffer(400, 300));

    const hdMeta = probeLocalImageMetadata(hdPngPath);
    assert.ok(hdMeta);
    assert.equal(hdMeta.width, 2121);
    assert.equal(hdMeta.height, 1500);
    assert.equal(hdMeta.format, "PNG");

    const smMeta = probeLocalImageMetadata(smallJpgPath);
    assert.ok(smMeta);
    assert.equal(smMeta.width, 400);
    assert.equal(smMeta.height, 300);
    assert.equal(smMeta.format, "JPEG");

    db.upsertMediaItem({
      media_id: "img_hd_quiz",
      scope_key: "group:200000002",
      kind: "image",
      md5: "aaa111",
      file_ref: "hd.png",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: 33,
      duration_sec: 0,
      local_path: hdPngPath,
      created_ms: Date.now(),
    });
    db.upsertMediaItem({
      media_id: "img_small_thumb",
      scope_key: "group:200000002",
      kind: "image",
      md5: "bbb222",
      file_ref: "sm.jpg",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: 24,
      duration_sec: 0,
      local_path: smallJpgPath,
      created_ms: Date.now(),
    });

    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
      drawingMgr: new DrawingManager(tmp, { allowLegacySeed: false }),
    });

    // (a) 主会话打开 2121×1500 高清图 -> 返回图片规格 + 强提示若需切图必须派 qq_dispatch_task 分身
    const mainHdRes = await qqMcp.prepareMedia(makeTurn(), { media_id: "img_hd_quiz" });
    assert.equal(mainHdRes.ok, true);
    assert.ok(mainHdRes.text.includes("[图片规格: 2121×1500"));
    assert.ok(mainHdRes.text.includes("【高清大图/长图防卡死提示】"));
    assert.ok(mainHdRes.text.includes("qq_dispatch_task"));

    // (b) 后台重活分身打开同一张 2121×1500 高清图 -> 返回图片规格，但不会误导分身再去调 qq_dispatch_task
    const bgHdRes = await qqMcp.prepareMedia(
      makeTurn({ isHeavyBackgroundWorker: true }),
      { media_id: "img_hd_quiz" },
    );
    assert.equal(bgHdRes.ok, true);
    assert.ok(bgHdRes.text.includes("[图片规格: 2121×1500"));
    assert.ok(!bgHdRes.text.includes("【高清大图/长图防卡死提示】"));

    // (c) 主会话打开 400×300 普通小图 -> 返回图片规格，不弹大图分身警告
    const mainSmRes = await qqMcp.prepareMedia(makeTurn(), { media_id: "img_small_thumb" });
    assert.equal(mainSmRes.ok, true);
    assert.ok(mainSmRes.text.includes("[图片规格: 400×300"));
    assert.ok(!mainSmRes.text.includes("【高清大图/长图防卡死提示】"));
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. HeavyTaskManager soft-deadline warning, hard step convergence block, and TurnQueue timed_out callback anti-reslice lock", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-soft-dl-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const memRoot = path.join(tmp, "memory");
    const scopeMediaDir = path.join(agentHome, "media_cache", "group_200000002");
    fs.mkdirSync(scopeMediaDir, { recursive: true });
    const dummyImgPath = path.join(scopeMediaDir, "crop_test.jpg");
    fs.writeFileSync(dummyImgPath, buildMockJpegBuffer(800, 600));
    db.upsertMediaItem({
      media_id: "img_crop_test",
      scope_key: "group:200000002",
      kind: "image",
      md5: "ccc333",
      file_ref: "crop_test.jpg",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: 24,
      duration_sec: 0,
      local_path: dummyImgPath,
      created_ms: Date.now(),
    });

    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: memRoot,
      drawingMgr,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });
    const guard = new PreToolGuard(agentHome);

    const pendingRuns: Array<{ procGen: string; scopeKey: string; finish: () => void }> = [];
    const heavyTasks = new HeavyTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18790,
      ipcSecret: "sec_test",
      getTargetModel: () => "gemini-4-neon-high",
      softWarnSteps: 2,
      hardConvergeSteps: 3,
      workerRunner: (input) =>
        new Promise((resolve) => {
          pendingRuns.push({
            procGen: input.procGen,
            scopeKey: input.scopeKey,
            finish: () =>
              resolve({
                conversationId: "conv_hv_worker",
                responseText: "阶段性认出 GPT、Claude、Grok、DeepSeek 与 IBM DeepBlue！",
                durationMs: 420_000,
                timedOut: true,
              }),
          });
        }),
    });
    qqMcp.setHeavyTaskManager(heavyTasks);

    // 验证生成的 heavy-worker agent.md 包含 JPEG quality=88 网格切图规范
    const workerMdPath = path.join(agentHome, ".agents", "agents", "heavy-worker", "agent.md");
    const workerMd = fs.readFileSync(workerMdPath, "utf8");
    assert.ok(workerMd.includes(".jpg"));
    assert.ok(workerMd.includes("quality=88"));

    const disp = await router.dispatchToolCall(
      makeTurn({ triggerSenderId: cfgMgr.snapshot.config.bot.owner_qq }),
      "qq_dispatch_task",
      { task_brief: "切图精读雅典学院考题", media_ids: ["img_crop_test"] },
    );
    assert.equal(disp.isError, false, disp.text);
    const run = pendingRuns[0]!;
    const bgAuth = heavyTasks.resolveTurnAuth(run.scopeKey, run.procGen);
    assert.ok(bgAuth);

    // 第 1 步 (< softWarnSteps=2)：无收卷提醒
    const step1 = await router.dispatchToolCall(bgAuth, "qq_prepare_media", { media_id: "img_crop_test" });
    assert.equal(step1.isError, false);
    assert.ok(!step1.text.includes("【系统收卷倒计时提醒】"));

    // 第 2 步 (== softWarnSteps=2)：正常返回结果，但自动附加【系统收卷倒计时提醒】
    const step2 = await router.dispatchToolCall(bgAuth, "memory_search", { query: "雅典学院" });
    assert.equal(step2.isError, false);
    assert.ok(step2.text.includes("【系统收卷倒计时提醒】"));

    // 第 3 步：再调一次只读工具推到 toolStepCount=3 (== hardConvergeSteps=3)
    const step3 = await router.dispatchToolCall(bgAuth, "memory_search", { query: "DeepBlue" });
    assert.equal(step3.isError, false);
    assert.equal(heavyTasks.listPublicTasks()[0]!.toolStepCount, 3);

    // 到达 hardConvergeSteps=3 后：
    // (a) 试图开启新一轮切图或外部搜索（PreToolGuard & MCP Router 双重拦截）-> 触发【后台分身收卷保护】！
    const preSearchBlock = guard.evaluate(
      bgAuth,
      { toolCall: { name: "search_web", args: { query: "AI School of Athens" } } },
      cfgMgr.snapshot.config,
    );
    assert.equal(preSearchBlock.decision, "deny");
    assert.ok(preSearchBlock.reason?.includes("【后台分身收卷保护】"));

    const mcpScriptBlock = await router.dispatchToolCall(bgAuth, "sandbox_run_script", {
      language: "python",
      code: "print(1)",
    });
    assert.equal(mcpScriptBlock.isError, true);
    assert.ok(mcpScriptBlock.text.includes("【后台分身收卷保护】"));

    // (b) 但读取手头刚切好的最后一张图片 (read_file) 在 +4 步缓冲期内仍放行，避免最后一张切片白切
    const readAllow = guard.evaluate(
      bgAuth,
      { toolCall: { name: "read_file", args: { Path: dummyImgPath } } },
      cfgMgr.snapshot.config,
    );
    assert.equal(readAllow.decision, "allow");

    // 验证第 4 项优化：当分身以 timed_out 状态回调主会话时，主会话收到防重切铁律，且硬件级锁死本回调轮次的 sandbox_run_script！
    let callbackPromptSeen = "";
    let callbackScriptResText = "";
    const mockDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(_sk: string, promptText: string, turnAuth: ActiveTurnAuth): Promise<TurnExecutionResult> {
        callbackPromptSeen = promptText;
        const attemptScript = await router.dispatchToolCall(turnAuth, "sandbox_run_script", {
          language: "python",
          code: "print('try reslice in callback')",
        });
        callbackScriptResText = attemptScript.text;
        return {
          conversationId: "conv_main_cb",
          monologueText: "ok",
          lastStepContextTokens: 1500,
          cumulativeInputTokens: 1500,
          durationMs: 12,
          timedOut: false,
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        return {} as T;
      },
      async invalidateScopeConversation(): Promise<void> {},
      async pollQuota(): Promise<QuotaStatus | null> {
        return null;
      },
      getCurrentQuota(): QuotaStatus | null {
        return null;
      },
      onConfigOrPersonaUpdated(): void {},
      async shutdown(): Promise<void> {},
    };

    const turnQueue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: mockDriver,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, stateDir),
      memoryRoot: memRoot,
    });
    heavyTasks.setTaskCompletedHandler((cb) => turnQueue.enqueueHeavyTaskCallback(cb));

    run.finish();
    await new Promise((r) => setTimeout(r, 80));

    assert.ok(callbackPromptSeen.includes("【分身超时/异常回调铁律】"));
    assert.ok(callbackPromptSeen.includes("阶段性认出 GPT、Claude"));
    assert.ok(callbackScriptResText.includes("本轮脚本沙箱调用次数已达上限"));

    await heavyTasks.shutdown();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
