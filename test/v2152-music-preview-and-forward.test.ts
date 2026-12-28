import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { evaluateToolPolicy } from "../src/guard/tool-policy.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import {
  foldTraditionalMusicText,
  isSafeApplePreviewStreamUrl,
  QqMusicService,
} from "../src/qq/qq-music.ts";
import { HEAVY_WORKER_BLOCKED_MCP_TOOLS } from "../src/scheduler/heavy-task-manager.ts";

function createTestRoot(): string {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2152-"));
  fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
  fs.copyFileSync(
    path.resolve("config/persona/agent.example.md"),
    path.join(tmpRoot, "config", "persona", "agent.example.md"),
  );
  fs.copyFileSync(
    path.resolve("config/persona/attention_rules.example.md"),
    path.join(tmpRoot, "config", "persona", "attention_rules.example.md"),
  );
  const toml = fs
    .readFileSync(path.resolve("config/config.example.toml"), "utf8")
    .replace("outbound_enabled = false", "outbound_enabled = true");
  fs.writeFileSync(path.join(tmpRoot, "config", "config.example.toml"), toml, "utf8");
  return tmpRoot;
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    scopeKey: "group:200000001",
    turnId: "turn_v2152_1",
    procGen: "gen_v2152",
    conversationId: "conv_v2152",
    isGroup: true,
    triggerMsgId: "msg_100",
    triggerSenderId: "300000009",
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

test("foldTraditionalMusicText and isSafeApplePreviewStreamUrl enforce exact CDN domain and CJK artist matching", () => {
  assert.equal(foldTraditionalMusicText("周杰倫 陳奕迅 林俊傑 鄧紫棋"), "周杰伦 陈奕迅 林俊杰 邓紫棋");
  assert.equal(foldTraditionalMusicText("髮如雪 東風破 龍捲風"), "发如雪 东风破 龙卷风");

  assert.equal(
    isSafeApplePreviewStreamUrl(
      "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview221/v4/df/7b/58/sample.m4a",
    ),
    true,
  );
  assert.equal(
    isSafeApplePreviewStreamUrl("https://a1.mzstatic.com/us/r1000/012/Music/preview.m4a"),
    true,
  );
  assert.equal(
    isSafeApplePreviewStreamUrl("http://audio-ssl.itunes.apple.com/itunes-assets/sample.m4a"),
    false,
    "non-HTTPS must be rejected",
  );
  assert.equal(
    isSafeApplePreviewStreamUrl("https://evil.example.com/itunes.apple.com/sample.m4a"),
    false,
    "untrusted host must be rejected",
  );
  assert.equal(
    isSafeApplePreviewStreamUrl("https://audio-ssl.itunes.apple.com/itunes-assets/page.html"),
    false,
    "non-audio extension must be rejected",
  );
});

test("VIP-locked QQ Music song automatically attaches official iTunes 30s preview stream and rejects cover/untrusted mismatches", async () => {
  const tmpRoot = createTestRoot();
  try {
    const cfgMgr = new ConfigManager(tmpRoot, { preferExample: true, skipAgentMirrorSync: true });
    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const stateDir = path.join(tmpRoot, "state");

    let itunesMode: "official_match" | "wrong_singer_cover" | "evil_domain" = "official_match";
    const OFFICIAL_PREVIEW =
      "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview221/v4/df/7b/58/qilixiang_30s.m4a";

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("u.y.qq.com/cgi-bin/musicu.fcg")) {
        // Search returns VIP-locked 七里香, Vkey returns empty purl (no VIP cookie)
        return new Response(
          JSON.stringify({
            req: {
              data: {
                body: {
                  song: {
                    list: [
                      {
                        id: 97773,
                        mid: "004Z8Ihr0JIu5s",
                        name: "七里香",
                        singer: [{ name: "周杰伦", mid: "0025NhlN2yWrP4" }],
                        album: { name: "七里香", mid: "003DFRzD192KKD" },
                        pay: { pay_play: 1 },
                      },
                    ],
                  },
                },
              },
            },
            req_0: {
              data: {
                sip: ["https://ws.stream.qqmusic.qq.com/"],
                midurlinfo: [{ songmid: "004Z8Ihr0JIu5s", purl: "" }],
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }

      if (url.includes("itunes.apple.com/search")) {
        const results =
          itunesMode === "official_match"
            ? [
                {
                  trackName: "七里香 (伴奏)",
                  artistName: "周杰倫",
                  previewUrl:
                    "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview221/inst.m4a",
                },
                {
                  trackName: "七里香",
                  artistName: "周杰倫",
                  collectionName: "七里香",
                  previewUrl: OFFICIAL_PREVIEW,
                },
              ]
            : itunesMode === "wrong_singer_cover"
              ? [
                  {
                    trackName: "七里香",
                    artistName: "路人翻唱歌手",
                    previewUrl: OFFICIAL_PREVIEW,
                  },
                ]
              : [
                  {
                    trackName: "七里香",
                    artistName: "周杰倫",
                    previewUrl: "https://untrusted-cdn.example.net/qilixiang.m4a",
                  },
                ];
        return new Response(JSON.stringify({ resultCount: results.length, results }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response("not found", { status: 404 });
    };

    const qqMusic = new QqMusicService(stateDir, mockFetch);
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmpRoot, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const sentGroupSegments: OneBotSegment[][] = [];
    onebot.sendGroupSegments = async (_gid, segs) => {
      sentGroupSegments.push(segs);
      return { ok: true, messageId: `msg_music_${sentGroupSegments.length}` };
    };

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmpRoot, "stickers"),
      qqMusic,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmpRoot, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    // 1. qq_prepare_music_card returns official 30s preview stream & marks is_official_preview
    const turn1 = makeTurn({ turnId: "turn_music_1" });
    const prep = await router.dispatchToolCall(turn1, "qq_prepare_music_card", {
      query: "七里香",
      singer: "周杰伦",
    });
    assert.equal(prep.isError, false, prep.text);
    assert.ok(prep.text.includes(OFFICIAL_PREVIEW));
    assert.ok(prep.text.includes('"is_official_preview": true'));
    assert.ok(prep.text.includes("周杰伦 · 30s官方试听"));

    // 2. Direct qq_send_music uses type="custom" so SnowLuma signs the playable preview stream card
    const send1 = await router.dispatchToolCall(turn1, "qq_send_music", {
      query: "七里香",
      singer: "周杰伦",
    });
    assert.equal(send1.isError, false, send1.text);
    assert.ok(send1.text.includes("30 秒官方正版试听流"));
    assert.equal(sentGroupSegments.length, 1);
    const cardData = sentGroupSegments[0]![0]!.data;
    assert.equal(cardData.type, "custom");
    assert.equal(cardData.title, "七里香");
    assert.equal(cardData.content, "周杰伦 · 30s官方试听");
    assert.equal(cardData.audio, OFFICIAL_PREVIEW);
    assert.equal(cardData.url, "https://y.qq.com/n/ryqq/songDetail/004Z8Ihr0JIu5s");

    // 3. Cover singer mismatch must NOT impersonate original artist; falls back cleanly to jumpUrl
    itunesMode = "wrong_singer_cover";
    const ownerTurn2 = makeTurn({
      turnId: "turn_music_2",
      triggerSenderId: cfgMgr.snapshot.config.bot.owner_qq,
    });
    const prepCover = await router.dispatchToolCall(ownerTurn2, "qq_prepare_music_card", {
      query: "七里香",
      singer: "周杰伦",
    });
    assert.equal(prepCover.isError, false);
    assert.ok(!prepCover.text.includes(OFFICIAL_PREVIEW));
    assert.ok(prepCover.text.includes('"has_direct_stream": false'));

    // 4. Untrusted preview URL domain must be rejected
    itunesMode = "evil_domain";
    const prepEvil = await router.dispatchToolCall(ownerTurn2, "qq_prepare_music_card", {
      query: "七里香",
      singer: "周杰伦",
    });
    assert.equal(prepEvil.isError, false);
    assert.ok(!prepEvil.text.includes("untrusted-cdn.example.net"));
    assert.ok(prepEvil.text.includes('"has_direct_stream": false'));

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("qq_send_forward delivers controlled merged-forward cards, locks self identity, blocks leaks, and honors policies", async () => {
  const tmpRoot = createTestRoot();
  try {
    const cfgMgr = new ConfigManager(tmpRoot, { preferExample: true, skipAgentMirrorSync: true });
    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const stateDir = path.join(tmpRoot, "state");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmpRoot, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

    const groupForwards: Array<{ groupId: string; nodes: unknown[]; meta: unknown }> = [];
    const privateForwards: Array<{ userId: string; nodes: unknown[]; meta: unknown }> = [];
    onebot.sendGroupForwardNodes = async (groupId, nodes, meta) => {
      groupForwards.push({ groupId, nodes, meta });
      return { ok: true, messageId: `fwd_grp_${groupForwards.length}`, forwardId: "res_1" };
    };
    onebot.sendPrivateForwardNodes = async (userId, nodes, meta) => {
      privateForwards.push({ userId, nodes, meta });
      return { ok: true, messageId: `fwd_prv_${privateForwards.length}`, forwardId: "res_2" };
    };

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmpRoot, "stickers"),
      qqMusic: new QqMusicService(stateDir),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmpRoot, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    // 1. Background heavy workers must be blocked from calling qq_send_forward directly
    assert.equal(HEAVY_WORKER_BLOCKED_MCP_TOOLS.has("qq_send_forward"), true);
    const heavyTurn = makeTurn({ turnId: "turn_heavy_fwd", isHeavyBackgroundWorker: true });
    const heavyBlocked = await router.dispatchToolCall(heavyTurn, "qq_send_forward", {
      nodes: ["后台分身越权测试"],
    });
    assert.equal(heavyBlocked.isError, true);

    // 2. Credential leak & local workspace path leak inside forward nodes must be blocked before sending
    const turnLeak = makeTurn({ turnId: "turn_fwd_leak" });
    const syntheticToken = ["sk", "proj", "A9b8C7d6E5f4G3h2J1k0L9m8N7p6Q5r4S3t2"].join("-");
    const credLeakRes = await router.dispatchToolCall(turnLeak, "qq_send_forward", {
      title: "配置示例",
      nodes: ["第一段正常内容", `第二段夹带真密钥 ${syntheticToken}`],
    });
    assert.equal(credLeakRes.isError, true);
    assert.equal(groupForwards.length, 0);

    const pathLeakRes = await router.dispatchToolCall(turnLeak, "qq_send_forward", {
      nodes: ["内部路径 C:\\workspace\\bot-agy\\agent-home\\secret.txt"],
    });
    assert.equal(pathLeakRes.isError, true);
    assert.equal(groupForwards.length, 0);

    // 3. Valid multi-section code & long report sends cleanly, locks node sender to self_qq + primary_name
    const turnOk = makeTurn({ turnId: "turn_fwd_ok" });
    const okRes = await router.dispatchToolCall(turnOk, "qq_send_forward", {
      title: "Python 异步并发对比与完整脚本",
      summary: "共 2 段代码与说明，点击展开",
      nodes: [
        "1. 核心差异说明：\nasyncio 适合高并发 IO，ProcessPoolExecutor 适合 CPU 密集计算。" + "详".repeat(820),
        "```python\nimport asyncio\nasync def main():\n    await asyncio.sleep(1)\nasyncio.run(main())\n```",
      ],
    });
    assert.equal(okRes.isError, false, okRes.text);
    assert.equal(groupForwards.length, 1);
    assert.equal(turnOk.outboundBubbles, 1);

    const sentNodes = groupForwards[0]!.nodes as Array<{
      type: string;
      data: { user_id: number; nickname: string; content: Array<{ type: string; data: { text: string } }> };
    }>;
    assert.equal(sentNodes.length, 2);
    assert.equal(sentNodes[0]!.data.user_id, Number(cfgMgr.snapshot.config.bot.self_qq));
    assert.equal(sentNodes[0]!.data.nickname, cfgMgr.snapshot.config.bot.primary_name);
    assert.ok(sentNodes[1]!.data.content[0]!.data.text.includes("asyncio.run(main())"));

    // Self-message summary persisted into SQLite for conversation continuity
    const stored = db.getRecentMessages("group:200000001", 5);
    assert.ok(stored.some((m) => m.is_self === 1 && m.rendered_text.includes("发出合并转发卡片")));

    // 4. Private chat forward & ToolPolicy group/global "forward" capability switch
    const dmTurn = makeTurn({
      turnId: "turn_fwd_dm",
      scopeKey: "private:300000009",
      isGroup: false,
    });
    const dmRes = await router.dispatchToolCall(dmTurn, "qq_send_forward", {
      nodes: ["私聊长文整理节点一"],
    });
    assert.equal(dmRes.isError, false, dmRes.text);
    assert.equal(privateForwards.length, 1);

    cfgMgr.snapshot.config.tools_policy.disabled.push("forward");
    assert.equal(
      evaluateToolPolicy(cfgMgr.snapshot.config, "group:200000001", "qq_send_forward").allowed,
      false,
    );

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
