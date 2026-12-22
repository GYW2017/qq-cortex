import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { DrawingManager } from "../src/drawing/image-provider.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "../src/drivers/types.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import {
  GrokFeedSync,
  isQqGroupSilentDropError,
  stripQqGroupSensitiveMorningBullets,
} from "../src/scheduler/grok-feed-sync.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    /* ignore */
  }
}

function makeMockDriver(onOneShot?: (prompt: string) => unknown): AgentDriver {
  return {
    backend: "agy",
    targetChatModel: "gemini-4-neon-high",
    async executeTurn(): Promise<TurnExecutionResult> {
      return {
        conversationId: "conv_news_test",
        monologueText: "ok",
        lastStepContextTokens: 1000,
        cumulativeInputTokens: 1000,
        durationMs: 10,
        timedOut: false,
      };
    },
    async runOneShotJson<T>(promptText: string): Promise<T> {
      if (onOneShot) {
        return (await onOneShot(promptText)) as T;
      }
      return {} as T;
    },
    async invalidateScopeConversation(): Promise<void> {},
    async pollQuota(): Promise<QuotaStatus | null> {
      return null;
    },
    getCurrentQuota(): QuotaStatus | null {
      return null;
    },
    onConfigOrPersonaUpdated(): void {},
    async shutdown(): Promise<void> {},
  };
}

test("1. stripQqGroupSensitiveMorningBullets & GrokFeedSync auto-push recover from QQ group silent drop and reuse sanitized brief for subsequent groups", async () => {
  assert.equal(
    isQqGroupSilentDropError(
      "group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying",
    ),
    true,
  );
  assert.equal(isQqGroupSilentDropError("The operation was aborted due to timeout"), false);
  assert.equal(isQqGroupSilentDropError("fetch failed: ECONNREFUSED"), false);

  const sampleBrief = [
    "【今日要闻】",
    "1. 美参议院约 1 万亿美元《国防授权法》罕见搁浅，打破连续 65 年通过纪录。",
    "2. SpaceX 因地面系统与燃料泄漏推迟“星舰”第 16 次试飞。",
    "3. 共同社披露日本曾请美方在迈阿密 G20 峰会安排高市早苗就座于习近平附近。",
    "4. 世界人工智能合作组织（WAICO）在沪正式投入实体化运行。",
    "",
    "【AI 专题】",
    "1. OpenAI 在公开数学仓库提交 4 篇约 2,569 页手稿，声称证明 BSD 秩猜想等难题。",
    "2. 微软 CEO 纳德拉警示“AI 攻防不对称”。",
  ].join("\n");

  const stripped = stripQqGroupSensitiveMorningBullets(sampleBrief, "strict");
  assert.equal(stripped.removedBullets.length, 1);
  assert.ok(stripped.removedBullets[0]!.includes("习近平"));
  assert.equal(stripped.remainingBullets, 5);
  assert.ok(!stripped.sanitizedText.includes("习近平"));
  // 验证剔除第 3 条后，原第 4 条自动重编号为 3.
  assert.ok(stripped.sanitizedText.includes("3. 世界人工智能合作组织（WAICO）在沪正式投入实体化运行。"));
  assert.ok(!stripped.sanitizedText.includes("4. 世界人工智能合作组织"));

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-news-fallback-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
    const feedPath = path.join(tmp, "feed.json");
    const nowSec = Math.floor(Date.now() / 1000);
    const todayStr = new Date(nowSec * 1000).toLocaleDateString("sv-SE");

    const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
    const patchedToml = origToml
      .replace(/(\[grok_sync\][\s\S]*?)enabled\s*=\s*false/, "$1enabled = true")
      .replace(/feed_json_path\s*=\s*"[^"]*"/, `feed_json_path = "${feedPath.replace(/\\/g, "/")}"`)
      .replace(
        /auto_brief_groups\s*=\s*\[[^\]]*\]/,
        'auto_brief_groups = [ "200000001", "200000002" ]',
      );
    fs.writeFileSync(path.join(tmp, "config", "config.toml"), patchedToml, "utf8");
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
      path.join(tmp, "config", "persona", "furry_dragon_agent.md"),
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
      path.join(tmp, "config", "persona", "attention_rules.md"),
    );

    const rawFullNews = [
      `# 每日热讯（${todayStr}）`,
      "## 今日要闻",
      "- **美参议院约 1 万亿美元《国防授权法》罕见搁浅**：未达 60 票推进门槛。",
      "- **共同社披露日本曾请美方在迈阿密 G20 峰会安排高市早苗就座于习近平附近**：外交消息披露。",
      "- **SpaceX 因地面系统与燃料泄漏推迟“星舰”第 16 次试飞**：推迟至备用窗口。",
      "## AI 专题",
      "- **世界人工智能合作组织（WAICO）在沪正式投入实体化运行**：上海正式启动。",
      "## 值得继续看",
      "- **SpaceX“星舰”第 16 次试飞备用窗口能否升空**：值得关注。",
    ].join("\n");

    fs.writeFileSync(
      feedPath,
      JSON.stringify({
        surfing: [
          {
            ts: nowSec,
            category: "今日热讯",
            title: "每日热讯",
            summary: "摘要",
            full_content: rawFullNews,
          },
        ],
      }),
      "utf8",
    );

    const cfgMgr = new ConfigManager(tmp);
    const memRoot = path.join(tmp, "memory");
    const stateDir = path.join(tmp, "state");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

    const groupSendAttempts: Array<{ gid: string; text: string; ok: boolean }> = [];
    onebot.sendGroupSegments = async (gid: string, segments: OneBotSegment[]) => {
      const text = segments.map((s) => String(s.data?.text ?? "")).join("");
      if (text.includes("习近平")) {
        groupSendAttempts.push({ gid, text, ok: false });
        return {
          ok: false,
          messageId: "",
          error:
            "group message delivery was not confirmed: QQ returned no message receipt; check the conversation before retrying",
        };
      }
      groupSendAttempts.push({ gid, text, ok: true });
      return { ok: true, messageId: `ok_${gid}_${groupSendAttempts.length}` };
    };

    const sync = new GrokFeedSync({
      configMgr: cfgMgr,
      db,
      onebot,
      driver: makeMockDriver(),
      memoryRoot: memRoot,
      stateDir,
    });

    await sync.syncFeedOnce();

    // Group 1: Attempt 1 blocked -> Tier 1 stripped sensitive bullet -> Attempt 2 succeeded!
    // Group 2: Directly reused sanitized text -> Attempt 1 succeeded immediately (total 3 calls, only 1 blocked)!
    assert.equal(groupSendAttempts.length, 3);
    assert.equal(groupSendAttempts[0]!.gid, "200000001");
    assert.equal(groupSendAttempts[0]!.ok, false);
    assert.equal(groupSendAttempts[1]!.gid, "200000001");
    assert.equal(groupSendAttempts[1]!.ok, true);
    assert.ok(!groupSendAttempts[1]!.text.includes("习近平"));
    assert.ok(groupSendAttempts[1]!.text.includes("2. SpaceX 因地面系统与燃料泄漏推迟“星舰”第 16 次试飞。"));

    assert.equal(groupSendAttempts[2]!.gid, "200000002");
    assert.equal(groupSendAttempts[2]!.ok, true);
    assert.ok(!groupSendAttempts[2]!.text.includes("习近平"));

    // 落盘缓存文件也同步刷新为已脱敏版本，供后续群友点播复用
    const cachedBrief = fs.readFileSync(
      path.join(memRoot, "public", "surfing", `group_brief_${todayStr}.md`),
      "utf8",
    );
    assert.ok(!cachedBrief.includes("习近平"));
    assert.equal(db.getRecentMessages("group:200000001", 5).length, 1);
    assert.equal(db.getRecentMessages("group:200000002", 5).length, 1);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Tier-2 model-assisted fallback, owner DM alert on unrecoverable block, and qq_send_morning_news timeout non-retry invariant", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "bot-agy-news-tier2-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
    const feedPath = path.join(tmp, "feed.json");
    const nowSec = Math.floor(Date.now() / 1000);
    const todayStr = new Date(nowSec * 1000).toLocaleDateString("sv-SE");

    const origToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
    const patchedToml = origToml
      .replace(/(\[grok_sync\][\s\S]*?)enabled\s*=\s*false/, "$1enabled = true")
      .replace(/feed_json_path\s*=\s*"[^"]*"/, `feed_json_path = "${feedPath.replace(/\\/g, "/")}"`)
      .replace(/auto_brief_groups\s*=\s*\[[^\]]*\]/, 'auto_brief_groups = [ "200000001" ]');
    fs.writeFileSync(path.join(tmp, "config", "config.toml"), patchedToml, "utf8");
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "agent.example.md"),
      path.join(tmp, "config", "persona", "furry_dragon_agent.md"),
    );
    fs.copyFileSync(
      path.join(PROJECT_ROOT, "config", "persona", "attention_rules.example.md"),
      path.join(tmp, "config", "persona", "attention_rules.md"),
    );

    const rawFullNews = [
      `# 每日热讯（${todayStr}）`,
      "## 今日要闻",
      "- **某罕见生僻暗语词条XYZ99触发群风控**：详情描述。",
      "- **NVIDIA 发布新一代驱动优化帧生成延迟**：科技动态。",
    ].join("\n");

    fs.writeFileSync(
      feedPath,
      JSON.stringify({
        surfing: [
          {
            ts: nowSec,
            category: "今日热讯",
            title: "每日热讯",
            summary: "摘要",
            full_content: rawFullNews,
          },
        ],
      }),
      "utf8",
    );

    const cfgMgr = new ConfigManager(tmp);
    const memRoot = path.join(tmp, "memory");
    const stateDir = path.join(tmp, "state");
    const mediaResolver = new MediaResolver({
      configMgr: cfgMgr,
      db,
      agentHomeDir: path.join(tmp, "agent-home"),
    });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

    const dmAlerts: string[] = [];
    onebot.sendPrivateSegments = async (_uid: string, segs: OneBotSegment[]) => {
      dmAlerts.push(segs.map((s) => String(s.data?.text ?? "")).join(""));
      return { ok: true, messageId: "dm_1" };
    };

    // Tier 1 regex doesn't match "XYZ99", so Tier 2 calls model one-shot which flags bullet #1!
    let groupCalls = 0;
    onebot.sendGroupSegments = async (_gid: string, segs: OneBotSegment[]) => {
      groupCalls += 1;
      const txt = segs.map((s) => String(s.data?.text ?? "")).join("");
      if (txt.includes("XYZ99")) {
        return {
          ok: false,
          messageId: "",
          error: "group message delivery was not confirmed: QQ returned no message receipt",
        };
      }
      return { ok: true, messageId: "g_tier2_ok" };
    };

    const sync = new GrokFeedSync({
      configMgr: cfgMgr,
      db,
      onebot,
      driver: makeMockDriver(() => ({ sensitive_ids: [1] })),
      memoryRoot: memRoot,
      stateDir,
    });
    await sync.syncFeedOnce();
    assert.equal(groupCalls, 2, "Attempt 1 blocked -> Tier 2 model pinpointed #1 -> Attempt 2 succeeded");
    assert.equal(dmAlerts.length, 0);

    // 验证按需点播 qq_send_morning_news：遇到网络超时绝不重发（严守宁漏勿重）；遇到群静默吞包则自动脱敏成功
    fs.writeFileSync(
      path.join(memRoot, "public", "surfing", `group_brief_2026-12-20.md`),
      [
        "【今日要闻】",
        "1. 共同社披露安排高市早苗就座于习近平附近。",
        "2. 世界人工智能合作组织在沪正式运行。",
      ].join("\n"),
      "utf8",
    );

    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: memRoot,
      drawingMgr: new DrawingManager(tmp, { allowLegacySeed: false }),
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    const mkGroupTurn = (turnId: string): ActiveTurnAuth => ({
      backend: "agy",
      scopeKey: "group:200000002",
      turnId,
      procGen: `pg_${turnId}`,
      conversationId: "conv_g1",
      isGroup: true,
      triggerMsgId: "55001",
      triggerSenderId: cfgMgr.snapshot.config.bot.owner_qq,
      triggeredByHumanAt: true,
      targetIsPeerBot: false,
      webSearchCount: 0,
      usedBrowserSubagent: false,
      outboundChars: 0,
      outboundBubbles: 0,
      configVersion: 1,
      cancelled: false,
    });

    // (a) 本地网络超时 -> 只调 1 次，绝不盲目重试
    let timeoutCalls = 0;
    onebot.sendGroupSegments = async () => {
      timeoutCalls += 1;
      return { ok: false, messageId: "", error: "The operation was aborted due to timeout" };
    };
    const rTimeout = await router.dispatchToolCall(mkGroupTurn("t_timeout"), "qq_send_morning_news", {
      date: "2026-12-20",
    });
    assert.equal(rTimeout.isError, true);
    assert.equal(timeoutCalls, 1);

    // (b) 腾讯服务端静默吞包 -> 自动剔除敏感条目后重发成功
    let dropCalls = 0;
    onebot.sendGroupSegments = async (_gid: string, segs: OneBotSegment[]) => {
      dropCalls += 1;
      const txt = segs.map((s) => String(s.data?.text ?? "")).join("");
      if (txt.includes("习近平")) {
        return {
          ok: false,
          messageId: "",
          error: "group message delivery was not confirmed: QQ returned no message receipt",
        };
      }
      return { ok: true, messageId: "ondemand_ok_1" };
    };
    const rRecovered = await router.dispatchToolCall(mkGroupTurn("t_recover"), "qq_send_morning_news", {
      date: "2026-12-20",
      greeting: "早安！今日热讯来啦！",
    });
    assert.equal(rRecovered.isError, false, rRecovered.text);
    assert.equal(dropCalls, 2);
    assert.ok(rRecovered.text.includes("已自动过滤 1 条触发 QQ 群风控的敏感条目"));
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
