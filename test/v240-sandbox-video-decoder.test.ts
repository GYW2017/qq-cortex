import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { detectValidImageBufferExt } from "../src/drawing/image-provider.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { CardInspector } from "../src/qq/card-inspector.ts";
import { resolveFfmpegBinary } from "../src/qq/gif-motion-sheet.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { HeavyTaskManager } from "../src/scheduler/heavy-task-manager.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function discoverHostPythonAndFfmpeg(
  db: RuntimeDB,
  tmp: string,
): { pythonBin: string; ffmpegBin: string | null; hasPyAv: boolean } {
  const hasLocalCfg = fs.existsSync(path.join(PROJECT_ROOT, "config", "config.toml"));
  const hostCfg = new ConfigManager(PROJECT_ROOT, {
    preferExample: !hasLocalCfg,
    skipAgentMirrorSync: true,
  });
  const pythonBin = hostCfg.snapshot.config.script_sandbox.python_bin || "python";
  const probeResolver = new MediaResolver({
    configMgr: hostCfg,
    db,
    agentHomeDir: path.join(tmp, "agent-home"),
  });
  const ffmpegBin = probeResolver.resolveFfmpegExecutable() ?? resolveFfmpegBinary();
  const avProbe = spawnSync(pythonBin, ["-c", "import av; print(av.__version__)"], {
    timeout: 5_000,
    windowsHide: true,
  });
  return {
    pythonBin,
    ffmpegBin,
    hasPyAv: avProbe.status === 0,
  };
}

function setupTempWorkspace(
  prefix: string,
  pythonBin?: string,
): { tmp: string; cfgMgr: ConfigManager } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "private"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "agent-home"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "data", "state"), { recursive: true });

  let rawToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
  if (pythonBin) {
    rawToml = rawToml.replace(
      'python_bin = "python"',
      `python_bin = ${JSON.stringify(pythonBin.replace(/\\/g, "/"))}`,
    );
  }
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
    procGen: "gen_v240",
    conversationId: "conv_v240",
    triggeredByHumanAt: true,
    triggerMsgId: "94001",
    triggerSenderId: "100000001",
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

test("1. Card video vid_card_xxx registration + foreground PyAV exact-timestamp screenshot, rotation fix & GIF auto-delegation", async () => {
  const probeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v240-probe-"));
  const probeDb = new RuntimeDB(path.join(probeTmp, "probe.sqlite"));
  const { pythonBin, ffmpegBin, hasPyAv } = discoverHostPythonAndFfmpeg(probeDb, probeTmp);
  probeDb.close();
  cleanupTmp(probeTmp);

  if (!ffmpegBin || !hasPyAv) return;

  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v240-e2e-", pythonBin);
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    // Build a 3-second 3-color MP4 (0~1s RED, 1~2s GREEN, 2~3s BLUE) with 1s GOP so seek accuracy is tested!
    const colorMp4Path = path.join(tmp, "rgb_segments.mp4");
    const genRgb = spawnSync(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:s=160x120:r=10:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:s=160x120:r=10:d=1",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:s=160x120:r=10:d=1",
        "-filter_complex",
        "[0:v][1:v][2:v]concat=n=3:v=1:a=0[outv]",
        "-map",
        "[outv]",
        "-c:v",
        "libx264",
        "-g",
        "5",
        "-pix_fmt",
        "yuv420p",
        colorMp4Path,
      ],
      { timeout: 10_000, windowsHide: true },
    );
    assert.equal(genRgb.status, 0);
    const colorMp4Bytes = fs.readFileSync(colorMp4Path);

    // Also build a 90-degree rotated portrait MP4 (raw 200x100 -> upright 100x200)
    const rawLandscape = path.join(tmp, "raw_200x100.mp4");
    const rotPortrait = path.join(tmp, "rot_90.mp4");
    spawnSync(
      ffmpegBin,
      ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=purple:s=200x100:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", rawLandscape],
      { timeout: 8_000, windowsHide: true },
    );
    spawnSync(
      ffmpegBin,
      ["-hide_banner", "-loglevel", "error", "-y", "-display_rotation", "90", "-i", rawLandscape, "-c", "copy", rotPortrait],
      { timeout: 8_000, windowsHide: true },
    );

    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u === "https://api.fxtwitter.com/clip_maker/status/1900000000000000401") {
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: "1900000000000000401",
              url: "https://x.com/clip_maker/status/1900000000000000401",
              text: "三色分段测试视频",
              author: { name: "测试员", screen_name: "clip_maker" },
              media: {
                videos: [
                  {
                    id: "v401",
                    type: "video",
                    duration: 3.0,
                    width: 160,
                    height: 120,
                    variants: [
                      {
                        url: "https://video.twimg.com/amplify_video/401/vid/avc1/160x120/rgb.mp4",
                        bitrate: 512000,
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
      if (u === "https://video.twimg.com/amplify_video/401/vid/avc1/160x120/rgb.mp4") {
        return new Response(new Uint8Array(colorMp4Bytes), {
          status: 200,
          headers: { "Content-Type": "video/mp4" },
        });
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
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      ffmpegBin,
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const scriptRunner = new ScriptSandboxRunner({
      rootDir: tmp,
      agentHomeDir: agentHome,
      stateDir: path.join(tmp, "data", "state"),
    });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      cardInspector,
      scriptRunner,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });

    qqMcp.setHeavyTaskManager({} as unknown as HeavyTaskManager);

    // 1. Inspect X video card -> must register vid_card_<hash> scoped to group:200000001
    const cardRes = await qqMcp.inspectCard(makeTurn(), {
      url: "https://x.com/clip_maker/status/1900000000000000401",
    });
    assert.equal(cardRes.ok, true, cardRes.text);
    const idMatch = cardRes.text.match(/\b(vid_card_[a-f0-9]{12})\b/);
    assert.ok(idMatch, `Expected vid_card_xxx in inspectCard output:\n${cardRes.text}`);
    const cardVidId = idMatch[1]!;

    // Cross-scope isolation check: group:200000002 cannot steal group:200000001's vid_card_xxx!
    const crossScopeTry = await qqMcp.runSandboxScript(
      makeTurn({ scopeKey: "group:200000002" }),
      {
        language: "python",
        input_media_ids: [cardVidId],
        code: "print('hi')",
      },
    );
    assert.equal(crossScopeTry.ok, false);

    // Also register the 90-degree rotated portrait video in group:200000001
    const regRot = mediaResolver.registerInboundMedia("group:200000001", { kind: "video" });
    const scopedRotPath = path.join(
      mediaResolver.getScopeCacheDir("group:200000001"),
      `${regRot.mediaId}.mp4`,
    );
    fs.copyFileSync(rotPortrait, scopedRotPath);
    db.updateMediaLocalPath(regRot.mediaId, "group:200000001", scopedRotPath);

    // 2. Foreground turn extracts t=1.5s frame (must be GREEN!), crops + draws a red circle, AND verifies rotated video auto-upright!
    const shotRes = await qqMcp.runSandboxScript(makeTurn(), {
      language: "python",
      input_media_ids: [cardVidId, regRot.mediaId],
      code: [
        "import av, json, os",
        "from PIL import ImageDraw",
        "files = json.loads(os.environ['INPUT_FILES_JSON'])",
        `img_mid = av.extract_frame(files[${JSON.stringify(cardVidId)}], 1.5)`,
        "r, g, b = img_mid.getpixel((80, 60))",
        "cropped = img_mid.crop((10, 10, 150, 110))",
        "draw = ImageDraw.Draw(cropped)",
        "draw.ellipse((20, 20, 90, 80), outline=(255, 0, 0), width=4)",
        "cropped.save('marked_shot.png')",
        `rot_img = av.extract_frame(files[${JSON.stringify(regRot.mediaId)}], 0.2)`,
        "print(json.dumps({'rgb': [r, g, b], 'rot_size': list(rot_img.size)}))",
      ].join("\n"),
    });
    assert.equal(shotRes.ok, true, shotRes.text);
    assert.ok(shotRes.text.includes("marked_shot.png"), shotRes.text);

    const jsonLine = shotRes.text
      .split(/\r?\n/)
      .find((l) => l.trim().startsWith('{"rgb"'));
    assert.ok(jsonLine, `Expected JSON stdout in:\n${shotRes.text}`);
    const parsed = JSON.parse(jsonLine!) as { rgb: [number, number, number]; rot_size: [number, number] };
    assert.ok(
      parsed.rgb[1] > 110 && parsed.rgb[0] < 80 && parsed.rgb[2] < 80,
      `Expected GREEN pixel at t=1.5s, got RGB=${JSON.stringify(parsed.rgb)}`,
    );
    assert.deepEqual(parsed.rot_size, [100, 200], "90-degree rotated 200x100 video must auto-rotate to 100x200");

    // Verify generated PNG is valid
    const outPathMatch = shotRes.text.match(/marked_shot\.png \([^)]+\): (.+)$/m);
    assert.ok(outPathMatch?.[1]);
    assert.equal(detectValidImageBufferExt(fs.readFileSync(outPathMatch![1]!.trim())), "png");

    // 3. Multi-frame video-to-GIF synthesis in foreground turn STILL triggers mandatory delegation to qq_dispatch_task!
    const heavyGifTry = await qqMcp.runSandboxScript(makeTurn(), {
      language: "python",
      input_media_ids: [cardVidId],
      code: [
        "import av, json, os",
        "files = json.loads(os.environ['INPUT_FILES_JSON'])",
        `frames = av.extract_frames(files[${JSON.stringify(cardVidId)}], [0.2, 0.6, 1.0, 1.4])`,
        "frames[0].save('clip.gif', save_all=True, append_images=frames[1:], duration=100, loop=0)",
      ].join("\n"),
    });
    assert.equal(heavyGifTry.ok, false);
    assert.ok(heavyGifTry.text.includes("主会话防卡死强制分流"));
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. PyAV C-layer sandbox lockdown: blocks network URIs, outside paths, write mode, device enumeration & enforces frame decode budget", async () => {
  const probeTmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v240-secprobe-"));
  const probeDb = new RuntimeDB(path.join(probeTmp, "probe.sqlite"));
  const { pythonBin, ffmpegBin, hasPyAv } = discoverHostPythonAndFfmpeg(probeDb, probeTmp);
  probeDb.close();
  cleanupTmp(probeTmp);

  if (!ffmpegBin || !hasPyAv) return;

  const { tmp } = setupTempWorkspace("qq-cortex-v240-sec-", pythonBin);
  try {
    const scopeMediaDir = path.join(tmp, "agent-home", "media_cache", "group_200000001");
    fs.mkdirSync(scopeMediaDir, { recursive: true });
    const scopedMp4 = path.join(scopeMediaDir, "vid_sec.mp4");
    const outsideMp4 = path.join(tmp, "outside_secret.mp4");

    spawnSync(
      ffmpegBin,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=navy:s=96x96:r=10:d=2",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        scopedMp4,
      ],
      { timeout: 8_000, windowsHide: true },
    );
    fs.copyFileSync(scopedMp4, outsideMp4);

    const runner = new ScriptSandboxRunner({
      rootDir: tmp,
      agentHomeDir: path.join(tmp, "agent-home"),
      stateDir: path.join(tmp, "data", "state"),
    });

    const secRes = await runner.run({
      scopeKey: "group:200000001",
      language: "python",
      pythonBin,
      timeoutMs: 12_000,
      maxMediaBytes: 24 * 1024 * 1024,
      maxDecodedVideoFrames: 6,
      inputMedia: [{ mediaId: "vid_sec", localPath: scopedMp4 }],
      code: [
        "import av, av.container, av.container.core, json, os",
        "checks = {}",
        "def expect_err(label, fn):",
        "    try:",
        "        fn()",
        "        checks[label] = 'UNEXPECTED_ALLOW'",
        "    except Exception as e:",
        "        checks[label] = type(e).__name__",
        "",
        "expect_err('http_url', lambda: av.open('http://127.0.0.1:18790/health'))",
        "expect_err('container_https', lambda: av.container.open('https://example.com/test.mp4'))",
        "expect_err('core_tcp', lambda: av.container.core.open('tcp://127.0.0.1:18790'))",
        "expect_err('pipe_proto', lambda: av.open('pipe:0'))",
        `expect_err('outside_file', lambda: av.open(${JSON.stringify(outsideMp4)}))`,
        "expect_err('write_mode', lambda: av.open('out.mp4', mode='w'))",
        "vpath = json.loads(os.environ['INPUT_FILES_JSON'])['vid_sec']",
        "expect_err('custom_options', lambda: av.open(vpath, options={'protocol_whitelist': 'http,tcp'}))",
        "expect_err('enum_devices', lambda: av.enumerate_input_devices())",
        "expect_err('import_datasets', lambda: __import__('av.datasets'))",
        "",
        "# Verify 6-frame decode budget halts runaway full-video decoding on the 20-frame video!",
        "decoded = 0",
        "budget_err = ''",
        "try:",
        "    with av.open(vpath) as c:",
        "        for _f in c.decode(video=0):",
        "            decoded += 1",
        "except RuntimeError as e:",
        "    budget_err = str(e)",
        "checks['decoded_before_cap'] = decoded",
        "checks['budget_stopped'] = 'budget exceeded' in budget_err",
        "print(json.dumps(checks))",
      ].join("\n"),
    });

    assert.equal(secRes.ok, true, `Sandbox script failed:\nstdout=${secRes.stdout}\nstderr=${secRes.stderr}`);
    const checks = JSON.parse(secRes.stdout.trim()) as Record<string, unknown>;
    assert.equal(checks.http_url, "PermissionError");
    assert.equal(checks.container_https, "PermissionError");
    assert.equal(checks.core_tcp, "PermissionError");
    assert.equal(checks.pipe_proto, "PermissionError");
    assert.equal(checks.outside_file, "PermissionError");
    assert.equal(checks.write_mode, "PermissionError");
    assert.equal(checks.custom_options, "PermissionError");
    assert.equal(checks.enum_devices, "PermissionError");
    assert.equal(checks.import_datasets, "ImportError");
    assert.equal(checks.decoded_before_cap, 6);
    assert.equal(checks.budget_stopped, true);
  } finally {
    cleanupTmp(tmp);
  }
});
