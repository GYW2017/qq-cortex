import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  classifyGroupFileMediaKind,
  MediaResolver,
} from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";

function makeMinimalMp4Buffer(): Buffer {
  // 24-byte ftyp box ("isom") + 8-byte free box = 32 bytes valid MP4 header
  return Buffer.from(
    "000000186674797069736f6d0000020069736f6d69736f320000000866726565",
    "hex",
  );
}

function makeMinimalPngBuffer(): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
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
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td), 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(4, 0);
  ihdr.writeUInt32BE(4, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = zlib.deflateSync(Buffer.alloc(4 * (1 + 4 * 3)));
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", raw), chunk("IEND", Buffer.alloc(0))]);
}

test("v2.18.7: Group file .mp4/.png segments register as watchable vid_*/img_* media, auto-refresh expired FTN URLs via /get_group_file_url, and keep .zip group files isolated", async (t) => {
  assert.equal(classifyGroupFileMediaKind("44660887285-1-192.mp4"), "video");
  assert.equal(classifyGroupFileMediaKind("clip.MOV"), "video");
  assert.equal(classifyGroupFileMediaKind("record.webm"), "video");
  assert.equal(classifyGroupFileMediaKind("uncompressed_photo.PNG"), "image");
  assert.equal(classifyGroupFileMediaKind("archive.zip"), null);
  assert.equal(classifyGroupFileMediaKind("installer.exe"), null);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-grpfile-vid-"));
  fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
  fs.cpSync(
    path.resolve("config", "config.example.toml"),
    path.join(tmpRoot, "config", "config.toml"),
  );
  fs.cpSync(
    path.resolve("config", "persona", "agent.example.md"),
    path.join(tmpRoot, "config", "persona", "agent.md"),
  );
  fs.cpSync(
    path.resolve("config", "persona", "attention_rules.example.md"),
    path.join(tmpRoot, "config", "persona", "attention_rules.md"),
  );

  const configMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const mp4Bytes = makeMinimalMp4Buffer();
  const pngBytes = makeMinimalPngBuffer();
  const groupFileUrlCalls: Array<Record<string, unknown>> = [];

  const resolver = new MediaResolver({
    configMgr,
    db,
    agentHomeDir: path.join(tmpRoot, "agent-home"),
    fetchImpl: (async (urlInput: string | URL | Request, init?: RequestInit) => {
      const u = String(urlInput);
      if (u.endsWith("/get_group_file_url")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        groupFileUrlCalls.push(body);
        if (body.file_id === "/08be6bbc-9953-4259-9c4d-26f02ba7c1fa") {
          return new Response(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: { url: "https://gzc-download.ftn.qq.com/ftn_handler/fresh_mp4_token" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (body.file_id === "/11aa22bb-9953-4259-9c4d-26f02ba7c1fb") {
          return new Response(
            JSON.stringify({
              status: "ok",
              retcode: 0,
              data: { url: "https://gzc-download.ftn.qq.com/ftn_handler/fresh_png_token" },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
      }
      if (u.includes("expired_ftn_token")) {
        return new Response("Forbidden expired FTN rkey", { status: 403 });
      }
      if (u.includes("fresh_mp4_token")) {
        return new Response(new Uint8Array(mp4Bytes), {
          status: 200,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(mp4Bytes.length),
          },
        });
      }
      if (u.includes("fresh_png_token")) {
        return new Response(new Uint8Array(pngBytes), {
          status: 200,
          headers: { "content-type": "application/octet-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch,
  });

  const onebot = new OneBotClient({ configMgr, db, mediaResolver: resolver });
  const parseEvent = (onebot as unknown as {
    parseMessageEvent: (evt: Record<string, unknown>) => Promise<{
      renderedText: string;
      mediaIds: string[];
    } | null>;
  }).parseMessageEvent.bind(onebot);

  // 1. Group .mp4 file -> registered as vid_*
  const mp4Evt = await parseEvent({
    post_type: "message",
    message_type: "group",
    group_id: 200000001,
    message_id: 1253255016,
    user_id: 100000002,
    sender: { user_id: 100000002, nickname: "Alice" },
    message: [
      {
        type: "file",
        data: {
          name: "44660887285-1-192.mp4",
          file_id: "/08be6bbc-9953-4259-9c4d-26f02ba7c1fa",
          file_size: 18278982,
          url: "https://gzc-download.ftn.qq.com/ftn_handler/expired_ftn_token",
        },
      },
    ],
  });
  assert.ok(mp4Evt);
  assert.equal(mp4Evt!.mediaIds.length, 1);
  const vidId = mp4Evt!.mediaIds[0]!;
  assert.match(vidId, /^vid_/);
  assert.match(mp4Evt!.renderedText, /\[短视频\(id=vid_[^，]+，群文件 "44660887285-1-192\.mp4" 17\.43 MB/);

  // 2. Group .zip file -> NOT registered as mediaId (stays isolated text placeholder)
  const zipEvt = await parseEvent({
    post_type: "message",
    message_type: "group",
    group_id: 200000001,
    message_id: 1253255017,
    user_id: 100000002,
    sender: { user_id: 100000002, nickname: "Alice" },
    message: [
      {
        type: "file",
        data: {
          name: "bundle.zip",
          file_id: "/99be6bbc-9953-4259-9c4d-26f02ba7c1ff",
          file_size: 204800,
        },
      },
    ],
  });
  assert.ok(zipEvt);
  assert.equal(zipEvt!.mediaIds.length, 0);
  assert.match(zipEvt!.renderedText, /\[群文件: "bundle\.zip"/);

  // 3. Group .png file -> registered as img_* and auto-refreshes via /get_group_file_url on expired URL
  const pngEvt = await parseEvent({
    post_type: "message",
    message_type: "group",
    group_id: 200000001,
    message_id: 1253255018,
    user_id: 100000002,
    sender: { user_id: 100000002, nickname: "Alice" },
    message: [
      {
        type: "file",
        data: {
          name: "raw_screenshot.png",
          file_id: "/11aa22bb-9953-4259-9c4d-26f02ba7c1fb",
          file_size: pngBytes.length,
          url: "https://gzc-download.ftn.qq.com/ftn_handler/expired_ftn_token",
        },
      },
    ],
  });
  assert.ok(pngEvt);
  assert.equal(pngEvt!.mediaIds.length, 1);
  const imgId = pngEvt!.mediaIds[0]!;
  assert.match(imgId, /^img_/);

  // 4. Materialize both vidId and imgId (both recover from HTTP 403 expired FTN URL via /get_group_file_url!)
  const matVid = await resolver.materializeMedia(vidId, "group:200000001");
  assert.equal(matVid.ok, true, matVid.error);
  assert.ok(matVid.localPath && fs.existsSync(matVid.localPath));
  assert.equal(matVid.mimeHint, "video/mp4");

  const matImg = await resolver.materializeMedia(imgId, "group:200000001");
  assert.equal(matImg.ok, true, matImg.error);
  assert.ok(matImg.localPath && fs.existsSync(matImg.localPath));
  assert.equal(matImg.mimeHint, "image/png");

  assert.equal(groupFileUrlCalls.length, 2);
  assert.equal(groupFileUrlCalls[0]?.group_id, 200000001);
  assert.equal(groupFileUrlCalls[0]?.file_id, "/08be6bbc-9953-4259-9c4d-26f02ba7c1fa");
});
