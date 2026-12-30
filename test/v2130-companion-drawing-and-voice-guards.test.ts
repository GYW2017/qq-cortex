import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  DrawingManager,
  probeImageBufferDimensions,
  verifyImageStreamCompleteness,
} from "../src/drawing/image-provider.ts";
import {
  auditReferenceImageInputs,
  fetchAndSanitizePublicReferenceImage,
  validatePublicReferenceImageUrl,
} from "../src/drawing/public-reference-image.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { PreToolGuard, type ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import {
  analyzePcm16AudioSignal,
  encodePcm16LeToWav,
  MAX_VOICE_PCM_BYTES,
  normalizeAndValidateSilkPackets,
  transcribeLocalVoiceBytes,
  validateAndExtractPcm16Wav,
} from "../src/qq/voice-transcriber.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import {
  HeavyTaskManager,
  type HeavyTaskCallbackPayload,
} from "../src/scheduler/heavy-task-manager.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore transient Windows handle */
  }
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function buildValidPng(
  width: number,
  height: number,
  opts?: { textMeta?: string; rgb?: [number, number, number] },
): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const [r, g, b] = opts?.rgb ?? [64, 150, 230];
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowBytes;
    raw[base] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const p = base + 1 + x * 3;
      raw[p] = r;
      raw[p + 1] = g;
      raw[p + 2] = b;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 1 });
  const chunks: Buffer[] = [
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
  ];
  if (opts?.textMeta) {
    chunks.push(pngChunk("tEXt", Buffer.from(`Comment\0${opts.textMeta}`, "utf8")));
  }
  chunks.push(pngChunk("IDAT", idat));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(chunks);
}

function setupTempWorkspace(prefix: string): {
  tmp: string;
  cfgMgr: ConfigManager;
  agentHome: string;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const agentHome = path.join(tmp, "agent-home");
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "config.example.toml"),
    path.join(tmp, "config", "config.toml"),
  );
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
    path.join(tmp, "config", "persona", "agent.md"),
  );
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
    path.join(tmp, "config", "persona", "attention_rules.md"),
  );
  const cfgMgr = new ConfigManager(tmp, { skipAgentMirrorSync: true });
  return { tmp, cfgMgr, agentHome };
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000001",
    turnId: "turn_v2130_1",
    procGen: "pg_v2130_1",
    conversationId: "11111111-2222-3333-4444-555555555555",
    isGroup: true,
    triggerMsgId: "9501",
    triggerSenderId: "100000103",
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

test("v2.13.0-1: Public reference image fetcher blocks SSRF/credential leaks, re-encodes & strips metadata <=2048px, and stays worker-only (0 main-chat token bloat)", async () => {
  const { tmp, cfgMgr, agentHome } = setupTempWorkspace("qq-cortex-v2130-1-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));

  try {
    // 1. URL validation blocks non-public hosts, non-standard ports, signed query params & leaked secrets
    assert.throws(() => validatePublicReferenceImageUrl("http://127.0.0.1/a.png"), /本机|内网/);
    assert.throws(() => validatePublicReferenceImageUrl("https://intranet.local/a.png"), /局域网/);
    assert.throws(() => validatePublicReferenceImageUrl("https://cdn.example.com:8443/a.png"), /默认端口/);
    assert.throws(
      () => validatePublicReferenceImageUrl("https://cdn.example.com/a.png?rkey=secret123"),
      /敏感参数/,
    );
    const fakeKey = [
      "sk",
      "proj",
      crypto
        .createHash("sha256")
        .update("unit-test-dummy-fixture:v2130-url-guard")
        .digest("base64url")
        .replace(/[-_]/g, "B")
        .slice(0, 32),
    ].join("-");
    assert.throws(
      () => validatePublicReferenceImageUrl(`https://cdn.example.com/${fakeKey}.png`),
      /敏感密钥/,
    );
    assert.doesNotThrow(() =>
      validatePublicReferenceImageUrl("https://cdn.example.com/ref.png", {
        knownSecrets: ["INTERNAL_SNOW_SECRET_99"],
      }),
    );
    assert.throws(
      () =>
        validatePublicReferenceImageUrl("https://cdn.example.com/INTERNAL_SNOW_SECRET_99.png", {
          knownSecrets: ["INTERNAL_SNOW_SECRET_99"],
        }),
      /内部配置凭据/,
    );

    // 2. DNS rebinding to LAN IP is blocked even on a public-looking domain
    await assert.rejects(
      () =>
        fetchAndSanitizePublicReferenceImage({
          url: "https://evil-rebind.example.com/char.png",
          outputDir: path.join(tmp, "out"),
          hostLookup: async () => ["192.168.1.25"],
        }),
      /内网或保留 IP/,
    );

    // 3. Valid oversized PNG (2400x1200) with custom tEXt metadata chunk -> 302 redirect -> washed to <=2048px clean PNG without tEXt
    const bigMetaPng = buildValidPng(2400, 1200, {
      textMeta: "UNTRUSTED_EXIF_PROMPT_INJECTION_PAYLOAD",
    });
    assert.ok(bigMetaPng.includes(Buffer.from("UNTRUSTED_EXIF_PROMPT_INJECTION_PAYLOAD", "utf8")));

    const pinnedAddressesSeen: string[] = [];
    const washed = await fetchAndSanitizePublicReferenceImage({
      url: "https://wiki.example.com/redirect-char.png",
      outputDir: path.join(tmp, "washed_out"),
      pythonBin: cfgMgr.snapshot.config.script_sandbox.python_bin,
      hostLookup: async (host) => (host === "wiki.example.com" ? ["93.184.216.34"] : ["93.184.216.35"]),
      openFn: async (url, pinnedAddr) => {
        pinnedAddressesSeen.push(pinnedAddr);
        if (url.hostname === "wiki.example.com") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://img-cdn.example.net/character_sheet.png" },
          });
        }
        return new Response(new Uint8Array(bigMetaPng), {
          status: 200,
          headers: {
            "content-type": "image/png",
            "content-length": String(bigMetaPng.length),
          },
        });
      },
    });

    assert.deepEqual(pinnedAddressesSeen, ["93.184.216.34", "93.184.216.35"]);
    assert.ok(fs.existsSync(washed.localPath));
    assert.equal(washed.width, 2048);
    assert.equal(washed.height, 1024);
    const washedBuf = fs.readFileSync(washed.localPath);
    assert.equal(verifyImageStreamCompleteness(washedBuf, { strict: true }).ok, true);
    assert.equal(
      washedBuf.includes(Buffer.from("UNTRUSTED_EXIF_PROMPT_INJECTION_PAYLOAD", "utf8")),
      false,
      "Re-encoding wash must strip embedded metadata text chunks",
    );

    // 4. Worker-only MCP exposure: 0 schema bloat in main chat, available in hvpg_ heavy worker
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const scriptRunner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir: path.join(tmp, "state"),
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      scriptRunner,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
      publicRefImageFetcher: async (opts) => {
        fs.mkdirSync(opts.outputDir, { recursive: true });
        const dest = path.join(opts.outputDir, "webref_mock123456.png");
        const clean = buildValidPng(320, 320);
        fs.writeFileSync(dest, clean);
        return {
          localPath: dest,
          width: 320,
          height: 320,
          sizeBytes: clean.length,
          sourceFormat: "PNG",
          finalUrl: opts.url,
        };
      },
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, path.join(tmp, "state"))),
    });

    const mainTools = router.getTools("group:200000001").map((t) => t.name);
    const heavyTools = router.getHeavyWorkerTools("group:200000001").map((t) => t.name);
    assert.equal(mainTools.includes("qq_fetch_reference_image"), false);
    assert.equal(heavyTools.includes("qq_fetch_reference_image"), true);

    const mainDenied = await router.dispatchToolCall(makeTurn(), "qq_fetch_reference_image", {
      url: "https://img-cdn.example.net/character_sheet.png",
    });
    assert.equal(mainDenied.isError, true);
    assert.match(mainDenied.text, /仅对后台重活/);

    const heavyTurn = makeTurn({
      isHeavyBackgroundWorker: true,
      procGen: "hvpg_test_1234",
    });
    const heavyOk = await router.dispatchToolCall(heavyTurn, "qq_fetch_reference_image", {
      url: "https://img-cdn.example.net/character_sheet.png",
    });
    assert.equal(heavyOk.isError, false, heavyOk.text);
    assert.equal(heavyTurn.preparedReferencePaths?.length, 1);
    assert.match(heavyTurn.preparedReferencePaths![0]!, /webref_mock123456\.png$/);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.13.0-2: PreToolGuard blocks blind rework redraws without ImagePaths, and subagent transcript audit verifies actual ImagePaths passed", () => {
  const { tmp, cfgMgr, agentHome } = setupTempWorkspace("qq-cortex-v2130-2-");
  try {
    const drawingMgr = new DrawingManager(tmp, { allowLegacySeed: false });
    const guard = new PreToolGuard(agentHome, drawingMgr);
    const scopeCache = path.join(agentHome, "media_cache", "group_200000001");
    fs.mkdirSync(scopeCache, { recursive: true });
    const refA = path.join(scopeCache, "img_refA.png");
    const refB = path.join(scopeCache, "img_refB.png");
    fs.writeFileSync(refA, buildValidPng(64, 64));
    fs.writeFileSync(refB, buildValidPng(64, 64));

    const reworkTurn = makeTurn({
      isHeavyBackgroundWorker: true,
      isDrawReworkTurn: true,
      unlockedBuiltinFallback: true,
      preparedReferencePaths: [fs.realpathSync(refA), fs.realpathSync(refB)],
    });

    // 1. Rework turn omitting ImagePaths is denied before wasting Nano Banana quota
    const blindAttempt = guard.evaluate(
      reworkTurn,
      {
        toolCall: {
          name: "generate_image",
          args: { Prompt: "fix horn position on viewer's left" },
        },
      },
      cfgMgr.snapshot.config,
    );
    assert.equal(blindAttempt.decision, "deny");
    assert.match(blindAttempt.reason ?? "", /返工参考图漏传拦截/);

    // 2. Passing JSON-serialized ImagePaths string (Agy CLI serialization variant) is parsed & allowed
    const withRefsJsonStr = guard.evaluate(
      reworkTurn,
      {
        toolCall: {
          name: "generate_image",
          args: {
            Prompt: "fix horn position on viewer's left",
            ImagePaths: JSON.stringify([refA, refB]),
          },
        },
      },
      cfgMgr.snapshot.config,
    );
    assert.equal(withRefsJsonStr.decision, "allow", withRefsJsonStr.reason);
    assert.equal(reworkTurn.lastReferenceImagePaths?.length, 2);

    // 3. Nested image-generator subagent transcript.jsonl audit (passed vs missing)
    const fakeBrainRoot = path.join(tmp, "brain");
    const parentCid = "aaaaaaaa-1111-2222-3333-444444444444";
    const childPassCid = "bbbbbbbb-1111-2222-3333-444444444444";
    const childMissCid = "cccccccc-1111-2222-3333-444444444444";
    for (const cid of [parentCid, childPassCid, childMissCid]) {
      fs.mkdirSync(path.join(fakeBrainRoot, cid, ".system_generated", "logs"), { recursive: true });
    }

    fs.writeFileSync(
      path.join(fakeBrainRoot, parentCid, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        content: `Spawned image-generator conversationId=${childPassCid}`,
      }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(fakeBrainRoot, childPassCid, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        tool_calls: [
          {
            name: "generate_image",
            args: {
              Prompt: "draw character",
              ImagePaths: JSON.stringify([refA, refB]),
            },
          },
        ],
      }) + "\n",
      "utf8",
    );

    const passedAudit = auditReferenceImageInputs({
      expectedReferencePaths: [refA, refB],
      brainRoots: [fakeBrainRoot],
      conversationIds: [parentCid],
      sinceMs: Date.now() - 10_000,
    });
    assert.equal(passedAudit.status, "passed");
    assert.equal(passedAudit.matchedCount, 2);

    fs.writeFileSync(
      path.join(fakeBrainRoot, childMissCid, ".system_generated", "logs", "transcript.jsonl"),
      JSON.stringify({
        step_index: 1,
        tool_calls: [
          {
            name: "generate_image",
            args: {
              Prompt: "draw character from memory only",
              ImagePaths: "[]",
            },
          },
        ],
      }) + "\n",
      "utf8",
    );
    const missingAudit = auditReferenceImageInputs({
      expectedReferencePaths: [refA],
      brainRoots: [fakeBrainRoot],
      conversationIds: [childMissCid],
      sinceMs: Date.now() - 10_000,
    });
    assert.equal(missingAudit.status, "missing");
    assert.equal(missingAudit.matchedCount, 0);
  } finally {
    cleanupTmp(tmp);
  }
});

test("v2.13.0-3: Image tail-magic completeness guard rejects truncated PNG/JPEG/WEBP/GIF, and HeavyTaskManager prunes superseded gen_* drafts on rework", async () => {
  const { tmp, cfgMgr, agentHome } = setupTempWorkspace("qq-cortex-v2130-3-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));

  try {
    // 1. Tail-magic completeness checks
    const fullPng = buildValidPng(80, 60);
    assert.deepEqual(verifyImageStreamCompleteness(fullPng, { strict: true }), { ok: true, ext: "png" });
    assert.deepEqual(probeImageBufferDimensions(fullPng), { width: 80, height: 60, ext: "png" });

    // Truncated PNG (chopped 10 bytes before IEND)
    const truncatedPng = fullPng.subarray(0, fullPng.length - 10);
    const badPngRes = verifyImageStreamCompleteness(truncatedPng);
    assert.equal(badPngRes.ok, false);
    if (!badPngRes.ok) assert.match(badPngRes.reason, /IEND|截断/);

    // Complete JPEG vs truncated JPEG (with FF DA SOS entropy data missing trailing FF D9)
    const fullJpeg = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x20, 0x00, 0x30, 0x01, 0x01, 0x11, 0x00]),
      Buffer.from([0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00]),
      Buffer.alloc(160, 0x5a),
      Buffer.from([0xff, 0xd9]),
    ]);
    assert.deepEqual(verifyImageStreamCompleteness(fullJpeg, { strict: true }), { ok: true, ext: "jpg" });
    assert.deepEqual(probeImageBufferDimensions(fullJpeg), { width: 48, height: 32, ext: "jpg" });

    const truncatedJpeg = fullJpeg.subarray(0, fullJpeg.length - 2);
    const badJpegRes = verifyImageStreamCompleteness(truncatedJpeg);
    assert.equal(badJpegRes.ok, false);
    if (!badJpegRes.ok) assert.match(badJpegRes.reason, /0xFFD9/);

    // Truncated WebP (RIFF declares 500 bytes, actual 80 bytes)
    const truncatedWebp = Buffer.alloc(80);
    truncatedWebp.write("RIFF", 0, "ascii");
    truncatedWebp.writeUInt32LE(500, 4);
    truncatedWebp.write("WEBP", 8, "ascii");
    assert.equal(verifyImageStreamCompleteness(truncatedWebp).ok, false);

    // Truncated GIF (>128B missing 0x3B trailer)
    const fullGif = Buffer.concat([
      Buffer.from("GIF89a", "ascii"),
      Buffer.alloc(150, 0x22),
      Buffer.from([0x3b]),
    ]);
    assert.equal(verifyImageStreamCompleteness(fullGif, { strict: true }).ok, true);
    assert.equal(verifyImageStreamCompleteness(fullGif.subarray(0, fullGif.length - 1)).ok, false);

    // 2. qq_send_image blocks sending truncated PNG to QQ
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const scriptRunner = new ScriptSandboxRunner({
      rootDir: PROJECT_ROOT,
      agentHomeDir: agentHome,
      stateDir: path.join(tmp, "state"),
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      scriptRunner,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });
    const sbxDir = scriptRunner.getScopeSandboxRoot("group:200000001");
    fs.mkdirSync(sbxDir, { recursive: true });
    const brokenFile = path.join(sbxDir, "half_written.png");
    fs.writeFileSync(brokenFile, truncatedPng);
    const sendBroken = await qqMcp.sendGeneratedImage(makeTurn(), { image_path: brokenFile });
    assert.equal(sendBroken.ok, false);
    assert.match(sendBroken.text, /完整性校验失败/);

    // 3. HeavyTaskManager prunes superseded older gen_* drafts while preserving original img_* sheets
    db.insertGeneratedImage({
      gen_id: "gen_v1_old",
      scope_key: "group:200000001",
      sender_id: "100000103",
      provider: "agy_builtin",
      prompt: "first attempt",
      file_path: path.join(tmp, "v1.png"),
      created_ms: 1000,
    });
    db.insertGeneratedImage({
      gen_id: "gen_v2_latest",
      scope_key: "group:200000001",
      sender_id: "100000103",
      provider: "agy_builtin",
      prompt: "second attempt",
      file_path: path.join(tmp, "v2.png"),
      created_ms: 2000,
    });

    const fakeBrain = path.join(tmp, "heavy_brain");
    const promptsReceived: string[] = [];
    const callbacks: HeavyTaskCallbackPayload[] = [];
    const heavyMgr = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      generatedRootDir: path.join(tmp, "generated"),
      ipcPort: 18999,
      ipcSecret: "sec",
      getTargetModel: () => "gemini-4-neon-high",
      extraBrainRoot: fakeBrain,
      workerRunner: async (input) => {
        promptsReceived.push(input.promptText);
        // Write BOTH a truncated image (newer mtime!) and a valid complete PNG in brain/<cid>
        // stageTaskImages MUST skip the truncated PNG and stage the complete PNG!
        const cid = "dddddddd-1111-2222-3333-444444444444";
        input.onConversationId?.(cid);
        const convDir = path.join(fakeBrain, cid);
        fs.mkdirSync(convDir, { recursive: true });
        const validOut = path.join(convDir, "good_final.png");
        const corruptOut = path.join(convDir, "corrupt_newer.png");
        fs.writeFileSync(validOut, fullPng);
        fs.writeFileSync(corruptOut, truncatedPng);
        const nowSec = Date.now() / 1000;
        fs.utimesSync(validOut, nowSec, nowSec);
        fs.utimesSync(corruptOut, nowSec + 2, nowSec + 2);
        return {
          conversationId: cid,
          responseText: "已修正位置并完成质检",
          durationMs: 120,
          timedOut: false,
        };
      },
    });

    heavyMgr.setTaskCompletedHandler((payload) => callbacks.push(payload));

    const turnDisp = makeTurn();
    const val = heavyMgr.validateDispatchFromMainTurn(turnDisp, {
      task_brief: "角画偏了，按原设定图把角往左挪一点",
      media_ids: ["img_charA", "img_charB", "gen_v1_old", "gen_v2_latest"],
    });
    assert.equal(val.ok, true);
    const committed = heavyMgr.commitDispatchFromMainTurn(
      turnDisp,
      {
        task_brief: "角画偏了，按原设定图把角往左挪一点",
        media_ids: ["img_charA", "img_charB", "gen_v1_old", "gen_v2_latest"],
      },
      {
        brief: val.brief!,
        isOwner: Boolean(val.isOwner),
        senderQq: val.senderQq ?? "",
        resumedRecord: val.resumedRecord,
      },
    );
    assert.equal(committed.ok, true);

    await new Promise((r) => setTimeout(r, 80));
    assert.equal(promptsReceived.length, 1);
    assert.match(promptsReceived[0]!, /关联会话媒体\/文件 ID: img_charA, img_charB, gen_v2_latest/);
    assert.doesNotMatch(promptsReceived[0]!, /关联会话媒体\/文件 ID:[^\n]*gen_v1_old/);
    assert.match(promptsReceived[0]!, /连续改绘参考链自动精简[^\n]*gen_v1_old/);

    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0]!.stagedImagePaths.length, 1);
    const stagedBytes = fs.readFileSync(callbacks[0]!.stagedImagePaths[0]!);
    assert.equal(verifyImageStreamCompleteness(stagedBytes, { strict: true }).ok, true);

    // Resume with ONLY a newer gen_v3_newest -> must automatically inherit img_charA & img_charB while dropping gen_v2_latest!
    db.insertGeneratedImage({
      gen_id: "gen_v3_newest",
      scope_key: "group:200000001",
      sender_id: "100000103",
      provider: "agy_builtin",
      prompt: "third attempt",
      file_path: path.join(tmp, "v3.png"),
      created_ms: 3000,
    });
    const turnResume = makeTurn({ triggerMsgId: "9502" });
    const val2 = heavyMgr.validateDispatchFromMainTurn(turnResume, {
      task_brief: "再微调一下领口细节",
      resume_task_id: committed.taskId,
      media_ids: ["gen_v3_newest"],
    });
    assert.equal(val2.ok, true);
    heavyMgr.commitDispatchFromMainTurn(
      turnResume,
      {
        task_brief: "再微调一下领口细节",
        resume_task_id: committed.taskId,
        media_ids: ["gen_v3_newest"],
      },
      {
        brief: val2.brief!,
        isOwner: Boolean(val2.isOwner),
        senderQq: val2.senderQq ?? "",
        resumedRecord: val2.resumedRecord,
      },
    );
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(promptsReceived.length, 2);
    assert.match(promptsReceived[1]!, /关联会话媒体\/文件 ID: img_charA, img_charB, gen_v3_newest/);

    await heavyMgr.shutdown();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.13.0-4: QQ voice SILK packet pre-validation blocks corrupt/bomb streams and near-silence PCM16 peak (<=3/32768) emits anti-hallucination hint", async () => {
  const { tmp, cfgMgr, agentHome } = setupTempWorkspace("qq-cortex-v2130-4-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));

  try {
    // 1. Valid SILK_V3 without leading 0x02 + with 0xFFFF trailer -> normalized with leading 0x02
    const pkt1 = Buffer.alloc(2 + 12, 0x41);
    pkt1.writeUInt16LE(12, 0);
    const pkt2 = Buffer.alloc(2 + 10, 0x42);
    pkt2.writeUInt16LE(10, 0);
    const trailer = Buffer.from([0xff, 0xff]);
    const validSilk = Buffer.concat([Buffer.from("#!SILK_V3", "latin1"), pkt1, pkt2, trailer]);
    const normRes = normalizeAndValidateSilkPackets(validSilk);
    assert.equal(normRes.packetCount, 2);
    assert.equal(normRes.normalized[0], 0x02);

    // Truncated SILK packet -> rejected immediately
    const truncatedSilk = Buffer.concat([
      Buffer.from("\x02#!SILK_V3", "latin1"),
      Buffer.from([0x20, 0x00, 0x01, 0x02]), // declares 32 bytes, only 2 bytes left
    ]);
    assert.throws(() => normalizeAndValidateSilkPackets(truncatedSilk), /损坏|越界/);

    // Decompression bomb SILK (> 8 MiB decoded PCM from tiny 1-byte packets) -> rejected before WASM allocation!
    const maxPackets = Math.floor(MAX_VOICE_PCM_BYTES / 640);
    const bombParts: Buffer[] = [Buffer.from("\x02#!SILK_V3", "latin1")];
    const tinyPkt = Buffer.from([0x01, 0x00, 0xaa]); // 3 bytes in -> 640 bytes PCM out (213x amplification)
    for (let i = 0; i < maxPackets + 5; i++) {
      bombParts.push(tinyPkt);
    }
    const silkBomb = Buffer.concat(bombParts);
    assert.ok(silkBomb.length < 100 * 1024, "Compressed SILK bomb is < 100KB");
    assert.throws(() => normalizeAndValidateSilkPackets(silkBomb), /超过 8 MiB/);

    // 2. WAV metadata stripping + near-silence detection (PCM16 peak = 3 / 32768)
    const silentPcm = Buffer.alloc(16000 * 2); // 1.0s @ 16kHz
    silentPcm.writeInt16LE(2, 100);
    silentPcm.writeInt16LE(-3, 500);
    const baseWav = encodePcm16LeToWav(silentPcm, 16000);
    // Inject an extra non-audio JUNK chunk before data to verify clean rebuild strips it
    const junkChunk = Buffer.concat([
      Buffer.from("JUNK", "ascii"),
      Buffer.from([0x08, 0x00, 0x00, 0x00]),
      Buffer.from("METADATA", "ascii"),
    ]);
    const wavWithJunk = Buffer.concat([
      baseWav.subarray(0, 36),
      junkChunk,
      baseWav.subarray(36),
    ]);
    wavWithJunk.writeUInt32LE(wavWithJunk.length - 8, 4);

    const extracted = validateAndExtractPcm16Wav(wavWithJunk);
    assert.equal(extracted.pcmBytes.length, silentPcm.length);
    const sig = analyzePcm16AudioSignal(extracted.pcmBytes, extracted.sampleRate);
    assert.equal(sig.maxAbsPeak, 3);
    assert.equal(sig.isNearDigitalSilence, true);
    assert.equal(sig.durationSec, 1);

    // transcribeLocalVoiceBytes short-circuits near-silent WAV in <5ms even without voice worker installed!
    const outCleanWav = path.join(tmp, "cleaned_silent.wav");
    const trSilent = await transcribeLocalVoiceBytes(tmp, wavWithJunk, {
      decodeWavOutPath: outCleanWav,
    });
    assert.equal(trSilent.ok, true);
    assert.equal(trSilent.isNearSilence, true);
    assert.equal(trSilent.peakAmplitude, 3);
    assert.equal(fs.readFileSync(outCleanWav).includes(Buffer.from("METADATA", "ascii")), false);

    // 3. End-to-end qq_prepare_media surfaces anti-hallucination near-silence hint on silent voice message
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });

    const reg = mediaResolver.registerInboundMedia("group:200000001", {
      kind: "voice",
      md5: crypto.createHash("md5").update(outCleanWav).digest("hex"),
      fileRef: "silent_voice.wav",
    });
    const scopeCache = mediaResolver.getScopeCacheDir("group:200000001");
    fs.mkdirSync(scopeCache, { recursive: true });
    const cachedWavPath = path.join(scopeCache, `${reg.mediaId}.wav`);
    fs.copyFileSync(outCleanWav, cachedWavPath);
    db.updateMediaLocalPath(reg.mediaId, "group:200000001", cachedWavPath);

    const prepRes = await qqMcp.prepareMedia(makeTurn(), { media_id: reg.mediaId });
    assert.equal(prepRes.ok, true);
    assert.match(prepRes.text, /PCM16 最大振幅峰值仅 3\/32768/);
    assert.match(prepRes.text, /请勿猜测或脑补人声台词/);

    // Non-silent speech WAV (peak = 4200 / 32768) does NOT emit near-silence warning
    const speechPcm = Buffer.alloc(8000 * 2);
    speechPcm.writeInt16LE(4200, 200);
    const speechSig = analyzePcm16AudioSignal(speechPcm, 16000);
    assert.equal(speechSig.isNearDigitalSilence, false);
    assert.equal(speechSig.maxAbsPeak, 4200);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
