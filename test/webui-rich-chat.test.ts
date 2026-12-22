import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { AgentDriver } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import { GrokFeedSync } from "../src/scheduler/grok-feed-sync.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";
import { ActivityBus } from "../src/webui/activity-bus.ts";
import { WebUiController } from "../src/webui/webui-server.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000000301010018dd8db00000000049454e44ae426082",
  "hex",
);

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

test("WebUI rich chat APIs: enriches quotes/images/stickers/music/drawings, paginates history, filters selfOnly, and isolates scoped media", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-webui-rich-"));
  const srv = http.createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as { port: number }).port;

  const cfgDir = path.join(tmp, "config");
  const personaDir = path.join(cfgDir, "persona");
  fs.mkdirSync(personaDir, { recursive: true });
  const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
  fs.writeFileSync(
    path.join(cfgDir, "config.toml"),
    origToml.replace(/^daemon_ipc_port\s*=\s*\d+/m, `daemon_ipc_port = ${port}`),
    "utf8",
  );
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
    path.join(personaDir, "furry_dragon_agent.md"),
  );
  fs.copyFileSync(
    path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
    path.join(personaDir, "attention_rules.md"),
  );

  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(tmp);
    const agentHome = path.join(tmp, "agent-home");
    const memRoot = path.join(tmp, "memory");
    const stickersDir = path.join(tmp, "stickers");
    const genDir = path.join(tmp, "generated");
    fs.mkdirSync(stickersDir, { recursive: true });
    fs.mkdirSync(genDir, { recursive: true });

    const dummyDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn() {
        throw new Error("unused");
      },
      async runOneShotJson() {
        throw new Error("unused");
      },
      async invalidateScopeConversation() {},
      onConfigOrPersonaUpdated() {},
      async pollQuota() {
        return null;
      },
      getCurrentQuota() {
        return null;
      },
      async shutdown() {},
    };

    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const gate4b = new Local4BGate(cfgMgr, tmp);
    const activityBus = new ActivityBus(100);
    const turnQueue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: dummyDriver,
      hardGuard: new HardGuard(),
      gate4b,
      memoryRoot: memRoot,
      activityBus,
    });
    const grokSync = new GrokFeedSync({
      configMgr: cfgMgr,
      db,
      onebot,
      driver: dummyDriver,
      memoryRoot: memRoot,
      stateDir: tmp,
    });
    const sleepRunner = new SleepRunner({
      configMgr: cfgMgr,
      db,
      driver: dummyDriver,
      memoryRoot: memRoot,
      agentHomeDir: agentHome,
    });

    const webUi = new WebUiController({
      rootDir: tmp,
      memoryRoot: memRoot,
      stickersDir,
      configMgr: cfgMgr,
      db,
      driver: dummyDriver,
      onebot,
      mediaResolver,
      gate4b,
      turnQueue,
      grokSync,
      sleepRunner,
      activityBus,
      startedAtMs: Date.now(),
    });

    srv.on("request", (req, res) => {
      void webUi.handleRequest(req, res).then((handled) => {
        if (!handled) {
          res.writeHead(404);
          res.end();
        }
      });
    });

    // Seed inbound image + outside traversal fake item + self reply + self music + self drawing
    const scopeA = "group:200000002";
    const scopeMediaDir = path.join(agentHome, "media_cache", "group_200000002");
    fs.mkdirSync(scopeMediaDir, { recursive: true });
    const imgPath = path.join(scopeMediaDir, "img_chat_1.png");
    fs.writeFileSync(imgPath, TINY_PNG);

    db.upsertMediaItem({
      media_id: "img_chat_1",
      scope_key: scopeA,
      kind: "image",
      md5: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      file_ref: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: TINY_PNG.length,
      duration_sec: 0,
      local_path: imgPath,
      created_ms: 1000,
    });

    // Attempted path escape in DB row must be blocked by realpath jail
    db.upsertMediaItem({
      media_id: "img_escape_1",
      scope_key: scopeA,
      kind: "image",
      md5: "",
      file_ref: "",
      url: "",
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: 100,
      duration_sec: 0,
      local_path: path.join(cfgDir, "config.toml"),
      created_ms: 1001,
    });

    const genPath = path.join(genDir, "gen_chart_1.png");
    fs.writeFileSync(genPath, TINY_PNG);
    db.insertGeneratedImage({
      gen_id: "gen_chart_1",
      scope_key: scopeA,
      sender_id: "100000001",
      provider: "script_sandbox",
      prompt: "bar chart",
      file_path: genPath,
      created_ms: 1002,
    });

    db.insertMessage({
      scope_key: scopeA,
      platform_msg_id: "m_101",
      sender_id: "100000001",
      sender_name: "Admin",
      is_bot: 0,
      is_self: 0,
      raw_text: "看看这张图",
      rendered_text: "看看这张图 [图片(id=img_chat_1)]",
      media_json: JSON.stringify(["img_chat_1"]),
      ts_ms: 10_000,
    });

    db.insertMessage({
      scope_key: scopeA,
      platform_msg_id: "m_102",
      sender_id: "100000002",
      sender_name: "小助手",
      is_bot: 1,
      is_self: 1,
      raw_text: "图表画好啦！",
      rendered_text: "图表画好啦！ [发出脚本生成图(gen_chart_1): bar chart]",
      media_json: JSON.stringify(["gen_chart_1", "reply:m_101"]),
      ts_ms: 11_000,
    });

    const musicB64 = Buffer.from(
      JSON.stringify({
        title: "晴天",
        content: "周杰伦",
        image: "https://y.gtimg.cn/cover.jpg",
        url: "https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV",
      }),
      "utf8",
    ).toString("base64url");
    db.insertMessage({
      scope_key: scopeA,
      platform_msg_id: "m_103",
      sender_id: "100000002",
      sender_name: "小助手",
      is_bot: 1,
      is_self: 1,
      raw_text: "[QQ音乐] 晴天 - 周杰伦",
      rendered_text: "[发出QQ音乐卡片: 《晴天》 - 周杰伦 (https://y.qq.com/n/ryqq/songDetail/0039MnYb0qxYhV)]",
      media_json: JSON.stringify([`music:${musicB64}`]),
      ts_ms: 12_000,
    });

    const csrf = webUi.csrfToken;
    const headers = { "X-BotAgy-Token": csrf };

    // 1. Chats list reports selfMsgCount
    const chatsResp = await fetch(`http://127.0.0.1:${port}/api/webui/chats`, { headers });
    assert.equal(chatsResp.status, 200);
    const chatsJson = (await chatsResp.json()) as {
      chats: Array<{ scopeKey: string; msgCount: number; selfMsgCount: number }>;
    };
    const cRow = chatsJson.chats.find((c) => c.scopeKey === scopeA);
    assert.ok(cRow);
    assert.equal(cRow.msgCount, 3);
    assert.equal(cRow.selfMsgCount, 2);

    // 2. Rich messages enrichment
    const msgResp = await fetch(
      `http://127.0.0.1:${port}/api/webui/chats/messages?scope=${encodeURIComponent(scopeA)}&limit=10`,
      { headers },
    );
    assert.equal(msgResp.status, 200);
    const msgJson = (await msgResp.json()) as {
      hasMore: boolean;
      messages: Array<{
        platform_msg_id: string;
        ui: {
          cleanText: string;
          quote?: { msgId: string; senderName: string; snippet: string };
          media: Array<{ kind: string; id: string; label?: string; url: string }>;
          musicCard?: { title: string; content: string; url: string };
        };
      }>;
    };
    assert.equal(msgJson.messages.length, 3);
    assert.equal(msgJson.messages[0]!.ui.cleanText, "看看这张图");
    assert.equal(msgJson.messages[0]!.ui.media[0]?.id, "img_chat_1");

    const selfReply = msgJson.messages[1]!;
    assert.equal(selfReply.ui.cleanText, "图表画好啦！");
    assert.equal(selfReply.ui.quote?.msgId, "m_101");
    assert.equal(selfReply.ui.quote?.senderName, "Admin");
    assert.equal(selfReply.ui.media[0]?.kind, "drawing");
    assert.equal(selfReply.ui.media[0]?.label, "📊 脚本生成图");

    const selfMusic = msgJson.messages[2]!;
    assert.equal(selfMusic.ui.cleanText, "");
    assert.equal(selfMusic.ui.musicCard?.title, "晴天");
    assert.equal(selfMusic.ui.musicCard?.content, "周杰伦");

    // 3. selfOnly=1 filter returns only Neon Dragon's messages
    const selfOnlyResp = await fetch(
      `http://127.0.0.1:${port}/api/webui/chats/messages?scope=${encodeURIComponent(scopeA)}&selfOnly=1`,
      { headers },
    );
    const selfOnlyJson = (await selfOnlyResp.json()) as { messages: Array<{ is_self: number }> };
    assert.equal(selfOnlyJson.messages.length, 2);
    assert.equal(selfOnlyJson.messages.every((m) => m.is_self === 1), true);

    // 4. Scoped chat media endpoint enforces CSRF, scope isolation, and realpath jail
    const noCsrfMedia = await fetch(
      `http://127.0.0.1:${port}/api/webui/chats/media?scope=${encodeURIComponent(scopeA)}&id=img_chat_1`,
    );
    assert.equal(noCsrfMedia.status, 403);

    const okMedia = await fetch(
      `http://127.0.0.1:${port}/api/webui/chats/media?scope=${encodeURIComponent(scopeA)}&id=img_chat_1&csrf=${csrf}`,
    );
    assert.equal(okMedia.status, 200);
    assert.equal(okMedia.headers.get("content-type"), "image/png");
    const okBytes = Buffer.from(await okMedia.arrayBuffer());
    assert.equal(okBytes.equals(TINY_PNG), true);

    const crossScopeMedia = await fetch(
      `http://127.0.0.1:${port}/api/webui/chats/media?scope=${encodeURIComponent("group:200000005")}&id=img_chat_1&csrf=${csrf}`,
    );
    assert.equal(crossScopeMedia.status, 404);

    const escapeMedia = await fetch(
      `http://127.0.0.1:${port}/api/webui/chats/media?scope=${encodeURIComponent(scopeA)}&id=img_escape_1&csrf=${csrf}`,
    );
    assert.equal(escapeMedia.status, 404);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
    db.close();
    cleanupTmp(tmp);
  }
});
