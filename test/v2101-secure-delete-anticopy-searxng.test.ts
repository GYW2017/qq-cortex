import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { searxngWebSearch, validatePublicSearchQuery } from "../src/drivers/searxng-search.ts";
import type { AgentDriver } from "../src/drivers/types.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { isLazyVerbatimUtteranceCopy } from "../src/memory/person-doc.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import type { OneBotClient } from "../src/qq/onebot-client.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";
import { isStrictLoopbackHttpUrl, loopbackHttpRequest } from "../src/security/loopback-http.ts";

function createTempWorkspace(extraToml = ""): {
  rootDir: string;
  dbPath: string;
  configMgr: ConfigManager;
  db: RuntimeDB;
  cleanup: () => void;
} {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-v2101-"));
  fs.mkdirSync(path.join(rootDir, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "memory", "public"), { recursive: true });
  fs.mkdirSync(path.join(rootDir, "agent-home"), { recursive: true });

  const baseToml = fs.readFileSync(
    path.join(process.cwd(), "config", "config.example.toml"),
    "utf8",
  );
  let patchedToml = baseToml;
  if (extraToml.trim()) {
    const baseObj = parseToml(baseToml) as Record<string, unknown>;
    const extraObj = parseToml(extraToml) as Record<string, unknown>;
    for (const [k, v] of Object.entries(extraObj)) {
      if (v && typeof v === "object" && !Array.isArray(v) && baseObj[k] && typeof baseObj[k] === "object") {
        baseObj[k] = { ...(baseObj[k] as Record<string, unknown>), ...(v as Record<string, unknown>) };
      } else {
        baseObj[k] = v;
      }
    }
    patchedToml = stringifyToml(baseObj);
  }
  fs.writeFileSync(path.join(rootDir, "config", "config.toml"), patchedToml, "utf8");
  fs.copyFileSync(
    path.join(process.cwd(), "config", "persona", "agent.example.md"),
    path.join(rootDir, "config", "persona", "agent.md"),
  );
  fs.copyFileSync(
    path.join(process.cwd(), "config", "persona", "attention_rules.example.md"),
    path.join(rootDir, "config", "persona", "attention_rules.md"),
  );

  const configMgr = new ConfigManager(rootDir, { skipAgentMirrorSync: true });
  const dbPath = path.join(rootDir, "data", "runtime.sqlite");
  const db = new RuntimeDB(dbPath);
  return {
    rootDir,
    dbPath,
    configMgr,
    db,
    cleanup: () => {
      try {
        configMgr.stopWatch();
        db.close();
        fs.rmSync(rootDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup race on Windows
      }
    },
  };
}

test("v2.10.1-1: SQLite PRAGMA secure_delete=ON physically zeroes recalled message secrets & pre-recalled tombstones on disk", (t) => {
  const ws = createTempWorkspace();
  t.after(ws.cleanup);

  const pragmaRow = ws.db.db.prepare("PRAGMA secure_delete").get() as { secure_delete?: number };
  assert.equal(pragmaRow.secure_delete, 1, "RuntimeDB must enable PRAGMA secure_delete = ON");

  const memDbPath = path.join(ws.rootDir, "data", "memory_index.sqlite");
  const memMcp = new MemoryMcpService(path.join(ws.rootDir, "memory"), "10001", memDbPath);
  memMcp.close();

  const canarySecret = "CANARY_RECALL_SECRET_9918273645_XYZ";
  ws.db.insertMessage({
    scope_key: "group:200000001",
    platform_msg_id: "m_secret_1",
    sender_id: "30001",
    sender_name: "误发群友",
    is_bot: 0,
    is_self: 0,
    raw_text: `哎呀发错密钥了 ${canarySecret}`,
    rendered_text: `哎呀发错密钥了 ${canarySecret}`,
    media_json: "[]",
    ts_ms: Date.now(),
  });
  ws.db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  assert.equal(
    fs.readFileSync(ws.dbPath).includes(Buffer.from(canarySecret, "utf8")),
    true,
    "Sanity check: canary exists in SQLite main file before recall",
  );

  // Recall the message and truncate WAL -> secure_delete=ON + payload wipe must physically erase canary from SQLite pages!
  assert.equal(ws.db.markMessageRecalled("group:200000001", "m_secret_1"), true);
  ws.db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  assert.equal(
    fs.readFileSync(ws.dbPath).includes(Buffer.from(canarySecret, "utf8")),
    false,
    "PRAGMA secure_delete=ON + recall payload wipe must physically zero out recalled plaintext on disk",
  );

  // Pre-recalled message (tombstone arrived before slow quote resolution) must never write plaintext either
  const preCanary = "PRE_RECALLED_TOMBSTONE_SECRET_776655";
  ws.db.markMessageRecalled("group:200000001", "m_pre_recalled");
  ws.db.insertMessage({
    scope_key: "group:200000001",
    platform_msg_id: "m_pre_recalled",
    sender_id: "30001",
    sender_name: "误发群友",
    is_bot: 0,
    is_self: 0,
    raw_text: preCanary,
    rendered_text: preCanary,
    media_json: "[]",
    ts_ms: Date.now(),
  });
  ws.db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  assert.equal(
    fs.readFileSync(ws.dbPath).includes(Buffer.from(preCanary, "utf8")),
    false,
    "Pre-recalled tombstone hit must never persist secret plaintext",
  );
});

test("v2.10.1-2: isLazyVerbatimUtteranceCopy & SleepRunner reject lazy full-sentence copies while accepting distilled third-person traits", async (t) => {
  const utterances = [
    {
      platform_msg_id: "101",
      raw_text: "我平时主力用 Rust 写异步网络服务和嵌入式裸机驱动",
      rendered_text: "我平时主力用 Rust 写异步网络服务和嵌入式裸机驱动",
    },
  ];

  // Properly abstracted traits pass
  assert.equal(
    isLazyVerbatimUtteranceCopy(
      "- 主力使用 Rust 开发异步网络服务与嵌入式驱动",
      utterances,
      "主力用 Rust 写异步网络服务",
    ).isVerbatimCopy,
    false,
  );
  // Short address preference passes
  assert.equal(
    isLazyVerbatimUtteranceCopy("叫他阿龙", utterances, "以后叫我阿龙就行", { allowShortNames: true })
      .isVerbatimCopy,
    false,
  );

  // Lazy verbatim full-sentence copy is rejected
  const lazyFull = isLazyVerbatimUtteranceCopy(
    "- 他说：我平时主力用 Rust 写异步网络服务和嵌入式裸机驱动",
    utterances,
    "我平时主力用 Rust 写异步网络服务和嵌入式裸机驱动",
  );
  assert.equal(lazyFull.isVerbatimCopy, true);

  // Lazy quoted >=12-char excerpt copy is rejected
  const lazyQuoted = isLazyVerbatimUtteranceCopy(
    '- 群友曾表示“主力用 Rust 写异步网络服务和嵌入式”',
    utterances,
    "主力用 Rust 写异步网络服务和嵌入式",
  );
  assert.equal(lazyQuoted.isVerbatimCopy, true);

  // End-to-end SleepRunner verification: lazy verbatim person card is isolated to review_pending while valid sibling succeeds
  const ws = createTempWorkspace();
  t.after(ws.cleanup);

  const nowMs = Date.now();
  for (let i = 1; i <= 4; i++) {
    ws.db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: `m_${i}`,
      sender_id: i % 2 === 1 ? "70001" : "70002",
      sender_name: i % 2 === 1 ? "甲" : "乙",
      is_bot: 0,
      is_self: 0,
      raw_text:
        i === 1
          ? "我今天下午刚去楼下买了一杯超浓冰美式提神写代码"
          : i === 2
            ? "我周末准备去焊接一块新买的分体客制化键盘"
            : `顺便继续聊架构细节 #${i}`,
      rendered_text:
        i === 1
          ? "我今天下午刚去楼下买了一杯超浓冰美式提神写代码"
          : i === 2
            ? "我周末准备去焊接一块新买的分体客制化键盘"
            : `顺便继续聊架构细节 #${i}`,
      media_json: "[]",
      ts_ms: nowMs - (10 - i) * 1000,
    });
  }
  ws.db.upsertScopeSession({
    scope_key: "group:200000001",
    conversation_id: "conv_distill_test",
    model_id: "gemini-4-carbon-high",
    persona_hash: "h1",
    last_context_tokens: 999999,
    cumulative_input_tokens: 999999,
    last_active_ms: nowMs - 120_000,
    last_sleep_ms: 0,
  });

  const mockDriver = {
    backend: "agy",
    getCurrentQuota: () => null,
    invalidateScopeConversation: async () => {},
    runOneShotJson: async <T>() =>
      ({
        group_working_note: "群友围绕日常编码习惯与客制化分体键盘组装进行了交流。",
        people_updates: [
          {
            // Lazy verbatim copy of 70001's 23-char utterance!
            qq: "70001",
            display_name: "甲",
            basic_impression: "- 他原话说：“我今天下午刚去楼下买了一杯超浓冰美式提神写代码”",
            group_note: "- 我今天下午刚去楼下买了一杯超浓冰美式提神写代码",
            evidence_excerpt: "我今天下午刚去楼下买了一杯超浓冰美式提神写代码",
          },
          {
            // Properly distilled third-person summary of 70002!
            qq: "70002",
            display_name: "乙",
            basic_impression: "- 客制化分体键盘爱好者，具备动手焊接组装能力。",
            group_note: "- 常在群里分享分体键盘硬件折腾经验。",
            evidence_excerpt: "焊接一块新买的分体客制化键盘",
          },
        ],
        diary_entry: "",
      }) as unknown as T,
  } as unknown as AgentDriver;

  const runner = new SleepRunner({
    configMgr: ws.configMgr,
    db: ws.db,
    driver: mockDriver,
    memoryRoot: path.join(ws.rootDir, "memory"),
    agentHomeDir: path.join(ws.rootDir, "agent-home"),
  });
  await runner.tick();

  assert.equal(
    fs.existsSync(path.join(ws.rootDir, "memory", "public", "people", "70001.md")),
    false,
    "Lazy verbatim copy person update must be rejected and isolated",
  );
  const p2Md = fs.readFileSync(
    path.join(ws.rootDir, "memory", "public", "people", "70002.md"),
    "utf8",
  );
  assert.match(p2Md, /客制化分体键盘爱好者/);
});

test("v2.10.1-3: loopbackHttpRequest enforces strict loopback/no-redirect/no-proxy & searxngWebSearch + qq_searxng_search work end-to-end", async (t) => {
  assert.equal(isStrictLoopbackHttpUrl("http://127.0.0.1:18794/search?q=ts"), true);
  assert.equal(isStrictLoopbackHttpUrl("http://localhost:18794/search"), true);
  assert.equal(isStrictLoopbackHttpUrl("https://example.com/search"), false);
  assert.equal(isStrictLoopbackHttpUrl("http://user:pass@127.0.0.1:18794/"), false);
  assert.equal(isStrictLoopbackHttpUrl("http://192.168.1.10:18794/"), false);

  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    if (u.pathname === "/redirect") {
      res.writeHead(302, { Location: "https://evil.example/steal" });
      res.end();
      return;
    }
    if (u.pathname === "/search") {
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          results: [
            {
              title: "Node.js 24 Native SQLite Documentation",
              url: "https://nodejs.org/api/sqlite.html?utm_source=test",
              content: "Official documentation for node:sqlite built-in module.",
              publishedDate: "2026-10-01",
            },
            {
              // Internal IP result must be stripped out!
              title: "Intranet Admin",
              url: "http://192.168.1.1/admin",
              content: "Should never appear",
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const port = (server.address() as { port: number }).port;

  // Redirect must be blocked immediately
  await assert.rejects(
    () => loopbackHttpRequest({ url: `http://127.0.0.1:${port}/redirect` }),
    /LOOPBACK_REDIRECT_BLOCKED/,
  );

  // Poison HTTP_PROXY temporarily to prove loopbackHttpRequest (agent:false) ignores global env proxies
  const prevProxy = process.env.HTTP_PROXY;
  process.env.HTTP_PROXY = "http://127.0.0.1:1";
  try {
    const sr = await searxngWebSearch({
      port,
      query: "Node.js 24 sqlite",
      maxResults: 5,
    });
    assert.equal(sr.items.length, 1, "Must keep public HTTPS result and strip LAN IP result");
    assert.equal(sr.items[0]?.url, "https://nodejs.org/api/sqlite.html");
  } finally {
    if (prevProxy === undefined) delete process.env.HTTP_PROXY;
    else process.env.HTTP_PROXY = prevProxy;
  }

  // Sensitive query containing QQ number or API key is blocked before hitting SearXNG
  const mockKeyLike = ["sk", "proj", "1234567890abcdef"].join("-");
  assert.equal(validatePublicSearchQuery("群号 200000001 聊天记录").ok, false);
  assert.equal(validatePublicSearchQuery(mockKeyLike).ok, false);

  // Verify qq_searxng_search visibility gating (hidden on default, visible on searxng_first)
  const wsDefault = createTempWorkspace();
  t.after(wsDefault.cleanup);
  const wsSearx = createTempWorkspace(`
[search]
provider = "searxng_first"
searxng_port = ${port}
max_results = 5
`);
  t.after(wsSearx.cleanup);

  const mockOnebot = {
    sendGroupSegments: async () => ({ ok: true, messageId: "1" }),
    sendPrivateSegments: async () => ({ ok: true, messageId: "1" }),
    getGroupMemberMap: async () => new Map(),
  } as unknown as OneBotClient;

  const makeRouter = (w: ReturnType<typeof createTempWorkspace>) =>
    new DaemonMcpRouter({
      qqMcp: new QqMcpService({
        configMgr: w.configMgr,
        db: w.db,
        onebot: mockOnebot,
        mediaResolver: new MediaResolver({
          configMgr: w.configMgr,
          db: w.db,
          agentHomeDir: path.join(w.rootDir, "agent-home"),
        }),
        stickersDir: path.join(w.rootDir, "stickers"),
      }),
      memoryMcp: new MemoryMcpService(
        path.join(w.rootDir, "memory"),
        w.configMgr.snapshot.config.bot.owner_qq,
        path.join(w.rootDir, "data", "memory_index.sqlite"),
      ),
      lifeMcp: new LifeMcpService(w.db, new Local4BGate(w.configMgr, path.join(w.rootDir, "state"))),
    });

  const routerDefault = makeRouter(wsDefault);
  const routerSearx = makeRouter(wsSearx);
  assert.equal(
    routerDefault.getTools("group:200000001").some((x) => x.name === "qq_searxng_search"),
    false,
    "qq_searxng_search must stay hidden when search.provider = default",
  );
  assert.equal(
    routerSearx.getTools("group:200000001").some((x) => x.name === "qq_searxng_search"),
    true,
    "qq_searxng_search becomes visible when search.provider = searxng_first",
  );

  const turn: ActiveTurnAuth = {
    scopeKey: "group:200000001",
    turnId: "t_searx",
    procGen: "pg_searx",
    conversationId: "conv_searx",
    isGroup: true,
    triggerMsgId: "501",
    triggerSenderId: "30001",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
  };
  const out = await routerSearx.dispatchToolCall(turn, "qq_searxng_search", {
    query: "Node.js 24 sqlite",
  });
  assert.equal(out.isError, false);
  assert.match(out.text, /Node\.js 24 Native SQLite Documentation/);
});
