import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  detectValidImageBufferExt,
  DrawingManager,
} from "../src/drawing/image-provider.ts";
import type { AgentDriver } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { callCodexTool } from "../src/mcp/codex-tools.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { filterPersonMarkdownForScope } from "../src/memory/person-doc.ts";
import {
  buildGifMotionContactSheet,
  fitImageBufferForQqUpload,
  resolveFfmpegBinary,
  sampleGifMotionIndices,
} from "../src/qq/gif-motion-sheet.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import {
  OneBotClient,
  stripSignedAttachmentUrls,
} from "../src/qq/onebot-client.ts";
import { QqMusicService } from "../src/qq/qq-music.ts";
import {
  isSealedEnvelopeText,
  openSealedEnvelopeString,
  sealStringForMachine,
} from "../src/security/machine-seal.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function setupTempWorkspace(prefix: string, patchToml?: (raw: string, tmp: string) => string): {
  tmp: string;
  cfgMgr: ConfigManager;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "diary"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "private"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "review_pending"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "agent-home"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "data", "state"), { recursive: true });

  let rawToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
  if (patchToml) rawToml = patchToml(rawToml, tmp);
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
  return { tmp, cfgMgr };
}

function cleanupTmp(tmp: string): void {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000001",
    isGroup: true,
    turnId: `t_${crypto.randomBytes(4).toString("hex")}`,
    procGen: "gen_v220",
    conversationId: "conv_v220",
    triggeredByHumanAt: true,
    triggerMsgId: "92001",
    triggerSenderId: "100000103",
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

/** Synthesize a valid uncompressed RGBA PNG of given dimensions for oversized-image tests */
function makeUncompressedRgbaPng(width: number, height: number): Buffer {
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
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const rowStride = 1 + width * 4;
  const raw = Buffer.allocUnsafe(rowStride * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowStride;
    raw[base] = 0; // filter none
    for (let x = 0; x < width; x++) {
      const p = base + 1 + x * 4;
      raw[p] = (x * 17 + y * 31) & 0xff;
      raw[p + 1] = (x * 43 + y * 13) & 0xff;
      raw[p + 2] = (x * 7 + y * 59) & 0xff;
      raw[p + 3] = 220;
    }
  }
  const idat = zlib.deflateSync(raw, { level: 0 });
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", idat),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

test("1. Inbound rkey/auth_token signed CDN link sanitization & 4B Gate focus target message selection", async () => {
  // (a) Signed CDN URLs stripped, public URLs preserved
  const dirtyText =
    "快看合并转发里的图 https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&rkey=CAQSKAB6_secret123 和开源地址 https://github.com/GYW2017/qq-cortex";
  const cleaned = stripSignedAttachmentUrls(dirtyText);
  assert.ok(!cleaned.includes("CAQSKAB6_secret123") && !cleaned.includes("rkey="));
  assert.ok(cleaned.includes("〔签名附件链接已脱敏〕"));
  assert.ok(cleaned.includes("https://github.com/GYW2017/qq-cortex"));

  // (b) 4B Gate focus=1 pins the real technical question in a noisy 3-message batch instead of trailing chatter
  const mockLlama = http.createServer((_req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Connection", "close");
    res.end(
      JSON.stringify({
        content: JSON.stringify({
          action: "wake",
          confidence: 0.92,
          reason: "回应第1条技术提问",
          summary: "询问 SQLite WAL 并发读性能",
          focus: 1,
        }),
      }),
    );
  });
  await new Promise<void>((r) => mockLlama.listen(0, "127.0.0.1", () => r()));
  const llamaPort = (mockLlama.address() as { port: number }).port;

  let tmp = "";
  let db: RuntimeDB | undefined;
  let queue: TurnQueue | undefined;

  try {
    const ws = setupTempWorkspace("qq-cortex-v220-focus-", (raw) =>
      raw
        .replace("http://127.0.0.1:18791", `http://127.0.0.1:${llamaPort}`)
        .replace("cold_aggregate_ms = 15000", "cold_aggregate_ms = 1000"),
    );
    tmp = ws.tmp;
    db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));

    let capturedPrompt = "";
    let capturedTurnAuth: ActiveTurnAuth | undefined;
    const fakeDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      executeTurn: async (_scope, prompt, auth) => {
        capturedPrompt = prompt;
        capturedTurnAuth = auth;
        return {
          conversationId: "conv_focus",
          monologueText: "",
          lastStepContextTokens: 800,
          cumulativeInputTokens: 800,
          durationMs: 5,
          timedOut: false,
        };
      },
      runOneShotJson: async <T>() => ({}) as T,
      invalidateScopeConversation: async () => {},
      onConfigOrPersonaUpdated: () => {},
      pollQuota: async () => null,
      getCurrentQuota: () => null,
      shutdown: async () => {},
    };

    const gate4b = new Local4BGate(ws.cfgMgr, path.join(tmp, "data", "state"));
    queue = new TurnQueue({
      configMgr: ws.cfgMgr,
      db,
      driver: fakeDriver,
      hardGuard: new HardGuard(),
      gate4b,
      memoryRoot: path.join(tmp, "memory"),
    });

    const baseTs = Date.now();
    // #1: Tech question from user 100000301
    queue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "msg_question_1",
      senderId: "100000301",
      senderName: "提问群友",
      rawText: "请问 Node 24 自带 sqlite 开启 WAL 后支持多读单写吗？",
      renderedText: "请问 Node 24 自带 sqlite 开启 WAL 后支持多读单写吗？",
      mentionsSelf: false,
      mentionedUserIds: [],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: baseTs,
    });
    // #2 & #3: Unrelated trailing chatter from other users
    queue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "msg_noise_2",
      senderId: "100000302",
      senderName: "夜宵党",
      rawText: "今晚点烧烤还是炸鸡",
      renderedText: "今晚点烧烤还是炸鸡",
      mentionsSelf: false,
      mentionedUserIds: [],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: baseTs + 5,
    });
    queue.handleInbound({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "msg_noise_3",
      senderId: "100000303",
      senderName: "复读机",
      rawText: "哈哈哈 +1",
      renderedText: "哈哈哈 +1",
      mentionsSelf: false,
      mentionedUserIds: [],
      replyToMsgId: "",
      replyToSenderId: "",
      mediaIds: [],
      tsMs: baseTs + 10,
    });

    const deadline = Date.now() + 2500;
    while (!capturedTurnAuth && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.ok(capturedTurnAuth, "Expected P3 batch to wake via mock 4B gate");
    assert.equal(capturedTurnAuth.triggerMsgId, "msg_question_1");
    assert.equal(capturedTurnAuth.triggerSenderId, "100000301");
    assert.ok(capturedPrompt.includes("msg_id=msg_question_1"));
    assert.ok(capturedPrompt.includes("[门控焦点消息定位]"));
  } finally {
    queue?.stop();
    mockLlama.closeAllConnections?.();
    await new Promise<void>((r) => mockLlama.close(() => r()));
    db?.close();
    if (tmp) cleanupTmp(tmp);
  }
});

test("2. GIF 4-frame 2x2 pipe motion contact sheet & >5MiB outbound PNG auto-fit", async () => {
  assert.deepEqual(sampleGifMotionIndices(51), [0, 17, 33, 50]);
  assert.deepEqual(sampleGifMotionIndices(3), [0, 1, 2]);
  assert.deepEqual(sampleGifMotionIndices(1), []);

  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v220-gif-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const hasLocalCfg = fs.existsSync(path.join(PROJECT_ROOT, "config", "config.toml"));
    const hostCfgMgr = new ConfigManager(PROJECT_ROOT, {
      preferExample: !hasLocalCfg,
      skipAgentMirrorSync: true,
    });
    const probeResolver = new MediaResolver({
      configMgr: hostCfgMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const ffmpegBin = probeResolver.resolveFfmpegExecutable() ?? resolveFfmpegBinary();
    if (!ffmpegBin) return;

    // (a) Generate a 4-frame animated GIF via ffmpeg and verify 2x2 motion sheet in Agy & Codex modes
    const gifPath = path.join(tmp, "sample_4frame.gif");
    const genGif = spawnSync(
      ffmpegBin,
      [
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=96x96:r=4:d=1",
        "-frames:v",
        "4",
        gifPath,
      ],
      { timeout: 8000, windowsHide: true },
    );
    assert.equal(genGif.status, 0);

    const sheetOut = path.join(tmp, "sheet_2x2.png");
    const builtSheet = await buildGifMotionContactSheet(
      gifPath,
      sheetOut,
      {
        width: 96,
        height: 96,
        frameCount: 4,
      },
      { ffmpegBin },
    );
    assert.equal(builtSheet, sheetOut);
    assert.equal(detectValidImageBufferExt(fs.readFileSync(sheetOut)), "png");

    // Wire into MediaResolver + QqMcpService for both Agy and Codex
    const agentHome = path.join(tmp, "agent-home");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      ffmpegBin,
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, path.join(tmp, "data", "state"))),
    });

    const gifBytes = fs.readFileSync(gifPath);
    const reg = mediaResolver.registerInboundMedia("group:200000001", {
      kind: "image",
      md5: crypto.createHash("md5").update(gifBytes).digest("hex"),
    });
    const scopedGif = path.join(mediaResolver.getScopeCacheDir("group:200000001"), `${reg.mediaId}.gif`);
    fs.writeFileSync(scopedGif, gifBytes);
    db.updateMediaLocalPath(reg.mediaId, "group:200000001", scopedGif);

    const agyRes = await qqMcp.prepareMedia(makeTurn({ backend: "agy" }), { media_id: reg.mediaId });
    assert.equal(agyRes.ok, true);
    assert.ok(agyRes.text.includes("四帧起承转合动作拼图"));

    const codexRes = await callCodexTool(
      router,
      makeTurn({ backend: "codex" }),
      "qq_prepare_media",
      { media_id: reg.mediaId },
      agentHome,
    );
    assert.equal(codexRes.isError, false, codexRes.text);
    assert.equal(codexRes.images?.length, 2, "Codex should receive both GIF and 2x2 motion sheet");

    // (b) Oversized > 5MiB RGBA PNG shrinks automatically under 5MiB while staying a valid image
    const bigPng = makeUncompressedRgbaPng(1200, 1200); // ~5.76 MiB uncompressed IDAT
    assert.ok(bigPng.length > 5 * 1024 * 1024, `Expected >5MiB PNG, got ${bigPng.length}`);
    const fitted = await fitImageBufferForQqUpload(bigPng, 5 * 1024 * 1024, { ffmpegBin });
    assert.ok(fitted.length < 5 * 1024 * 1024, `Expected fitted <5MiB, got ${fitted.length}`);
    assert.ok(["png", "jpg"].includes(detectValidImageBufferExt(fitted) ?? ""));
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("3. OS-level secret sealing (Windows DPAPI & AES-256-GCM) and seamless legacy plaintext auto-migration", () => {
  const { tmp } = setupTempWorkspace("qq-cortex-v220-seal-");
  try {
    // (a) AES-256-GCM cross-platform deterministic seal/unseal & purpose binding
    const keyDir = path.join(tmp, "unix_key_store");
    const dummyXaiSuffix = crypto
      .createHash("sha256")
      .update("unit-test-dummy-fixture:v220-seal-xai")
      .digest("hex")
      .slice(0, 28);
    const sampleSecret = JSON.stringify({ token: ["xai", dummyXaiSuffix].join("-") });
    const env = sealStringForMachine(sampleSecret, "unit-test-purpose", {
      forceScheme: "aes-256-gcm",
      unixKeyDir: keyDir,
    });
    assert.equal(env.scheme, "aes-256-gcm");
    assert.ok(!env.sealed.includes(dummyXaiSuffix));
    assert.equal(
      openSealedEnvelopeString(env, "unit-test-purpose", { unixKeyDir: keyDir }),
      sampleSecret,
    );
    assert.throws(() =>
      openSealedEnvelopeString(env, "wrong-purpose", { unixKeyDir: keyDir }),
    );

    // (b) Native machine sealing (Windows DPAPI on win32, AES-256-GCM on POSIX) + seamless legacy plaintext upgrade!
    const fallbacksPath = path.join(tmp, "data", "state", "drawing_fallbacks.secret.json");
    const legacyApiKey = [
      "sk",
      crypto
        .createHash("sha256")
        .update("unit-test-dummy-fixture:v220-legacy-upgrade")
        .digest("hex")
        .slice(0, 32),
    ].join("-");
    fs.writeFileSync(
      fallbacksPath,
      JSON.stringify({
        version: 1,
        entries: [
          {
            id: "fb_legacy_1",
            name: "测试备用通道",
            enabled: true,
            protocol: "openai_images",
            baseUrl: "https://api.example.invalid/v1",
            apiKey: legacyApiKey,
            model: "gpt-image-1",
            size: "1024x1024",
            supportsEdit: true,
            timeoutSec: 60,
          },
        ],
      }),
      "utf8",
    );

    // First read via DrawingManager must read the legacy key AND automatically seal the file on disk!
    const mgr1 = new DrawingManager(tmp, { fallbacksSecretPath: fallbacksPath, allowLegacySeed: false });
    const pub1 = mgr1.getPublicFallbacks();
    assert.equal(pub1.length, 1);
    assert.equal(pub1[0]!.hasApiKey, true);

    const diskAfterMigrate = fs.readFileSync(fallbacksPath, "utf8");
    assert.equal(isSealedEnvelopeText(diskAfterMigrate), true, "Plaintext secret file must be upgraded to sealed envelope");
    assert.ok(!diskAfterMigrate.includes("LegacyPlainKeyToUpgrade"), "Zero plaintext API key must remain on disk!");

    // Second fresh instance reads from the sealed ciphertext seamlessly
    const mgr2 = new DrawingManager(tmp, { fallbacksSecretPath: fallbacksPath, allowLegacySeed: false });
    assert.equal(mgr2.getPublicFallbacks()[0]!.maskedApiKey, pub1[0]!.maskedApiKey);

    // Same for QqMusicService cookie file
    const music = new QqMusicService(path.join(tmp, "data", "state"));
    const savedCookie = music.saveCookie("uin=o100000123; qm_keyst=Q_H_L_SyntheticMusicSession991122");
    assert.equal(savedCookie.ok, true);
    const cookieOnDisk = fs.readFileSync(path.join(tmp, "data", "state", "qqmusic_cookie.secret"), "utf8");
    assert.equal(isSealedEnvelopeText(cookieOnDisk), true);
    assert.ok(!cookieOnDisk.includes("SyntheticMusicSession991122"));
    assert.equal(music.getCookieStatus().hasMusicKey, true);
  } finally {
    cleanupTmp(tmp);
  }
});

test("4. Person card verbatim utterance evidence check, 7-day recent-topic auto-decay, and recall memory rollback", async () => {
  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v220-profile-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const memRoot = path.join(tmp, "memory");

  try {
    // Seed 4 undistilled messages: 2 from Speaker A (100000401), 2 from Speaker B (100000402); Speaker C (100000403) never spoke!
    const seedMsgs = [
      { id: "m_a1", sender: "100000401", name: "甲", text: "我平时主力写 Zig 和嵌入式裸机驱动，这周末准备焊一块新键盘" },
      { id: "m_b1", sender: "100000402", name: "乙", text: "哈哈哈我只会写一点前端 CSS 动画" },
      { id: "m_a2", sender: "100000401", name: "甲", text: "键盘PCB今晚刚到顺丰驿站" },
      { id: "m_b2", sender: "100000402", name: "乙", text: "回头拍个成品图看看" },
    ];
    seedMsgs.forEach((m, idx) => {
      db.insertMessage({
        scope_key: "group:200000001",
        platform_msg_id: m.id,
        sender_id: m.sender,
        sender_name: m.name,
        is_bot: 0,
        is_self: 0,
        raw_text: m.text,
        rendered_text: m.text,
        media_json: "[]",
        ts_ms: 1_785_000_000_000 + idx * 1000,
      });
    });

    const sess = {
      scope_key: "group:200000001",
      conversation_id: "conv_p",
      model_id: "gemini-4-neon-high",
      persona_hash: cfgMgr.snapshot.personaHash,
      last_context_tokens: 130_000,
      cumulative_input_tokens: 140_000,
      last_active_ms: Date.now() - 5000,
      last_sleep_ms: 0,
    };
    db.upsertScopeSession(sess);

    const fakeDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      executeTurn: async () => ({
        conversationId: "c",
        monologueText: "",
        lastStepContextTokens: 0,
        cumulativeInputTokens: 0,
        durationMs: 1,
        timedOut: false,
      }),
      runOneShotJson: async <T>() =>
        ({
          group_working_note: "群友们聊了客制化键盘焊接与前端动画。",
          people_updates: [
            {
              // Valid: Speaker A quoted verbatim from m_a1!
              qq: "100000401",
              display_name: "甲",
              basic_impression: "主力写 Zig 与嵌入式裸机驱动。",
              group_note: "热衷嵌入式与客制化机械键盘制作。",
              recent_topic: "周末准备焊接新到的客制化键盘 PCB",
              evidence_excerpt: "主力写 Zig 和嵌入式裸机驱动，这周末准备焊一块新键盘",
            },
            {
              // Invalid (misattributed!): quotes Speaker A's Zig statement onto Speaker B!
              qq: "100000402",
              display_name: "乙",
              basic_impression: "嵌入式大神",
              group_note: "主力写 Zig 驱动",
              evidence_excerpt: "主力写 Zig 和嵌入式裸机驱动",
            },
            {
              // Invalid (gossip/non-speaker!): Speaker C never spoke in this batch!
              qq: "100000403",
              display_name: "丙",
              group_note: "听说也很擅长写驱动",
              evidence_excerpt: "写驱动",
            },
          ],
          diary_entry: "",
        }) as unknown as T,
      invalidateScopeConversation: async () => {},
      scheduleScopeRotation: async () => "rotated_idle",
      onConfigOrPersonaUpdated: () => {},
      pollQuota: async () => null,
      getCurrentQuota: () => null,
      shutdown: async () => {},
    };

    const sleepRunner = new SleepRunner({
      configMgr: cfgMgr,
      db,
      driver: fakeDriver,
      memoryRoot: memRoot,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const ok = await sleepRunner.distillSingleScope(sess);
    assert.equal(ok, true);

    // Speaker A committed with msg:m_a1 anchor!
    const personAPath = path.join(memRoot, "public", "people", "100000401.md");
    assert.equal(fs.existsSync(personAPath), true);
    const personARaw = fs.readFileSync(personAPath, "utf8");
    assert.ok(personARaw.includes("msg:m_a1"));
    assert.ok(personARaw.includes("焊接新到的客制化键盘"));

    // Speaker B (misattributed quote) & Speaker C (non-speaker) were blocked from polluting public/people/!
    assert.equal(fs.existsSync(path.join(memRoot, "public", "people", "100000402.md")), false);
    assert.equal(fs.existsSync(path.join(memRoot, "public", "people", "100000403.md")), false);

    // (b) 7-day auto-decay hides >7d recent topic while keeping today's topic and stable traits
    fs.appendFileSync(personAPath, "\n- [近期 2025-01-01 | msg:old_1] 去年元旦准备去滑雪\n", "utf8");
    const visibleToday = filterPersonMarkdownForScope(
      fs.readFileSync(personAPath, "utf8"),
      "group:200000001",
    );
    assert.ok(visibleToday.includes("客制化机械键盘制作"), "Permanent trait must remain");
    assert.ok(visibleToday.includes("焊接新到的客制化键盘"), "Fresh <7d topic must remain");
    assert.ok(!visibleToday.includes("去年元旦准备去滑雪"), "Expired >7d recent topic must auto-decay!");

    // (c) Message Recall on m_a1 rolls back the msg:m_a1 memory line AND purges FTS5 search index!
    const memoryMcp = new MemoryMcpService(memRoot, "100000001");
    const turn = makeTurn();
    assert.ok(memoryMcp.searchMemory(turn, "焊接新到的客制化键盘").text.includes("100000401.md"));

    const queue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: fakeDriver,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, path.join(tmp, "data", "state")),
      memoryRoot: memRoot,
    });
    await queue.handleRecall({
      scopeKey: "group:200000001",
      isGroup: true,
      groupId: "200000001",
      platformMsgId: "m_a1",
      userId: "100000401",
      operatorId: "100000401",
    });
    queue.stop();

    const afterRecallRaw = fs.readFileSync(personAPath, "utf8");
    assert.ok(!afterRecallRaw.includes("msg:m_a1") && !afterRecallRaw.includes("焊接新到的客制化键盘"));
    const searchAfterRecall = memoryMcp.searchMemory(turn, "焊接新到的客制化键盘");
    assert.ok(searchAfterRecall.text.startsWith("未在当前会话可见记忆中检索到"));
    memoryMcp.close();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
