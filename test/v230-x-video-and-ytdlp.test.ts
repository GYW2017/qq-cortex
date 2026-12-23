import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { callCodexTool } from "../src/mcp/codex-tools.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import {
  CardInspector,
  pickBestXVideoVariant,
  resolveYtDlpCommand,
  stripTrackingUrlParams,
} from "../src/qq/card-inspector.ts";
import { resolveFfmpegBinary } from "../src/qq/gif-motion-sheet.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function makeMinimalPng(r = 60, g = 140, b = 220): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAwMDAxMDAwAAAD1QBg5N6L6kAAAAASUVORK5CYII=",
    "base64",
  );
}

function makeFakeFtypMp4(payloadBytes = 2048): Buffer {
  const header = Buffer.from([
    0x00, 0x00, 0x00, 0x18,
    0x66, 0x74, 0x79, 0x70, // 'ftyp'
    0x69, 0x73, 0x6f, 0x6d, // 'isom'
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
    0x6d, 0x70, 0x34, 0x31,
  ]);
  return Buffer.concat([header, Buffer.alloc(Math.max(32, payloadBytes), 0x42)]);
}

function setupTempWorkspace(prefix: string): { tmp: string; cfgMgr: ConfigManager } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "private"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "agent-home"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "data", "state"), { recursive: true });

  const rawToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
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
    procGen: "gen_v230",
    conversationId: "conv_v230",
    triggeredByHumanAt: true,
    triggerMsgId: "93001",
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

function discoverHostFfmpeg(db: RuntimeDB, tmp: string): string | null {
  const hasLocalCfg = fs.existsSync(path.join(PROJECT_ROOT, "config", "config.toml"));
  const hostCfg = new ConfigManager(PROJECT_ROOT, {
    preferExample: !hasLocalCfg,
    skipAgentMirrorSync: true,
  });
  const probe = new MediaResolver({
    configMgr: hostCfg,
    db,
    agentHomeDir: path.join(tmp, "agent-home"),
  });
  return probe.resolveFfmpegExecutable() ?? resolveFfmpegBinary();
}

test("1. Plan A: X t.co shortlink unwrap, FxTwitter video bitrate selection, Agy MP4 + Codex 2x2 video sheet & multi-photo tweets", async () => {
  assert.equal(
    stripTrackingUrlParams("https://x.com/example_dev/status/1900000000000000001?s=20&t=abcXYZ"),
    "https://x.com/example_dev/status/1900000000000000001",
  );

  // Bitrate picker prefers <=2.6Mbps 720p over 18Mbps 4K, and drops to 360p when 720p exceeds byte budget
  const variants = [
    { url: "https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/3840x2160/4k.mp4", bitrate: 18_000_000 },
    { url: "https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/1280x720/720p.mp4", bitrate: 2_176_000 },
    { url: "https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/640x360/360p.mp4", bitrate: 832_000 },
    { url: "https://evil.example.com/spoof.mp4", bitrate: 1_500_000 },
  ];
  assert.equal(
    pickBestXVideoVariant(variants, 12, 20 * 1024 * 1024)?.url,
    "https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/1280x720/720p.mp4",
  );
  // For a 90s clip with a 12MB cap: 720p (~28.8MB) exceeds 12MB, so 360p (~11MB) is automatically chosen!
  assert.equal(
    pickBestXVideoVariant(variants, 90, 12 * 1024 * 1024)?.url,
    "https://video.twimg.com/ext_tw_video/1/pu/vid/avc1/640x360/360p.mp4",
  );

  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v230-xplanA-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const ffmpegBin = discoverHostFfmpeg(db, tmp);
    let sampleMp4Bytes = makeFakeFtypMp4(4096);
    if (ffmpegBin) {
      const sampleMp4Path = path.join(tmp, "real_sample.mp4");
      const gen = spawnSync(
        ffmpegBin,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=2:size=320x240:rate=12",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=440:duration=2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-b:a",
          "64k",
          sampleMp4Path,
        ],
        { timeout: 10_000, windowsHide: true },
      );
      if (gen.status === 0 && fs.existsSync(sampleMp4Path)) {
        sampleMp4Bytes = fs.readFileSync(sampleMp4Path);
      }
    }
    const samplePng = makeMinimalPng();

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u === "https://t.co/shortVid123") {
        return new Response("", {
          status: 302,
          headers: { Location: "https://x.com/demo_author/status/1900000000000000101?s=20" },
        });
      }
      if (u === "https://api.fxtwitter.com/demo_author/status/1900000000000000101") {
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: "1900000000000000101",
              url: "https://x.com/demo_author/status/1900000000000000101",
              text: "看看这段超丝滑的 10 秒 AI 物理模拟演示！",
              created_at: "Wed Dec 23 06:00:50 +0000 2026",
              views: 81200,
              likes: 2300,
              retweets: 220,
              replies: 190,
              author: { name: "物理整活君", screen_name: "demo_author" },
              media: {
                videos: [
                  {
                    id: "vid_101",
                    type: "video",
                    duration: 2.0,
                    width: 320,
                    height: 240,
                    thumbnail_url: "https://pbs.twimg.com/amplify_video_thumb/101/img/thumb.png",
                    variants: [
                      {
                        url: "https://video.twimg.com/amplify_video/101/vid/avc1/320x240/clip.mp4",
                        bitrate: 832000,
                        content_type: "video/mp4",
                      },
                    ],
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u === "https://video.twimg.com/amplify_video/101/vid/avc1/320x240/clip.mp4") {
        return new Response(new Uint8Array(sampleMp4Bytes), {
          status: 200,
          headers: { "Content-Type": "video/mp4", "Content-Length": String(sampleMp4Bytes.length) },
        });
      }
      if (u === "https://pbs.twimg.com/amplify_video_thumb/101/img/thumb.png") {
        return new Response(new Uint8Array(samplePng), {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }
      // Multi-photo tweet
      if (u === "https://api.fxtwitter.com/art_poster/status/1900000000000000102") {
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: "1900000000000000102",
              url: "https://x.com/art_poster/status/1900000000000000102",
              text: "今日份双图更新公告",
              author: { name: "画师A", screen_name: "art_poster" },
              media: {
                photos: [
                  { url: "https://pbs.twimg.com/media/photo1.png", altText: "第一张公告" },
                  { url: "https://pbs.twimg.com/media/photo2.png", altText: "第二张细节" },
                ],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (u.startsWith("https://pbs.twimg.com/media/photo")) {
        return new Response(new Uint8Array(samplePng), { status: 200, headers: { "Content-Type": "image/png" } });
      }
      return new Response("not found", { status: 404 });
    };

    const agentHome = path.join(tmp, "agent-home");
    const cardInspector = new CardInspector({
      agentHomeDir: agentHome,
      rootDir: tmp,
      fetchImpl: mockFetch,
      hostLookup: async () => ["104.21.87.14"],
      getFfmpegBin: () => ffmpegBin,
    });
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      cardInspector,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, path.join(tmp, "data", "state"))),
    });

    // (a) Agy mode: t.co shortlink unwraps and downloads real MP4 into scope media_cache
    const agyVid = await qqMcp.inspectCard(makeTurn({ backend: "agy" }), {
      url: "https://t.co/shortVid123",
    });
    assert.equal(agyVid.ok, true, agyVid.text);
    assert.ok(agyVid.text.includes("【X (Twitter) 推文详情】"));
    assert.ok(agyVid.text.includes("物理整活君 (@demo_author)"));
    assert.ok(agyVid.text.includes("【X 原片视频已就绪（含完整连续画面与真实声音）】"));
    assert.ok(agyVid.text.includes("x_1900000000000000101.mp4"));

    // (b) Codex mode: receives 2x2 video contact sheet (when real ffmpeg available) or cover image data URI
    const codexVid = await callCodexTool(
      router,
      makeTurn({ backend: "codex" }),
      "qq_inspect_card",
      { url: "https://x.com/demo_author/status/1900000000000000101" },
      agentHome,
    );
    assert.equal(codexVid.isError, false, codexVid.text);
    assert.equal(codexVid.images?.length, 1);
    if (ffmpegBin) {
      assert.ok(codexVid.text.includes("视频关键帧四宫格拼图已附带"));
    }

    // (c) Multi-photo tweet delivers both photos in Agy & Codex modes
    const agyPhotos = await qqMcp.inspectCard(makeTurn({ backend: "agy" }), {
      url: "https://x.com/art_poster/status/1900000000000000102",
    });
    assert.equal(agyPhotos.ok, true);
    assert.ok(agyPhotos.text.includes("推文高清配图已就绪（共 2 张）"));

    const codexPhotos = await callCodexTool(
      router,
      makeTurn({ backend: "codex" }),
      "qq_inspect_card",
      { url: "https://x.com/art_poster/status/1900000000000000102" },
      agentHome,
    );
    assert.equal(codexPhotos.isError, false);
    assert.equal(codexPhotos.images?.length, 2);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Plan A -> VxTwitter hot failover, oversized X video 360p auto-slimming & Plan B hardened yt-dlp fallback", async () => {
  const { tmp } = setupTempWorkspace("qq-cortex-v230-ytdlp-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const ffmpegBin = discoverHostFfmpeg(db, tmp);
    const fakeMp4 = makeFakeFtypMp4(3000);

    // Build a deterministic mock yt-dlp script verifying security flags & scrubbed IPC secret!
    const mockYtDlpJs = path.join(tmp, "mock-yt-dlp.mjs");
    fs.writeFileSync(
      mockYtDlpJs,
      [
        `import fs from "node:fs";`,
        `import path from "node:path";`,
        `const args = process.argv.slice(2);`,
        `if (process.env.BOT_AGY_IPC_SECRET) { console.error("LEAKED_SECRET"); process.exit(9); }`,
        `if (!args.includes("--ignore-config") || !args.includes("--no-playlist") || !args.includes("--")) {`,
        `  console.error("MISSING_SECURITY_FLAGS"); process.exit(8);`,
        `}`,
        `const url = args[args.length - 1];`,
        `if (args.includes("--dump-single-json")) {`,
        `  process.stdout.write(JSON.stringify({`,
        `    title: "Mock YtDlp Video",`,
        `    uploader: "ShortsCreator",`,
        `    uploader_id: "@shortscreator",`,
        `    description: "一段由 yt-dlp 二级兜底成功解析的测试短视频",`,
        `    duration: 12,`,
        `    view_count: 15000,`,
        `    like_count: 980,`,
        `    extractor_key: url.includes("youtube") ? "Youtube" : "Twitter",`,
        `  }));`,
        `  process.exit(0);`,
        `}`,
        `const oIdx = args.indexOf("-o");`,
        `const tpl = args[oIdx + 1];`,
        `const outMp4 = tpl.replace("%(ext)s", "mp4");`,
        `fs.mkdirSync(path.dirname(outMp4), { recursive: true });`,
        `const hdr = Buffer.from([0,0,0,24, 0x66,0x74,0x79,0x70, 0x69,0x73,0x6f,0x6d, 0,0,2,0, 0x69,0x73,0x6f,0x6d, 0x6d,0x70,0x34,0x31]);`,
        `fs.writeFileSync(outMp4, Buffer.concat([hdr, Buffer.alloc(2048, 0x55)]));`,
        `process.exit(0);`,
      ].join("\n"),
      "utf8",
    );

    const prevSecret = process.env.BOT_AGY_IPC_SECRET;
    process.env.BOT_AGY_IPC_SECRET = "should_never_reach_ytdlp";

    try {
      const mockFetch: typeof fetch = async (input) => {
        const u = String(input);
        // Case A: FxTwitter 502 -> VxTwitter 200 (with quote-tweet video!)
        if (u === "https://api.fxtwitter.com/vx_user/status/1900000000000000201") {
          return new Response("bad gateway", { status: 502 });
        }
        if (u === "https://api.vxtwitter.com/vx_user/status/1900000000000000201") {
          return new Response(
            JSON.stringify({
              tweetID: "1900000000000000201",
              user_name: "转推小哥",
              user_screen_name: "vx_user",
              text: "转发原推视频哈哈哈",
              likes: 66,
              qrt: {
                tweetID: "1900000000000000200",
                user_name: "原推视频主",
                user_screen_name: "orig_creator",
                text: "原推的 8 秒整活视频",
                media_extended: [
                  {
                    type: "video",
                    duration_millis: 8000,
                    size: { width: 640, height: 360 },
                    url: "https://video.twimg.com/ext_tw_video/200/pu/vid/640x360/quoted.mp4",
                  },
                ],
              },
              media_extended: [],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        if (u === "https://video.twimg.com/ext_tw_video/200/pu/vid/640x360/quoted.mp4") {
          return new Response(new Uint8Array(fakeMp4), { status: 200, headers: { "Content-Type": "video/mp4" } });
        }

        // Case B: BOTH FxTwitter & VxTwitter down (503) -> falls back to Plan B yt-dlp!
        if (
          u.includes("api.fxtwitter.com/outage_user/status/1900000000000000202") ||
          u.includes("api.vxtwitter.com/outage_user/status/1900000000000000202")
        ) {
          return new Response("service unavailable", { status: 503 });
        }

        return new Response("not found", { status: 404 });
      };

      const inspector = new CardInspector({
        agentHomeDir: path.join(tmp, "agent-home"),
        rootDir: tmp,
        fetchImpl: mockFetch,
        hostLookup: async () => ["104.21.87.14"],
        getFfmpegBin: () => ffmpegBin,
        ytDlpCommandOverride: { cmd: process.execPath, prefixArgs: [mockYtDlpJs] },
      });

      // (a) FxTwitter 502 -> VxTwitter failover + inherits video from Quote Tweet
      const vxRes = await inspector.inspect({
        scopeKey: "group:200000001",
        url: "https://twitter.com/vx_user/status/1900000000000000201",
        maxWatchDurationSec: 480,
        maxWatchBytes: 20 * 1024 * 1024,
      });
      assert.equal(vxRes.ok, true, vxRes.text);
      assert.ok(vxRes.text.includes("【引用原推 (Quote Tweet)】"));
      assert.ok(vxRes.text.includes("来自被引用原推"));
      assert.ok(vxRes.videoLocalPath && fs.existsSync(vxRes.videoLocalPath));

      // (b) Both FxTwitter & VxTwitter 503 -> Plan B yt-dlp rescues X video seamlessly!
      const fallbackRes = await inspector.inspect({
        scopeKey: "group:200000001",
        url: "https://x.com/outage_user/status/1900000000000000202",
        maxWatchDurationSec: 480,
        maxWatchBytes: 20 * 1024 * 1024,
      });
      assert.equal(fallbackRes.ok, true, fallbackRes.text);
      assert.ok(fallbackRes.text.includes("yt-dlp 二级兜底"));
      assert.ok(fallbackRes.videoLocalPath && fs.existsSync(fallbackRes.videoLocalPath));

      // (c) Direct YouTube Shorts URL works via Plan B yt-dlp!
      const ytShortsRes = await inspector.inspect({
        scopeKey: "group:200000001",
        url: "https://www.youtube.com/shorts/dQw4w9WgXcQ",
        maxWatchDurationSec: 480,
        maxWatchBytes: 20 * 1024 * 1024,
      });
      assert.equal(ytShortsRes.ok, true, ytShortsRes.text);
      assert.ok(ytShortsRes.text.includes("Youtube"));
      assert.ok(ytShortsRes.videoLocalPath && fs.existsSync(ytShortsRes.videoLocalPath));

      // (d) resolveYtDlpCommand discovers local yt-dlp executable placed in data/tools/
      const exeName = process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp";
      const fakeToolPath = path.join(tmp, "data", "tools", exeName);
      fs.mkdirSync(path.dirname(fakeToolPath), { recursive: true });
      fs.writeFileSync(fakeToolPath, "stub", "utf8");
      const discovered = resolveYtDlpCommand({ rootDir: tmp });
      assert.equal(discovered?.cmd, fakeToolPath);
    } finally {
      if (prevSecret === undefined) delete process.env.BOT_AGY_IPC_SECRET;
      else process.env.BOT_AGY_IPC_SECRET = prevSecret;
    }
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
