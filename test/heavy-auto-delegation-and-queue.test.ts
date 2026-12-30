import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { probeLocalImageMetadata, QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { HeavyTaskManager, type HeavyWorkerRunInput } from "../src/scheduler/heavy-task-manager.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

/** 构造合法的多帧最小 GIF89a 二进制（精确 nFrames 帧，可选填充注释块放大体积模拟 >2MB 大动图） */
function makeMultiFrameGif(nFrames: number, padCommentBytes = 0): Buffer {
  const parts: Buffer[] = [];
  // Header: GIF89a + 16x16 + GCT flag (2 colors: black & gold)
  parts.push(
    Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x39, 0x61, // GIF89a
      0x10, 0x00, 0x10, 0x00, // 16x16
      0x80, 0x00, 0x00, // GCT present, 2 entries
      0x10, 0x18, 0x20, // color 0
      0xff, 0xc8, 0x40, // color 1
    ]),
  );
  // Comment extension padding (255-byte sub-blocks) if requested
  let remainingPad = padCommentBytes;
  if (remainingPad > 0) {
    parts.push(Buffer.from([0x21, 0xfe]));
    while (remainingPad > 0) {
      const chunkLen = Math.min(255, remainingPad);
      const b = Buffer.alloc(1 + chunkLen, 0x41);
      b[0] = chunkLen;
      parts.push(b);
      remainingPad -= chunkLen;
    }
    parts.push(Buffer.from([0x00]));
  }
  // Minimal 1x1 LZW image frame (GCE + Image Descriptor + LZW minCode=2, 1-pixel data)
  const singleFrame = Buffer.from([
    0x21, 0xf9, 0x04, 0x00, 0x08, 0x00, 0x00, 0x00, // GCE 80ms
    0x2c, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, // 1x1 at (0,0)
    0x02, 0x02, 0x4c, 0x01, 0x00, // LZW 1px + terminator
  ]);
  for (let i = 0; i < nFrames; i++) {
    parts.push(singleFrame);
  }
  parts.push(Buffer.from([0x3b])); // Trailer
  return Buffer.concat(parts);
}

function makeTinyPng(): Buffer {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const t = Buffer.from(type, "ascii");
    const l = Buffer.alloc(4);
    l.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([l, t, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(16, 0);
  ihdr.writeUInt32BE(16, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((1 + 16 * 3) * 16, 0);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000001",
    turnId: "turn_auto_hv_1",
    procGen: "pg_auto_hv_1",
    conversationId: "conv_auto_hv_12345678",
    isGroup: true,
    triggerMsgId: "9100001",
    triggerSenderId: "100000103",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    hasHeavyTaskManager: true,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
    ...overrides,
  };
}

test("High-information auto-delegation & concurrent group subagent queue: multi-member queueing without main-turn fallback timeout, exact GIF frame count, PreToolGuard >=2MB GIF & >=3-image cap, foreground heavy script block, and final GIF export grace", async () => {
  const personaPath = path.join(PROJECT_ROOT, "config", "persona", "agent.example.md");
  const rawPersona = fs.readFileSync(personaPath, "utf8");
  const fm = rawPersona.match(/^---\r?\n[\s\S]*?\r?\n---\r?\n/);
  assert.ok(fm);
  const body = rawPersona.slice(fm[0].length).trim();
  assert.ok([...body].length < 2000, `persona body must stay < 2000 chars, got ${[...body].length}`);
  assert.equal((rawPersona.match(/呀/g) ?? []).length, 0);
  assert.ok(body.includes("严禁主会话硬啃"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-heavy-autodeleg-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const cfg = cfgMgr.snapshot.config;
    cfg.script_sandbox.access_mode = "all";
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
    onebot.expandForwardByMsgId = async () => ({
      ok: true,
      text:
        "【合并转发展开】\n" +
        "群友甲: 大家看这四张超长对比图 [图片(id=img_fwd_1)] [图片(id=img_fwd_2)] [图片(id=img_fwd_3)] [图片(id=img_fwd_4)]\n" +
        "详细评测正文：".repeat(220),
    });

    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    const scriptRunner = new ScriptSandboxRunner({ rootDir: tmp, agentHomeDir: agentHome, stateDir });
    const preToolGuard = new PreToolGuard(agentHome, drawingMgr);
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
      memoryMcp: new MemoryMcpService(memRoot, cfg.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    const activeWorkers: Array<{ input: HeavyWorkerRunInput; finish: (text: string) => void }> = [];
    const heavyTasks = new HeavyTaskManager({
      configMgr: cfgMgr,
      agentHomeDir: agentHome,
      generatedRootDir: drawingMgr.generatedRootDir,
      ipcPort: 18798,
      ipcSecret: "autodeleg_sec",
      getTargetModel: () => "gemini-4-neon-high",
      maxConcurrency: 1, // 设为 1 以严格验证第 2 位群友派单自动排进后台队列并在第 1 单结束后自动接力启动
      softWarnSteps: 2,
      hardConvergeSteps: 3,
      workerRunner: (input) =>
        new Promise((resolve) => {
          activeWorkers.push({
            input,
            finish: (text: string) =>
              resolve({
                conversationId: `conv_${input.taskId}`,
                responseText: text,
                durationMs: 200,
                timedOut: false,
              }),
          });
        }),
    });
    qqMcp.setHeavyTaskManager(heavyTasks);

    // 1. 验证 GIF 精确帧数探测与大体积多帧动图识别 (>2MB, 24帧)
    const cacheDir = mediaResolver.getScopeCacheDir("group:200000001");
    const regGif = mediaResolver.registerInboundMedia("group:200000001", {
      kind: "sticker",
      url: "https://example.com/big_dance.gif",
    });
    const bigGifPath = path.join(cacheDir, `${regGif.mediaId}.gif`);
    fs.writeFileSync(bigGifPath, makeMultiFrameGif(24, 2_200_000));
    db.upsertMediaItem({
      ...db.getMediaItem(regGif.mediaId, "group:200000001")!,
      local_path: bigGifPath,
      size_bytes: fs.statSync(bigGifPath).size,
    });

    const probed = probeLocalImageMetadata(bigGifPath);
    assert.ok(probed);
    assert.equal(probed.format, "GIF");
    assert.equal(probed.frameCount, 24);

    const turnUserB = makeTurn({
      turnId: "turn_nanachi",
      triggerMsgId: "9100001",
      triggerSenderId: "100000103",
    });
    const prepGif = await router.dispatchToolCall(turnUserB, "qq_prepare_media", {
      media_id: regGif.mediaId,
    });
    assert.equal(prepGif.isError, false);
    assert.ok(prepGif.text.includes("24帧"), prepGif.text);
    assert.ok(prepGif.text.includes("大体积多帧动图强制分流"), prepGif.text);

    // (a) 主会话试图直接用 read_file 硬读 >2MB 动图 -> PreToolGuard 立即拦截并引导派分身！
    const blockBigGifRead = preToolGuard.evaluate(
      turnUserB,
      { conversationId: turnUserB.conversationId, toolCall: { name: "read_file", args: { Path: bigGifPath } } },
      cfg,
    );
    assert.equal(blockBigGifRead.decision, "deny");
    assert.ok(blockBigGifRead.reason?.includes("大体积动图防卡死强制分流"));

    // (b) 主会话单轮连读普通小图：前 2 张放行，第 3 张自动拦截引导交分身避免多图硬啃超时
    const small1 = path.join(cacheDir, "s1.png");
    const small2 = path.join(cacheDir, "s2.png");
    const small3 = path.join(cacheDir, "s3.png");
    fs.writeFileSync(small1, makeTinyPng());
    fs.writeFileSync(small2, makeTinyPng());
    fs.writeFileSync(small3, makeTinyPng());
    assert.equal(
      preToolGuard.evaluate(turnUserB, { toolCall: { name: "read_file", args: { Path: small1 } } }, cfg).decision,
      "allow",
    );
    assert.equal(
      preToolGuard.evaluate(turnUserB, { toolCall: { name: "read_file", args: { Path: small2 } } }, cfg).decision,
      "allow",
    );
    const read3rd = preToolGuard.evaluate(
      turnUserB,
      { toolCall: { name: "read_file", args: { Path: small3 } } },
      cfg,
    );
    assert.equal(read3rd.decision, "deny");
    assert.ok(read3rd.reason?.includes("多图连读防超时强制分流"));

    // (c) 主会话试图在主线程直接调 sandbox_run_script 拆帧/合 GIF -> 0ms 拦截引导 qq_dispatch_task；而纯数值轻量计算仍正常秒跑！
    const blockFgGifScript = await router.dispatchToolCall(turnUserB, "sandbox_run_script", {
      language: "python",
      input_media_ids: [regGif.mediaId],
      code: "print('attempt slice in foreground')",
    });
    assert.equal(blockFgGifScript.isError, true);
    assert.ok(blockFgGifScript.text.includes("主会话防卡死强制分流"));

    const fastMathScript = await router.dispatchToolCall(turnUserB, "sandbox_run_script", {
      language: "javascript",
      code: "console.log('FAST_CALC=' + (1024 * 64));",
    });
    assert.equal(fastMathScript.isError, false, fastMathScript.text);
    assert.ok(fastMathScript.text.includes("FAST_CALC=65536"));

    // (d) 长合并转发 (>1600字 & >=3 张图) 自动附加大信息量分流提示与 media_ids
    const fwdRes = await router.dispatchToolCall(turnUserB, "qq_read_forward", { msg_id: "550011" });
    assert.equal(fwdRes.isError, false);
    assert.ok(fwdRes.text.includes("大信息量合并转发防超时分流提示"));
    assert.ok(fwdRes.text.includes("img_fwd_1"));

    // 2. 验证同群两位不同群友先后触发重活：不再因 perScopeCap=1 或同群冷却拒单，第 2 单平滑排进后台队列并自动接力！
    const turnUserA = makeTurn({
      turnId: "turn_hudamao",
      triggerMsgId: "-100000111",
      triggerSenderId: "100000110",
    });
    const disp1 = await router.dispatchToolCall(turnUserA, "qq_dispatch_task", {
      task_brief: "精修上一版动图的右眼眼线残影",
      ack_text: "收到！我派小分身去把眼线擦干净重压一版！",
    });
    assert.equal(disp1.isError, false, disp1.text);
    assert.equal(activeWorkers.length, 1, "Task 1 starts immediately");

    // 紧接着群友小夏派发第 2 个重活（此前会报 '本会话已有 1 个后台分身任务正在执行' 失败并导致主会话硬啃 90s 超时）
    const disp2 = await router.dispatchToolCall(turnUserB, "qq_dispatch_task", {
      task_brief: "拆解 24 帧参考动图并仿画小助手版 GIF",
      media_ids: [regGif.mediaId],
      ack_text: "收到！前一个小分身快忙完啦，你的动图任务已排进后台队列，马上接力开画！",
    });
    assert.equal(disp2.isError, false, `2nd group member heavy task must queue cleanly: ${disp2.text}`);
    assert.ok(disp2.text.includes("后台队列第 1 位"), disp2.text);
    assert.equal(sentGroupMsgs.length, 2, "Both users immediately received their quoted ack_text");

    // 3. 验证后台重活分身在画完草稿图并调 read_file 验图后（lastToolName='read_file'）踩到收卷线时，
    //    最后一步合成 GIF 的 sandbox_run_script 仍能幂等通过 PreToolGuard + MCP Router，且跑完 1 次收尾合成后防无限重切！
    const worker1 = activeWorkers[0]!;
    const bgAuth1 = heavyTasks.resolveTurnAuth(worker1.input.scopeKey, worker1.input.procGen, "conv_w1");
    assert.ok(bgAuth1);
    heavyTasks.noteToolProgress(worker1.input.procGen, "qq_prepare_media"); // step 1
    heavyTasks.noteToolProgress(worker1.input.procGen, "qq_draw_fallback"); // step 2 (hasGeneratedDraft=true)
    heavyTasks.noteToolProgress(worker1.input.procGen, "read_file"); // step 3 (== hardConvergeSteps=3, lastToolName='read_file'!)

    const graceCheckPre = preToolGuard.evaluate(
      bgAuth1,
      {
        conversationId: "conv_w1",
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "bot-agy", ToolName: "sandbox_run_script", Arguments: { language: "python", code: "print(1)" } },
        },
      },
      cfg,
    );
    assert.equal(
      graceCheckPre.decision,
      "allow",
      "PreToolGuard must allow final GIF synthesis sandbox_run_script even after an intermediate read_file draft inspection",
    );

    const graceExecMcp = await router.dispatchToolCall(bgAuth1, "sandbox_run_script", {
      language: "javascript",
      code: "console.log('FINAL_GIF_ASSEMBLED');",
    });
    assert.equal(
      graceExecMcp.isError,
      false,
      `MCP Router must idempotently allow and execute the final GIF assembly script: ${graceExecMcp.text}`,
    );
    assert.ok(graceExecMcp.text.includes("FINAL_GIF_ASSEMBLED"));

    // 跑完这 1 次草稿后收尾合成脚本（postDrawExportScripts=1）后，若试图再跑第 2 次脚本则正常触发收卷保护拦截
    const secondPostDrawScript = preToolGuard.evaluate(
      bgAuth1,
      {
        conversationId: "conv_w1",
        toolCall: {
          name: "call_mcp_tool",
          args: { ServerName: "bot-agy", ToolName: "sandbox_run_script", Arguments: { language: "python", code: "print(2)" } },
        },
      },
      cfg,
    );
    assert.equal(
      secondPostDrawScript.decision,
      "deny",
      "A second expansion script after the post-draw final export grace was consumed must be blocked",
    );

    // Worker 1 完工 -> 队列中的 Worker 2 立即自动接力启动！
    worker1.finish("眼线精修完成！");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(activeWorkers.length, 2, "Queued task 2 must automatically start as soon as task 1 finishes");
    activeWorkers[1]!.finish("小夏的小助手版动图也合成完成！");
    await new Promise((r) => setTimeout(r, 40));

    await heavyTasks.shutdown();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
