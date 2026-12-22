import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager, scopeToSafeDir } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager, type LocalDrawRequest, type LocalDrawResult } from "../src/drawing/image-provider.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { HeavyTaskManager, type HeavyTaskCallbackPayload } from "../src/scheduler/heavy-task-manager.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

/** 构造合法的纯色 RGB PNG Buffer（无需外部依赖即可做最小夹具图） */
function makeSolidPng(width: number, height: number, r: number, g: number, b: number): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
      c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const typeBuf = Buffer.from(type, "ascii");
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowLen = 1 + width * 3;
  const raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++) {
    const rowOffset = y * rowLen;
    raw[rowOffset] = 0; // filter None
    for (let x = 0; x < width; x++) {
      const px = rowOffset + 1 + x * 3;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000001",
    turnId: "turn_gif_1",
    procGen: "pg_gif_1",
    conversationId: "conv_gif_12345678",
    isGroup: true,
    triggerMsgId: "9100007",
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

test("GIF synthesis pipeline: gen_* historical self-drawing reuse, save_only sprite-sheet draft mode, scoped extraReadRoots & agy heavy-worker GIF prioritization", async () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const rawPersona = fs.readFileSync(personaPath, "utf8");
  const fm = rawPersona.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const body = rawPersona.slice(fm[0].length).trim();
  assert.ok([...body].length < 2000, `persona body must stay < 2000 chars, got ${[...body].length}`);
  assert.equal((rawPersona.match(/呀/g) ?? []).length, 0);
  assert.ok(body.includes("save_only=true"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-gif-pipe-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const stickersDir = path.join(tmp, "stickers");
    const memRoot = path.join(tmp, "memory");

    const sentGroupMsgs: Array<{ gid: string; segments: OneBotSegment[] }> = [];
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    onebot.sendGroupSegments = async (gid: string, segments: OneBotSegment[]) => {
      sentGroupMsgs.push({ gid, segments });
      return { ok: true, messageId: `gmsg_${sentGroupMsgs.length}` };
    };

    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    const capturedDrawReqs: LocalDrawRequest[] = [];
    drawingMgr.hasEnabledGrokCliFallback = () => true;
    drawingMgr.runFallbackChain = async (req: LocalDrawRequest): Promise<LocalDrawResult> => {
      capturedDrawReqs.push(req);
      const scopeDir = path.join(drawingMgr.generatedRootDir, scopeToSafeDir(req.scopeKey));
      fs.mkdirSync(scopeDir, { recursive: true });
      const outPath = path.join(scopeDir, `grok_mock_${Date.now()}_${capturedDrawReqs.length}.png`);
      // 生成 64x64 的精灵图（后续由 Python 切成 2x2 共 4 帧 32x32 合成 GIF）
      fs.writeFileSync(outPath, makeSolidPng(64, 64, 255, 196, 64));
      return {
        ok: true,
        savedPath: outPath,
        provider: "grok_cli_direct",
        durationMs: 120,
      };
    };

    const scriptRunner = new ScriptSandboxRunner({
      rootDir: tmp,
      agentHomeDir: agentHome,
      stateDir,
    });
    const preToolGuard = new PreToolGuard(agentHome, drawingMgr);
    const gate4b = new Local4BGate(cfgMgr, stateDir);
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir,
      memoryRoot: memRoot,
      drawingMgr,
      scriptRunner,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, gate4b),
    });

    // 1. 模拟 5 分钟前刚画过一张静态小助手图 gen_1797924689241_7e22f14b 存入 generated_images
    const groupScope = "group:200000001";
    const otherGroupScope = "group:200000002";
    const scopeGenDir = path.join(drawingMgr.generatedRootDir, scopeToSafeDir(groupScope));
    const otherGenDir = path.join(drawingMgr.generatedRootDir, scopeToSafeDir(otherGroupScope));
    fs.mkdirSync(scopeGenDir, { recursive: true });
    fs.mkdirSync(otherGenDir, { recursive: true });

    const prevGenId = "gen_1797924689241_7e22f14b";
    const prevGenFile = path.join(scopeGenDir, "grok_cli_direct_anchor.png");
    fs.writeFileSync(prevGenFile, makeSolidPng(48, 48, 90, 180, 255));
    db.insertGeneratedImage({
      gen_id: prevGenId,
      scope_key: groupScope,
      sender_id: "100000001",
      provider: "grok_cli_direct",
      prompt: "cute neon mechanical dragon sitting on grass",
      file_path: prevGenFile,
      created_ms: Date.now() - 300_000,
    });

    const otherSecretFile = path.join(otherGenDir, "other_group_secret.png");
    fs.writeFileSync(otherSecretFile, makeSolidPng(16, 16, 200, 10, 10));

    // (a) 同会话 qq_prepare_media 可直接解析 gen_* 历史自绘图；跨群访问则严格拒绝
    const mainTurn = makeTurn({ scopeKey: groupScope });
    const prepSame = await router.dispatchToolCall(mainTurn, "qq_prepare_media", {
      media_id: prevGenId,
    });
    assert.equal(prepSame.isError, false, prepSame.text);
    const materializedGenPath = prepSame.text.split(/\r?\n/).pop()!.trim();
    assert.ok(fs.existsSync(materializedGenPath), `expected materialized path in: ${prepSame.text}`);
    assert.ok(prepSame.text.includes("48×48"));

    const otherTurn = makeTurn({ scopeKey: otherGroupScope, turnId: "turn_other_1" });
    const prepCross = await router.dispatchToolCall(otherTurn, "qq_prepare_media", {
      media_id: prevGenId,
    });
    assert.equal(prepCross.isError, true);
    assert.ok(prepCross.text.includes("未找到当前会话下的媒体编号"));

    // (b) PreToolGuard 允许 read_file 读取当前会话 data/generated/<scope>，严禁跨群读取
    assert.equal(
      preToolGuard.evaluate(
        mainTurn,
        { conversationId: mainTurn.conversationId, toolCall: { name: "read_file", args: { Path: prevGenFile } } },
        cfgMgr.snapshot.config,
      ).decision,
      "allow",
    );
    assert.equal(
      preToolGuard.evaluate(
        mainTurn,
        { conversationId: mainTurn.conversationId, toolCall: { name: "read_file", args: { Path: otherSecretFile } } },
        cfgMgr.snapshot.config,
      ).decision,
      "deny",
    );

    // 2. 启动真实 HeavyTaskManager（自定义 workerRunner 在分身上下文中跑完整 GIF 制作流水线）
    const completedPayloads: HeavyTaskCallbackPayload[] = [];
    let workerTurnObservation: {
      draftId: string;
      gifPath: string;
      crossScopeReadBlocked: boolean;
    } | null = null;

    const heavyTasks = new HeavyTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18799,
      ipcSecret: "gif_test_sec",
      getTargetModel: () => "gemini-4-neon-high",
      workerRunner: async (input) => {
        const bgTurn = heavyTasks.resolveTurnAuth(input.scopeKey, input.procGen, "conv_worker_gif_01");
        assert.ok(bgTurn, "heavy worker turnAuth should resolve");
        assert.equal(bgTurn.backend, "agy");
        assert.equal(bgTurn.isHeavyBackgroundWorker, true);
        assert.ok(bgTurn.background);

        // Step 1: 分身第一轮 Python 脚本：传入 gen_* 基准图，在 script_sandbox 生成参考拼图 ref_3x2.png
        const sbx1 = await router.dispatchToolCall(bgTurn, "sandbox_run_script", {
          language: "python",
          input_media_ids: [prevGenId],
          code: [
            "import json, os",
            "from PIL import Image",
            "files = json.loads(os.environ['INPUT_FILES_JSON'])",
            `im = Image.open(files[${JSON.stringify(prevGenId)}])`,
            "sheet = Image.new('RGB', (im.width * 2, im.height), (30, 40, 50))",
            "sheet.paste(im, (0, 0))",
            "sheet.paste(im, (im.width, 0))",
            "sheet.save('ref_sheet.png')",
            "print('REF_READY=' + os.path.abspath('ref_sheet.png'))",
          ].join("\n"),
        });
        assert.equal(sbx1.isError, false, sbx1.text);
        const mRef = sbx1.text.match(/REF_READY=(.+)/);
        assert.ok(mRef, `expected REF_READY in stdout, got: ${sbx1.text}`);
        const refSheetPath = mRef[1]!.trim();
        assert.ok(fs.existsSync(refSheetPath));

        // 跨群沙箱路径传给 reference_image_path 必须被拦截
        const crossDraw = await router.dispatchToolCall(bgTurn, "qq_draw_fallback", {
          prompt: "attempt cross-scope ref",
          reference_image_path: otherSecretFile,
          save_only: true,
        });
        assert.equal(crossDraw.isError, true);
        assert.ok(crossDraw.text.includes("安全沙箱拦截"));

        // Step 2: 调 qq_draw_fallback(save_only=true)，同时传 gen_* 和同会话 script_sandbox 拼图路径！
        // 验证：不发群消息、不推入分身待回送队列，返回 img_draft_xxx 与本地路径
        const sentBeforeDraft = sentGroupMsgs.length;
        const drawDraft = await router.dispatchToolCall(bgTurn, "qq_draw_fallback", {
          prompt: "2x2 sprite sheet of neon mechanical dragon blinking eyes, identical background",
          reference_media_id: prevGenId,
          reference_image_path: refSheetPath,
          save_only: true,
        });
        assert.equal(drawDraft.isError, false, drawDraft.text);
        assert.equal(sentGroupMsgs.length, sentBeforeDraft, "save_only=true must not send to QQ");
        const mDraftId = drawDraft.text.match(/媒体编号:\s*(img_draft_[a-zA-Z0-9_-]+)/);
        assert.ok(mDraftId, `expected img_draft_* id in: ${drawDraft.text}`);
        const draftId = mDraftId[1]!;

        // 额外模拟：哪怕分身曾经不小心调过一次不带 save_only 的生图（验证修复前报 '当前轮次已结束或被取消' 的 Bug 已彻底根除，且后续 .gif 会优先排第一）
        const accidentalStaticDraw = await router.dispatchToolCall(bgTurn, "qq_draw_fallback", {
          prompt: "static preview frame",
        });
        assert.equal(
          accidentalStaticDraw.isError,
          false,
          `agy heavy worker qq_draw_fallback must succeed without legacy codex guard: ${accidentalStaticDraw.text}`,
        );
        assert.ok(accidentalStaticDraw.text.includes("等待主会话回送"));
        assert.equal(sentGroupMsgs.length, sentBeforeDraft, "background draw must only capture, never direct-send");

        // Step 3: 分身第二轮 Python 脚本：
        // - 通过 input_media_ids 读取 img_draft_xxx 切 2x2 格合成 4 帧动态 GIF；
        // - 同时验证 extraReadRoots 允许直接读取上一步 script_sandbox 的 ref_sheet.png 与本群 generated 目录，但严格禁止读取其他群目录！
        const sbx2 = await router.dispatchToolCall(bgTurn, "sandbox_run_script", {
          language: "python",
          input_media_ids: [draftId],
          code: [
            "import json, os",
            "from PIL import Image, ImageDraw",
            "files = json.loads(os.environ['INPUT_FILES_JSON'])",
            `sprite = Image.open(files[${JSON.stringify(draftId)}]).convert('RGB')`,
            `prev_ref = Image.open(${JSON.stringify(refSheetPath)})`,
            `prev_gen = Image.open(${JSON.stringify(prevGenFile)})`,
            "cross_blocked = False",
            "try:",
            `    open(${JSON.stringify(otherSecretFile)}, 'rb').close()`,
            "except PermissionError:",
            "    cross_blocked = True",
            "w, h = sprite.width // 2, sprite.height // 2",
            "frames = []",
            "for idx, (gx, gy) in enumerate([(0, 0), (w, 0), (0, h), (w, h)]):",
            "    fr = sprite.crop((gx, gy, gx + w, gy + h)).copy()",
            "    d = ImageDraw.Draw(fr)",
            "    d.rectangle([4 + idx * 4, 10, 10 + idx * 4, 14 + idx], fill=(20, 30, 40))",
            "    frames.append(fr)",
            "frames[0].save('neon_dragon_blink.gif', save_all=True, append_images=frames[1:], duration=[130, 120, 120, 150], loop=0)",
            "print(f'GIF_READY={os.path.abspath(\"neon_dragon_blink.gif\")}|REF_W={prev_ref.width}|GEN_W={prev_gen.width}|CROSS_BLOCKED={cross_blocked}')",
          ].join("\n"),
        });
        assert.equal(sbx2.isError, false, sbx2.text);
        const mGif = sbx2.text.match(/GIF_READY=([^|\r\n]+)\|REF_W=(\d+)\|GEN_W=(\d+)\|CROSS_BLOCKED=(True|False)/);
        assert.ok(mGif, `unexpected sbx2 stdout: ${sbx2.text}`);
        const gifPath = mGif[1]!.trim();
        assert.equal(mGif[2], "96");
        assert.equal(mGif[3], "48");
        assert.equal(mGif[4], "True", "cross-scope generated dir must remain blocked inside Python sandbox");

        // Step 4: 分身对合成好的 .gif 调 qq_send_image 暂存回送
        const sendGif = await router.dispatchToolCall(bgTurn, "qq_send_image", {
          image_path: gifPath,
          caption: "小助手眨眼动图做好啦！",
        });
        assert.equal(sendGif.isError, false, sendGif.text);
        assert.ok(sendGif.text.includes("等待主会话回送"));

        workerTurnObservation = {
          draftId,
          gifPath,
          crossScopeReadBlocked: mGif[4] === "True",
        };

        return {
          conversationId: "conv_worker_gif_01",
          responseText: "已基于上一轮静态小助手图制作了 4 帧眨眼循环 GIF 动图，帧间隔对齐原图节奏。",
          durationMs: 480,
          timedOut: false,
        };
      },
    });
    qqMcp.setHeavyTaskManager(heavyTasks);
    heavyTasks.setTaskCompletedHandler((payload) => {
      completedPayloads.push(payload);
    });

    // 主会话派单（带 ack_text 一步完成接话 + 启动后台分身）
    const dispatchRes = await router.dispatchToolCall(mainTurn, "qq_dispatch_task", {
      task_brief: "参考原 GIF 眨眼节奏，把刚画的静态小助手做成同款循环动图",
      media_ids: [prevGenId],
      ack_text: "收到！我派小分身去后台画四格表情切帧做动图啦，做好马上喊你！",
    });
    assert.equal(dispatchRes.isError, false, dispatchRes.text);
    assert.equal(sentGroupMsgs.length, 1, "only the ack_text bubble should be sent before worker finishes");

    // 等待后台分身跑完触发回调
    const deadline = Date.now() + 15_000;
    while (completedPayloads.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(completedPayloads.length, 1);
    assert.ok(workerTurnObservation);
    assert.equal(workerTurnObservation.crossScopeReadBlocked, true);

    const done = completedPayloads[0]!;
    assert.equal(done.status, "completed");
    assert.equal(done.failedTools ?? undefined, undefined, "zero unresolved failed tools");
    assert.ok(done.stagedImagePaths.length >= 1, "stagedImagePaths should contain final GIF");

    // 关键校验：stagedImagePaths[0] 必须是最终合成的 .gif 动图（GIF89a 魔数），绝不是中间未切开的静态图！
    const primaryStaged = done.stagedImagePaths[0]!;
    assert.ok(primaryStaged.endsWith(".gif"), `primary staged image must be .gif, got ${primaryStaged}`);
    const gifBytes = fs.readFileSync(primaryStaged);
    assert.equal(gifBytes.subarray(0, 6).toString("ascii"), "GIF89a");

    // 验证参考图链路真实收到了 2 张参考图（gen_* 物化图 + script_sandbox 拼出的 ref_sheet.png）
    assert.ok(capturedDrawReqs.length >= 1);
    assert.equal(capturedDrawReqs[0]!.referenceImagePaths?.length, 2);

    // 主会话回调调 qq_send_image 将 .gif 正式发回群聊并归档为新的 gen_*
    const cbTurn = makeTurn({
      scopeKey: groupScope,
      turnId: "hvcb_gif_done",
      triggerMsgId: "9100007",
    });
    const finalSend = await router.dispatchToolCall(cbTurn, "qq_send_image", {
      image_path: primaryStaged,
      caption: "按照参照动图的眨眼节奏把我的动态版做好啦！",
    });
    assert.equal(finalSend.isError, false, finalSend.text);
    assert.equal(sentGroupMsgs.length, 2);
    await heavyTasks.shutdown();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
