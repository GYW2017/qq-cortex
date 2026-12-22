import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    scopeKey: "group:200000002",
    turnId: "turn_vid_1",
    procGen: "pg_vid_1",
    conversationId: "conv_vid_1234",
    isGroup: true,
    triggerMsgId: "9100002",
    triggerSenderId: "100000105",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
  };
}

/** 构造最小合法 PNG 文件头 */
function buildMinimalPng(): Buffer {
  return Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
    "base64",
  );
}

test("1. Oversized video (>direct threshold) streams cleanly, auto-transcodes via real ffmpeg into 360p MP4, falls back to audio+keyframes on extreme ceiling, and blocks >150MB", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-large-vid-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  let server: http.Server | null = null;
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const probeResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const ffmpegExe = probeResolver.resolveFfmpegExecutable();
    assert.ok(ffmpegExe && fs.existsSync(ffmpegExe), `Expected bundled ffmpeg.exe, got ${ffmpegExe}`);

    // 用真实 ffmpeg 生成一段 2 秒 1280x720 带音频流的 MP4 样片
    const rawSampleMp4 = path.join(tmp, "sample_hd.mp4");
    const gen = spawnSync(
      ffmpegExe,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=2:size=1280x720:rate=24",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:duration=2",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "18",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        rawSampleMp4,
      ],
      { windowsHide: true },
    );
    assert.equal(gen.status, 0, gen.stderr?.toString("utf8") ?? "ffmpeg sample gen failed");
    const rawSampleBytes = fs.statSync(rawSampleMp4).size;
    assert.ok(rawSampleBytes > 15_000, `Expected sample MP4 > 15KB, got ${rawSampleBytes}`);

    server = http.createServer((req, res) => {
      if (req.url === "/oversized.mp4") {
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": String(rawSampleBytes),
        });
        fs.createReadStream(rawSampleMp4).pipe(res);
        return;
      }
      if (req.url === "/huge200mb.mp4") {
        res.writeHead(200, {
          "Content-Type": "video/mp4",
          "Content-Length": String(200 * 1024 * 1024),
        });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    // (a) 设置 directVideoMaxBytes = 5KB（小于 sample_hd.mp4），触发自动流式下载 + ffmpeg 360p 音画合一压片！
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      directVideoMaxBytes: 5_000,
    });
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

    const reg1 = mediaResolver.registerInboundMedia("group:200000002", {
      kind: "video",
      fileRef: "11112222333344445555666677778888.mp4",
      url: `http://127.0.0.1:${port}/oversized.mp4`,
    });

    const prep1 = await qqMcp.prepareMedia(makeTurn(), { media_id: reg1.mediaId });
    assert.equal(prep1.ok, true, prep1.text);
    assert.ok(prep1.text.includes("[大视频自动瘦身:"));
    assert.ok(prep1.text.includes("360p 音画合一版"));
    const savedMp4 = path.join(agentHome, "media_cache", "group_200000002", `${reg1.mediaId}.mp4`);
    assert.equal(fs.existsSync(savedMp4), true);
    assert.ok(fs.statSync(savedMp4).size < rawSampleBytes, "Transcoded 360p 8fps MP4 must be smaller than 720p24 original");

    // (b) 超出 150MB 安全下载上限 -> 秒级拦截并给出精准体积超限诊断
    const regHuge = mediaResolver.registerInboundMedia("group:200000002", {
      kind: "video",
      fileRef: "99998888777766665555444433332222.mp4",
      url: `http://127.0.0.1:${port}/huge200mb.mp4`,
    });
    const prepHuge = await qqMcp.prepareMedia(makeTurn(), { media_id: regHuge.mediaId });
    assert.equal(prepHuge.ok, false);
    assert.ok(prepHuge.text.includes("超出 150MB 安全下载上限"), prepHuge.text);

    // (c) 极端超长视频保底（当压片后 MP4 体积仍超出 compressedVideoMaxBytes 上限时 -> 自动提取完整语音音轨 + 关键帧序列图！）
    const tightResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      directVideoMaxBytes: 5_000,
      compressedVideoMaxBytes: 1_024,
    });
    const tightMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot: new OneBotClient({ configMgr: cfgMgr, db, mediaResolver: tightResolver }),
      mediaResolver: tightResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
      drawingMgr: new DrawingManager(tmp, { allowLegacySeed: false }),
    });
    const regExtreme = tightResolver.registerInboundMedia("group:200000002", {
      kind: "video",
      fileRef: "aaaa1111bbbb2222cccc3333dddd4444.mp4",
      url: `http://127.0.0.1:${port}/oversized.mp4`,
    });
    const prepExtreme = await tightMcp.prepareMedia(makeTurn(), { media_id: regExtreme.mediaId });
    assert.equal(prepExtreme.ok, true, prepExtreme.text);
    assert.ok(prepExtreme.text.includes("超大/超长视频自动拆解"), prepExtreme.text);
    assert.ok(prepExtreme.text.includes("_audio.mp3"), prepExtreme.text);
    assert.ok(prepExtreme.text.includes("_frame_1.jpg"), prepExtreme.text);
  } finally {
    server?.close();
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Nested-forward ('套娃') video 3-tier revival: auto-refreshes expired -5503007 URL via SnowLuma /get_msg+/get_forward_msg, falls back to NTQQ Video/Thumb on unrefreshable cross-group forwards, and reports exact -5503007 cause", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-nested-vid-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  let server: http.Server | null = null;
  try {
    const ntRoot = path.join(tmp, "nt_data");
    const ym = `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, "0")}`;
    const thumbDir = path.join(ntRoot, "Video", ym, "Thumb");
    fs.mkdirSync(thumbDir, { recursive: true });

    const validMp4Buf = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from("ftypmp42", "ascii"),
      Buffer.alloc(32, 0),
    ]);

    const md5Refreshable = "5c2024b480d8f1318ae54e1ad36e66d5";
    const md5CrossDeadWithThumb = "deadbeef11223344556677889900aabb";
    const md5CrossDeadNoThumb = "feedface99887766554433221100ccdd";

    // 为 md5CrossDeadWithThumb 准备一张本机 NTQQ 首帧缩略图
    fs.writeFileSync(path.join(thumbDir, `${md5CrossDeadWithThumb}_0.png`), buildMinimalPng());

    let getMsgCalls = 0;
    let getFwdCalls = 0;

    server = http.createServer(async (req, res) => {
      if (req.url?.startsWith("/cdn/expired")) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ retcode: -5503007, retmsg: "download url has expired", retryflag: 0 }));
        return;
      }
      if (req.url?.startsWith("/cdn/fresh.mp4")) {
        res.writeHead(200, { "Content-Type": "video/mp4", "Content-Length": String(validMp4Buf.length) });
        res.end(validMp4Buf);
        return;
      }

      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<string, unknown>;
      const port = (server!.address() as { port: number }).port;

      if (req.url === "/get_msg") {
        getMsgCalls += 1;
        if (Number(body.message_id) === 9100002) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: {
                message_type: "group",
                group_id: 200000002,
                message_id: 9100002,
                message: [{ type: "forward", data: { id: "FWD_OUTER_1" } }],
              },
            }),
          );
          return;
        }
      }

      if (req.url === "/get_forward_msg") {
        getFwdCalls += 1;
        const fid = String(body.id ?? body.message_id ?? "");
        res.writeHead(200, { "Content-Type": "application/json" });
        if (fid === "FWD_OUTER_1") {
          res.end(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  { message: [{ type: "text", data: { text: "外层转发文案" } }] },
                  { message: [{ type: "forward", data: { id: "FWD_INNER_2" } }] },
                ],
              },
            }),
          );
          return;
        }
        if (fid === "FWD_INNER_2") {
          res.end(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  {
                    message: [
                      {
                        type: "video",
                        data: {
                          file: `${md5Refreshable}.mp4`,
                          url: `http://127.0.0.1:${port}/cdn/fresh.mp4?rkey=FRESH_RKEY`,
                        },
                      },
                    ],
                  },
                ],
              },
            }),
          );
          return;
        }
        if (fid === "FWD_CROSS_DEAD") {
          res.end(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: {
                messages: [
                  {
                    message: [
                      {
                        type: "video",
                        data: {
                          file: `${md5CrossDeadWithThumb}.mp4`,
                          url: `http://127.0.0.1:${port}/cdn/expired?rkey=STILL_EXPIRED`,
                        },
                      },
                      {
                        type: "video",
                        data: {
                          file: `${md5CrossDeadNoThumb}.mp4`,
                          url: `http://127.0.0.1:${port}/cdn/expired?rkey=STILL_EXPIRED_2`,
                        },
                      },
                    ],
                  },
                ],
              },
            }),
          );
          return;
        }
      }

      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;

    fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
    const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
    const patchedToml = origToml
      .replace(/snowluma_http\s*=\s*"[^"]*"/, `snowluma_http = "http://127.0.0.1:${port}"`)
      .replace(/ntqq_data_dir\s*=\s*"[^"]*"/, `ntqq_data_dir = "${ntRoot.replace(/\\/g, "/")}"`);
    fs.writeFileSync(path.join(tmp, "config", "config.toml"), patchedToml, "utf8");
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
      path.join(tmp, "config", "persona", "furry_dragon_agent.md"),
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
      path.join(tmp, "config", "persona", "attention_rules.md"),
    );

    const cfgMgr = new ConfigManager(tmp);
    const agentHome = path.join(tmp, "agent-home");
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

    // Case A: 历史套娃视频初始 URL 已过期 (-5503007)，通过父消息 msg_id=9100002 递归展开两层套娃转发刷新 rkey 复活成功！
    const regRevive = mediaResolver.registerInboundMedia("group:200000002", {
      kind: "video",
      fileRef: `${md5Refreshable}.mp4`,
      url: `http://127.0.0.1:${port}/cdn/expired?rkey=OLD_RKEY`,
      sourceMsgId: "9100002",
    });
    const resRevive = await qqMcp.prepareMedia(makeTurn(), { media_id: regRevive.mediaId });
    assert.equal(resRevive.ok, true, resRevive.text);
    assert.ok(getMsgCalls >= 1 && getFwdCalls >= 2, "Must traverse /get_msg -> outer forward -> inner forward");
    assert.ok(resRevive.text.includes(`${regRevive.mediaId}.mp4`));

    // Case B: 跨群多日前死链套娃视频无法重签，但本机 NTQQ Video/Thumb 存在首帧封面 -> 第 3 级保底返回首帧并诚实披露
    const regThumb = mediaResolver.registerInboundMedia("group:200000002", {
      kind: "video",
      fileRef: `${md5CrossDeadWithThumb}.mp4`,
      url: `http://127.0.0.1:${port}/cdn/expired?rkey=DEAD_1`,
      sourceForwardId: "FWD_CROSS_DEAD",
    });
    const resThumb = await qqMcp.prepareMedia(makeTurn(), { media_id: regThumb.mediaId });
    assert.equal(resThumb.ok, true, resThumb.text);
    assert.ok(resThumb.text.includes("仅从本机缓存恢复出视频首帧封面缩略图"), resThumb.text);
    assert.ok(resThumb.text.includes("_thumb.png"));

    // Case C: 跨群死链且本机无首帧缓存 -> 精准报告腾讯服务端 -5503007 过期原因，绝不再误导为“超出 24MB 上限”
    const regDead = mediaResolver.registerInboundMedia("group:200000002", {
      kind: "video",
      fileRef: `${md5CrossDeadNoThumb}.mp4`,
      url: `http://127.0.0.1:${port}/cdn/expired?rkey=DEAD_2`,
      sourceForwardId: "FWD_CROSS_DEAD",
    });
    const resDead = await qqMcp.prepareMedia(makeTurn(), { media_id: regDead.mediaId });
    assert.equal(resDead.ok, false);
    assert.ok(resDead.text.includes("-5503007"), resDead.text);
    assert.ok(resDead.text.includes("并非超出 24MB 体积上限"), resDead.text);
  } finally {
    server?.close();
    db.close();
    cleanupTmp(tmp);
  }
});
