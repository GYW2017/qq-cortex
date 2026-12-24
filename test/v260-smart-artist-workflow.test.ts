import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { buildDraftInspectionBoard, normalizeFocusRegions } from "../src/drawing/draft-qa-board.ts";
import { detectValidImageBufferExt, DrawingManager } from "../src/drawing/image-provider.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import {
  evaluateSmartDrawPolicy,
  PreToolGuard,
  type ActiveTurnAuth,
} from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import type { OneBotClient, OneBotSegment } from "../src/qq/onebot-client.ts";
import {
  HeavyTaskManager,
  type HeavyTaskCallbackPayload,
} from "../src/scheduler/heavy-task-manager.ts";

function makeSolidRgbaPng(width: number, height: number, r: number, g: number, b: number): Buffer {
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
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const t = Buffer.from(type, "ascii");
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const p = rowOff + 1 + x * 4;
      raw[p] = (r + x) & 0xff;
      raw[p + 1] = (g + y) & 0xff;
      raw[p + 2] = b & 0xff;
      raw[p + 3] = 255;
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

function setupTempWorkspace(prefix: string): {
  tmp: string;
  cfgMgr: ConfigManager;
  agentHomeDir: string;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(tmp, "config", "persona");
  const agentHomeDir = path.join(tmp, "agent-home");
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(agentHomeDir, { recursive: true });

  const repoRoot = path.resolve(import.meta.dirname, "..");
  fs.copyFileSync(
    path.join(repoRoot, "config", "config.example.toml"),
    path.join(tmp, "config", "config.example.toml"),
  );
  fs.copyFileSync(
    path.join(repoRoot, "config", "persona", "agent.example.md"),
    path.join(cfgDir, "agent.example.md"),
  );
  fs.copyFileSync(
    path.join(repoRoot, "config", "persona", "attention_rules.example.md"),
    path.join(cfgDir, "attention_rules.example.md"),
  );

  const cfgMgr = new ConfigManager(tmp, { preferExample: true, skipAgentMirrorSync: true });
  return { tmp, cfgMgr, agentHomeDir };
}

function makeTurn(overrides?: Partial<ActiveTurnAuth>): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000001",
    turnId: "turn_v260_1",
    procGen: "pg_v260_1",
    conversationId: "conv_v260_0001",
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

test("v2.6.0-1: Smart draw complexity & difficulty-tiered escalation classifier preserves Grok for simple draws while escalating multi-ref, asymmetric, text & rework tasks", () => {
  // 1. Simple text-to-image or single-ref simple style draw -> stays on Grok first
  const simple0 = evaluateSmartDrawPolicy({
    text: "帮我画一只在海边喝椰汁的可爱小柴犬",
    imageRefCount: 0,
  });
  assert.equal(simple0.shouldEscalateBuiltin, false);
  assert.equal(simple0.isComplexDraw, false);

  const simple1 = evaluateSmartDrawPolicy({
    text: "给这只小猫戴上一顶红色圣诞帽",
    imageRefCount: 1,
  });
  assert.equal(simple1.shouldEscalateBuiltin, false);

  // 2. Multi-reference heterogeneous fusion (>= 2 refs + draw intent) -> escalates to Nano Banana
  const multiRef = evaluateSmartDrawPolicy({
    text: "参考图1的雪地构图，把图2和图3两只角色画在一起",
    imageRefCount: 3,
  });
  assert.equal(multiRef.shouldEscalateBuiltin, true);
  assert.ok(multiRef.reasons.some((r) => r.startsWith("multi_ref")));

  // 3. Asymmetric anatomy / exact in-image digits (1 broken horn + 502 glue, or left normal vs right diamond pupils)
  const horn502 = evaluateSmartDrawPolicy({
    text: "画一张这只龙用502胶水粘住断掉的一只角的图，另一只白角完好",
    imageRefCount: 1,
  });
  assert.equal(horn502.shouldEscalateBuiltin, true);
  assert.ok(horn502.reasons.includes("precision_asymmetric_or_text"));

  const twoWolves = evaluateSmartDrawPolicy({
    text: "左边那只狼是普通圆瞳，只有右边那只狼眼睛是菱形发光瞳",
    imageRefCount: 1,
  });
  assert.equal(twoWolves.shouldEscalateBuiltin, true);

  // 4. Rework / correction feedback -> escalates & flags isRework
  const rework = evaluateSmartDrawPolicy({
    text: "左右画反了，角怎么贴到脑门上了，帮我重画一下",
    imageRefCount: 1,
  });
  assert.equal(rework.shouldEscalateBuiltin, true);
  assert.equal(rework.isRework, true);

  // 5. Inheriting prior Nano Banana generated image on follow-up edit
  const inheritGen = evaluateSmartDrawPolicy({
    text: "把背景光影稍微调暖一点画出来",
    imageRefCount: 1,
    referencedBuiltinGen: true,
  });
  assert.equal(inheritGen.shouldEscalateBuiltin, true);
  assert.ok(inheritGen.reasons.includes("inherit_referenced_builtin_gen"));
});

test("v2.6.0-2: Anti-blind-send auto-draft + qq_inspect_draft_image 2.5x Zoom-Crop QA board + read_file unlock lifecycle", async () => {
  const { tmp, cfgMgr, agentHomeDir } = setupTempWorkspace("cortex-v260-qa-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const refPng = makeSolidRgbaPng(320, 320, 40, 120, 220);
    const grokDraftPng = makeSolidRgbaPng(400, 300, 210, 90, 160);
    const grokBinStub = path.join(tmp, "fake-grok.exe");
    fs.writeFileSync(grokBinStub, "stub");

    const drawingMgr = new DrawingManager(tmp, {
      allowLegacySeed: false,
      getPythonBin: () => cfgMgr.snapshot.config.script_sandbox.python_bin,
      grokCliRunner: async () => grokDraftPng,
    });
    drawingMgr.saveFallbacksFromWebUi([
      {
        id: "grok_cli_direct",
        name: "Grok CLI",
        enabled: true,
        protocol: "grok_cli",
        baseUrl: grokBinStub,
        model: "grok-4.7-build-fast",
        supportsEdit: true,
      },
    ]);

    const sentGroupSegments: OneBotSegment[][] = [];
    const fakeOneBot = {
      sendGroupSegments: async (_gid: string, segs: OneBotSegment[]) => {
        sentGroupSegments.push(segs);
        return { ok: true, messageId: `msg_${sentGroupSegments.length}` };
      },
      sendPrivateSegments: async () => ({ ok: true, messageId: "p_1" }),
    } as unknown as OneBotClient;

    const stateDir = path.join(tmp, "state");
    const memRoot = path.join(tmp, "memory");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir,
    });
    const gate4b = new Local4BGate(cfgMgr, stateDir);
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot: fakeOneBot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: memRoot,
      drawingMgr,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, gate4b),
    });
    const guard = new PreToolGuard(agentHomeDir, drawingMgr);

    // Seed a reference character sheet in media_cache
    const scopeCacheDir = path.join(agentHomeDir, "media_cache", "group_200000001");
    fs.mkdirSync(scopeCacheDir, { recursive: true });
    const refPath = path.join(scopeCacheDir, "img_ref_dragon.png");
    fs.writeFileSync(refPath, refPng);
    db.upsertMediaItem({
      media_id: "img_ref_dragon",
      scope_key: "group:200000001",
      kind: "image",
      md5: "refmd5",
      file_ref: "",
      file_name: "img_ref_dragon.png",
      file_hash: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: refPng.length,
      duration_sec: 0,
      local_path: refPath,
      source_msg_id: "99001",
      source_forward_id: "",
      created_ms: Date.now(),
    });

    const turn = makeTurn();

    // 1. Calling qq_draw_fallback WITHOUT save_only on a precision asymmetric/502 draw MUST NOT blind-send!
    const drawRes = await router.dispatchToolCall(turn, "qq_draw_fallback", {
      prompt:
        "viewer's left intact matte white horn on skull crown, viewer's right broken neon horn glued with a bottle reading exact text \"502\"",
      reference_media_id: "img_ref_dragon",
      caption: "修角图画好啦",
    });
    assert.equal(drawRes.isError, false, drawRes.text);
    assert.equal(sentGroupSegments.length, 0, "Auto-draft guard must prevent blind-sending to QQ");
    assert.ok(drawRes.text.includes("防盲发保护"), drawRes.text);
    assert.equal(
      turn.unlockedBuiltinFallback,
      true,
      "After 1 Grok draft, Nano Banana must be auto-unlocked for potential QA retry",
    );

    const mDraftId = drawRes.text.match(/媒体编号:\s*(img_draft_[a-zA-Z0-9_-]+)/);
    const mDraftPath = drawRes.text.match(/本地路径:\s*(.+)/);
    assert.ok(mDraftId && mDraftPath, drawRes.text);
    const draftId = mDraftId[1]!.trim();
    const draftPath = mDraftPath[1]!.trim();

    // 2. Attempting to send the uninspected auto-draft directly is blocked until visual QA!
    const prematureSend = await router.dispatchToolCall(turn, "qq_send_image", {
      image_path: draftPath,
      caption: "看都没看直接发",
    });
    assert.equal(prematureSend.isError, true);
    assert.ok(prematureSend.text.includes("防盲发质检拦截"), prematureSend.text);
    assert.equal(sentGroupSegments.length, 0);

    // 3. Generate the 2.5x Zoom-Crop + Reference Side-by-Side QA board
    const qaRes = await router.dispatchToolCall(turn, "qq_inspect_draft_image", {
      draft_image: draftId,
      focus_regions: ["head_crown", "hands_prop", "胶水瓶文字:0.30,0.45,0.70,0.82"],
    });
    assert.equal(qaRes.isError, false, qaRes.text);
    assert.ok(qaRes.text.includes("已附带左侧 REF 原设定图"), qaRes.text);
    const mBoardPath = qaRes.text.match(/质检板路径[^:]*:\s*(.+)/);
    assert.ok(mBoardPath, qaRes.text);
    const boardPath = mBoardPath[1]!.trim();
    assert.ok(fs.existsSync(boardPath), "QA board JPEG must exist on disk");
    assert.equal(detectValidImageBufferExt(fs.readFileSync(boardPath)), "jpg");

    // 4. Accidentally trying to send qa_board_*.jpg itself to QQ is blocked
    const sendBoardAttempt = await router.dispatchToolCall(turn, "qq_send_image", {
      image_path: boardPath,
    });
    assert.equal(sendBoardAttempt.isError, true);
    assert.ok(sendBoardAttempt.text.includes("内部质检拼图"), sendBoardAttempt.text);
    assert.equal(sentGroupSegments.length, 0);

    // 5. Reading the QA board via PreToolGuard (read_file) clears the uninspected lock on the underlying draft!
    const readDecision = guard.evaluate(
      turn,
      {
        conversationId: turn.conversationId,
        toolCall: { name: "read_file", args: { Path: boardPath } },
      },
      cfgMgr.snapshot.config,
    );
    assert.equal(readDecision.decision, "allow", readDecision.reason);

    // 6. Now sending the verified draft succeeds and preserves real Grok provider attribution!
    const verifiedSend = await router.dispatchToolCall(turn, "qq_send_image", {
      image_path: draftPath,
      caption: "放大验货过关，发群啦！",
    });
    assert.equal(verifiedSend.isError, false, verifiedSend.text);
    assert.equal(sentGroupSegments.length, 1);
    const latestGen = db.getLatestGeneratedImageInScope("group:200000001");
    assert.ok(latestGen);
    assert.equal(latestGen.provider, "fallback:grok_cli_direct(grok-4.7-build-fast)");
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.6.0-3: HeavyTaskManager auto-inherits Nano Banana on rework of prior builtin gen_* and stages only newest refined draft over rejected drafts & guides", async () => {
  const { tmp, cfgMgr, agentHomeDir } = setupTempWorkspace("cortex-v260-heavy-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const fakeBrainRoot = path.join(tmp, "fake_brain");
    const draft1RejectedBytes = makeSolidRgbaPng(120, 120, 220, 30, 30);
    const draft2RefinedBytes = makeSolidRgbaPng(120, 120, 30, 220, 100);
    const visualGuideBytes = makeSolidRgbaPng(120, 120, 100, 100, 100);

    // Record a prior generated image from Nano Banana ("agy_builtin") in this group
    const prevGenFile = path.join(tmp, "prev_banana.png");
    fs.writeFileSync(prevGenFile, draft1RejectedBytes);
    db.insertGeneratedImage({
      gen_id: "gen_prev_banana_01",
      scope_key: "group:200000001",
      sender_id: "100000001",
      provider: "agy_builtin",
      prompt: "initial crown horns draw",
      file_path: prevGenFile,
      created_ms: Date.now() - 120_000,
    });

    const callbacks: HeavyTaskCallbackPayload[] = [];
    let observedPrompt = "";
    let observedUnlocked = false;
    let observedRework = false;

    let mgr!: HeavyTaskManager;
    mgr = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir,
      generatedRootDir: path.join(tmp, "data", "generated"),
      extraBrainRoot: fakeBrainRoot,
      ipcPort: 18790,
      ipcSecret: "test_secret",
      getTargetModel: () => "gemini-4-neon-high",
      groupDispatchCooldownMs: 0,
      workerRunner: async (input) => {
        observedPrompt = input.promptText;
        const convId = "conv_v260_rework_worker";
        const auth = mgr.resolveTurnAuth(input.scopeKey, input.procGen, convId);
        observedUnlocked = Boolean(auth?.unlockedBuiltinFallback);
        observedRework = Boolean(auth?.isDrawReworkTurn);

        // Simulate worker creating Draft 1 (rejected), Visual Guide, QA board, and Draft 2 (final refined) in brain dir
        const convDir = path.join(fakeBrainRoot, convId);
        fs.mkdirSync(convDir, { recursive: true });
        const now = Date.now();

        const p1 = path.join(convDir, "aaa_first_attempt.png");
        fs.writeFileSync(p1, draft1RejectedBytes);
        fs.utimesSync(p1, (now - 1000) / 1000, (now - 1000) / 1000);

        const pGuide = path.join(convDir, "visual_guide_horn.png");
        fs.writeFileSync(pGuide, visualGuideBytes);
        fs.utimesSync(pGuide, (now + 500) / 1000, (now + 500) / 1000);

        const pQa = path.join(convDir, "qa_board_12345.png");
        fs.writeFileSync(pQa, visualGuideBytes);
        fs.utimesSync(pQa, (now + 1000) / 1000, (now + 1000) / 1000);

        const p2 = path.join(convDir, "zzz_second_refined.png");
        fs.writeFileSync(p2, draft2RefinedBytes);
        fs.utimesSync(p2, (now + 1500) / 1000, (now + 1500) / 1000);

        return {
          conversationId: convId,
          responseText: "已通过 Pillow 空间定位垫图 + 大香蕉精修完成返工。",
          durationMs: 18_000,
          timedOut: false,
        };
      },
    });
    mgr.setTaskCompletedHandler((p) => callbacks.push(p));

    // Notice: caller did NOT pass prefer_builtin_draw and did NOT mention "大香蕉"!
    const disp = mgr.dispatchFromMainTurn(makeTurn(), {
      task_brief: "上一张两只角左右反了，断角应该在画面右侧，请修正重画",
      media_ids: ["img_orig_sheet", "gen_prev_banana_01"],
    });
    assert.equal(disp.ok, true, disp.text);

    while (callbacks.length < 1) {
      await new Promise((r) => setTimeout(r, 15));
    }

    assert.equal(observedUnlocked, true, "Rework task referencing builtin gen_* must auto-inherit Nano Banana");
    assert.equal(observedRework, true, "Rework flag must be set");
    assert.ok(observedPrompt.includes("本任务已直接解锁内置 generate_image（大香蕉接口）"), observedPrompt);
    assert.ok(observedPrompt.includes("返工纠偏重点警示"), observedPrompt);

    const cb = callbacks[0]!;
    assert.equal(cb.stagedImagePaths.length, 1, "Fallback staging must pick only the single newest refined output");
    const stagedBytes = fs.readFileSync(cb.stagedImagePaths[0]!);
    assert.equal(
      stagedBytes.equals(draft2RefinedBytes),
      true,
      "Staged image must be the newest refined draft (p2), NOT older rejected draft (p1) or visual_guide/qa_board",
    );
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.6.0-4: normalizeFocusRegions & buildDraftInspectionBoard handle presets and percentage coordinates cleanly", async () => {
  const regs = normalizeFocusRegions(["horns", "眼神特写:20,12,80,50", { label: "瓶身文字", box: [0.3, 0.4, 0.7, 0.85] }]);
  assert.equal(regs.length, 3);
  assert.equal(regs[0]!.id, "#1");
  assert.deepEqual(regs[1]!.box, [0.2, 0.12, 0.8, 0.5]);
  assert.equal(regs[2]!.label, "瓶身文字");

  const { tmp, cfgMgr } = setupTempWorkspace("cortex-v260-board-");
  try {
    const draftFile = path.join(tmp, "draft.png");
    fs.writeFileSync(draftFile, makeSolidRgbaPng(640, 480, 80, 140, 200));
    const outRes = await buildDraftInspectionBoard({
      draftPath: draftFile,
      focusRegions: regs,
      outputDir: path.join(tmp, "out"),
      pythonBin: cfgMgr.snapshot.config.script_sandbox.python_bin,
    });
    assert.equal(outRes.ok, true, outRes.error);
    assert.equal(outRes.draftWidth, 640);
    assert.equal(outRes.draftHeight, 480);
    assert.equal(outRes.hasReference, false);
    assert.ok(outRes.boardPath && fs.existsSync(outRes.boardPath));
  } finally {
    cleanupTmp(tmp);
  }
});
