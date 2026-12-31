import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  buildDeterministicQuotaResetSummaryZh,
  classifyQuotaResetTweetKind,
  decodeXSnowflakeTimestampMs,
  extractAiResetAlertCandidatesFromJson,
  extractRadarResetCandidatesFromHtml,
  formatBeijingTimestampMin,
  grokCheckQuotaResets,
  parseGrokQuotaResetWatchResult,
} from "../src/drivers/grok-search.ts";
import {
  formatQuotaResetBroadcast,
  GrokFeedSync,
  resolveQuotaWatchActiveInterval,
} from "../src/scheduler/grok-feed-sync.ts";

function makeSnowflakeId(epochMs: number, seq = 123n): string {
  const offset = BigInt(epochMs) - 1288834974657n;
  return String((offset << 22n) | seq);
}

test("decodeXSnowflakeTimestampMs & parseGrokQuotaResetWatchResult verify backend X status URLs, official handles, and Snowflake timestamps", () => {
  const nowMs = Date.parse("2026-12-29T04:15:00Z"); // 12:15 UTC+8
  const agyResetMs = Date.parse("2026-12-29T03:45:00Z"); // 11:45 UTC+8
  const codexAnnounceMs = Date.parse("2026-12-29T04:00:00Z"); // 12:00 UTC+8
  const staleMs = Date.parse("2026-12-20T01:00:00Z");

  const agyId = makeSnowflakeId(agyResetMs, 7n);
  const codexId = makeSnowflakeId(codexAnnounceMs, 9n);
  const staleId = makeSnowflakeId(staleMs, 3n);
  const unverifiedId = makeSnowflakeId(agyResetMs, 99n);
  const randomUserId = makeSnowflakeId(agyResetMs, 55n);

  assert.equal(decodeXSnowflakeTimestampMs(agyId), agyResetMs);
  assert.equal(formatBeijingTimestampMin(agyResetMs), "2026-12-29 11:45");

  const streamLines = [
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      tool_call: {
        function: {
          arguments: { variant: "WebSearch", backend: true },
          result: {
            success: {
              action: {
                type: "search",
                sources: [
                  { type: "url", url: `https://x.com/_mohansolo/status/${agyId}?s=20` },
                  { type: "url", url: `https://x.com/_mohansolo/status/${staleId}` },
                  { type: "url", url: `https://x.com/random_rumor_guy/status/${randomUserId}` },
                ],
              },
            },
          },
        },
      },
    }),
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      tool_call: {
        function: {
          arguments: { variant: "WebSearch", backend: true },
          result: {
            success: {
              action: {
                type: "open_page",
                url: `https://twitter.com/thsottiaux/status/${codexId}`,
              },
            },
          },
        },
      },
    }),
    JSON.stringify({
      type: "result",
      is_error: false,
      result: JSON.stringify({
        items: [
          {
            platform: "antigravity",
            kind: "reset_now",
            handle: "_mohansolo",
            status_id: agyId,
            url: `https://x.com/_mohansolo/status/${agyId}`,
            summary_zh: "Varun Mohan 宣布 Antigravity 全员配额全局重置（不影响原定周刷新时间）。",
          },
          {
            platform: "codex",
            kind: "reset_announce",
            handle: "thsottiaux",
            status_id: codexId,
            url: `https://x.com/thsottiaux/status/${codexId}`,
            summary_zh: "Tibo 确认明日早间将继续重置一波 Codex 套餐额度。",
          },
          {
            platform: "antigravity",
            kind: "reset_now",
            handle: "_mohansolo",
            status_id: staleId,
            url: `https://x.com/_mohansolo/status/${staleId}`,
            summary_zh: "过期的旧重置推文应被 Snowflake 时间窗拦截。",
          },
          {
            platform: "antigravity",
            kind: "reset_now",
            handle: "_mohansolo",
            status_id: unverifiedId,
            url: `https://x.com/_mohansolo/status/${unverifiedId}`,
            summary_zh: "未经 WebSearch sources 验证的臆造推文应被拒绝。",
          },
          {
            platform: "codex",
            kind: "reset_now",
            handle: "random_rumor_guy",
            status_id: randomUserId,
            url: `https://x.com/random_rumor_guy/status/${randomUserId}`,
            summary_zh: "非白名单路人传言推文应被拒绝。",
          },
        ],
      }),
    }),
  ].join("\n");

  const parsed = parseGrokQuotaResetWatchResult(streamLines, {
    nowMs,
    minTimestampMs: nowMs - 6 * 3600_000,
    seenStatusIds: [],
  });

  assert.equal(parsed.searchCount, 2);
  assert.equal(parsed.items.length, 2);
  assert.equal(parsed.items[0]?.platform, "antigravity");
  assert.equal(parsed.items[0]?.kind, "reset_now");
  assert.equal(parsed.items[0]?.statusId, agyId);
  assert.equal(parsed.items[0]?.postedAtBj, "2026-12-29 11:45");
  assert.equal(parsed.items[1]?.platform, "codex");
  assert.equal(parsed.items[1]?.kind, "reset_announce");
  assert.equal(parsed.items[1]?.statusId, codexId);
});

test("GrokFeedSync sends compact morning brief to owner DM and deduplicates 25-min X quota reset broadcasts", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-quotawatch-"));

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

  // Enable grok_sync + quota_reset_watch in test config
  const rawToml = fs
    .readFileSync(path.join(tmpRoot, "config", "config.toml"), "utf8")
    .replace("enabled = false", "enabled = true")
    .replace("quota_reset_watch_enabled = false", "quota_reset_watch_enabled = true")
    .replace('auto_brief_groups = [ "200000001", "200000002" ]', 'auto_brief_groups = [ "200000001" ]')
    .replace("quota_reset_broadcast_groups = []", 'quota_reset_broadcast_groups = [ "200000001" ]');
  fs.writeFileSync(path.join(tmpRoot, "config", "config.toml"), rawToml, "utf8");

  const configMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const privateDms: string[] = [];
  const groupMsgs: Array<{ gid: string; text: string }> = [];
  const fakeOnebot = {
    async sendPrivateSegments(_qq: string, segs: Array<{ type: string; data: { text?: string } }>) {
      privateDms.push(segs.map((s) => s.data.text ?? "").join(""));
      return { ok: true, messageId: `dm_${privateDms.length}` };
    },
    async sendGroupSegments(gid: string, segs: Array<{ type: string; data: { text?: string } }>) {
      groupMsgs.push({ gid, text: segs.map((s) => s.data.text ?? "").join("") });
      return { ok: true, messageId: `grp_${groupMsgs.length}` };
    },
    async fetchGroupHistory() {
      return [];
    },
  };

  let clockMs = Date.parse("2026-12-29T00:05:00Z"); // 08:05 UTC+8
  const freshStatusId = makeSnowflakeId(clockMs - 5 * 60_000, 42n);
  let quotaPollCount = 0;

  const sync = new GrokFeedSync({
    configMgr,
    db,
    onebot: fakeOnebot as never,
    driver: {
      async pollQuota() {
        quotaPollCount += 1;
        return null;
      },
      async runOneShotJson() {
        return { sensitive_ids: [] };
      },
    } as never,
    memoryRoot: path.join(tmpRoot, "memory"),
    stateDir: path.join(tmpRoot, "state"),
    nowFn: () => clockMs,
    async generateMorningDigest() {
      return {
        searchCount: 3,
        verifiedUrlCount: 6,
        digestMarkdown: [
          "# 每日热讯 · 2026-12-29",
          "说明：这是一段详细版说明文字，简略版中应当自动剥离。",
          "",
          "## 今日要闻",
          "1. **全球新一代开源多模态大模型正式发布并开放权重下载**：详细正文包含多段技术指标解读与完整长文背景说明，总字数远远超过单条一句话快讯的预算。",
          "   - 为什么重要：推动本地推理生态进一步普及。",
          "   - 来源：https://example.com/news-1",
          "",
          "## AI 专题",
          "1. **主流编程助手宣布年末配额福利连发**：开发者社区实测反馈积极，详细分析段落包含大量补充细节。",
          "   - 来源：https://example.com/news-2",
        ].join("\n"),
      };
    },
    async checkQuotaResets(req) {
      const seen = new Set(req.seenStatusIds ?? []);
      const candidate = {
        platform: "antigravity" as const,
        kind: "reset_now" as const,
        handle: "_mohansolo",
        statusId: freshStatusId,
        url: `https://x.com/_mohansolo/status/${freshStatusId}`,
        postedAtMs: clockMs - 5 * 60_000,
        postedAtBj: "2026-12-29 08:00",
        summaryZh: "Varun Mohan 宣布 Antigravity 全员额度满血重置。",
      };
      return {
        items: seen.has(freshStatusId) ? [] : [candidate],
        searchCount: 1,
        verifiedStatusCount: 1,
      };
    },
  });

  // 1. Trigger daily morning brief -> Owner DM receives COMPACT brief (no URLs, no "为什么重要", full text still saved to surfing file)
  const briefSent = await sync.triggerLocalMorningBriefNow();
  assert.equal(briefSent, true);
  assert.equal(privateDms.length, 1);
  assert.doesNotMatch(privateDms[0]!, /为什么重要|https:\/\/example\.com|本机自动兜底生成/);
  assert.match(privateDms[0]!, /【今日要闻】/);
  assert.match(privateDms[0]!, /【AI 专题】/);
  const savedFullMd = fs.readFileSync(
    path.join(tmpRoot, "memory", "public", "surfing", "2026-12-29.md"),
    "utf8",
  );
  assert.match(savedFullMd, /为什么重要/);

  // 2. First 25-min quota reset watch scan -> detects fresh tweet, DMs owner + configured group, refreshes local quota, and persists statusId
  const hit1 = await sync.maybeRunQuotaResetWatch();
  assert.equal(hit1, true);
  assert.equal(privateDms.length, 2);
  assert.match(privateDms[1]!, /【⚡ AI 额度已重置】/);
  assert.match(privateDms[1]!, /反重力 \(Antigravity\)/);
  assert.match(privateDms[1]!, new RegExp(freshStatusId));
  assert.equal(groupMsgs.length, 2); // 1 morning brief + 1 quota reset broadcast (ONLY to 200000001, never 200000002)
  assert.equal(groupMsgs[1]?.gid, "200000001");
  assert.equal(groupMsgs.some((m) => m.gid === "200000002"), false);
  assert.equal(quotaPollCount, 1);

  // 3. At 08:05 Beijing Time (inside 05:00-10:30 peak window), active interval is 3 minutes!
  //    +2 min -> still throttled; +4 min total -> scans again, deduplicates seen statusId, stays silent
  const peakSched = resolveQuotaWatchActiveInterval(configMgr.snapshot.config.grok_sync, clockMs);
  assert.equal(peakSched.inPeakWindow, true);
  assert.equal(peakSched.activeIntervalMin, 3);

  clockMs += 2 * 60_000;
  assert.equal(await sync.maybeRunQuotaResetWatch(), false);
  assert.equal(privateDms.length, 2);

  clockMs += 2 * 60_000; // +4 min total in peak window -> triggers scan, deduplicates
  assert.equal(await sync.maybeRunQuotaResetWatch(), false);
  assert.equal(privateDms.length, 2);

  // 4. Jump to 13:00 Beijing Time (outside 05:00-10:30 peak window), active interval drops to 10 minutes!
  clockMs = Date.parse("2026-12-29T05:00:00Z"); // 13:00 UTC+8
  const offPeakSched = resolveQuotaWatchActiveInterval(configMgr.snapshot.config.grok_sync, clockMs);
  assert.equal(offPeakSched.inPeakWindow, false);
  assert.equal(offPeakSched.activeIntervalMin, 10);
  await sync.maybeRunQuotaResetWatch(); // updates lastQuotaResetCheckMs to 13:00
  clockMs += 6 * 60_000; // +6 min in off-peak (< 10m) -> must NOT scan yet
  let offPeakScanCount = 0;
  const origCheck = (sync as unknown as { checkQuotaResets: (r: unknown) => Promise<unknown> }).checkQuotaResets;
  (sync as unknown as { checkQuotaResets: (r: unknown) => Promise<unknown> }).checkQuotaResets = async (r) => {
    offPeakScanCount += 1;
    return origCheck.call(sync, r);
  };
  assert.equal(await sync.maybeRunQuotaResetWatch(), false);
  assert.equal(offPeakScanCount, 0);
  clockMs += 5 * 60_000; // +11 min in off-peak (>= 10m) -> scans!
  await sync.maybeRunQuotaResetWatch();
  assert.equal(offPeakScanCount, 1);
});

test("Dual-engine grokCheckQuotaResets catches coded confirmation tweets via structured radar + FxTwitter verification and blocks spoofed authors", async () => {
  const nowMs = Date.parse("2026-12-30T01:45:00Z"); // 09:45 UTC+8
  const codedConfirmMs = Date.parse("2026-12-30T01:37:03Z"); // 09:37 UTC+8
  const prevScheduleMs = Date.parse("2026-12-29T00:58:05Z");
  const spoofedMs = Date.parse("2026-12-30T01:40:00Z");

  const confirmId = makeSnowflakeId(codedConfirmMs, 11n);
  const prevScheduleId = makeSnowflakeId(prevScheduleMs, 22n);
  const spoofedId = makeSnowflakeId(spoofedMs, 33n);

  const codexRadarHtml = `<!doctype html><html><head><script type="application/json">${JSON.stringify({
    feed: {
      events: [
        {
          kind: "reset_scheduled",
          scope: { plans: ["all"], windows: ["unknown"] },
          confirmationSources: [
            {
              handle: "thsottiaux",
              postId: confirmId,
              url: `https://x.com/thsottiaux/status/${confirmId}`,
            },
          ],
          source: {
            handle: "thsottiaux",
            postId: prevScheduleId,
            url: `https://x.com/thsottiaux/status/${prevScheduleId}`,
          },
          text: "@mgeorgi We will reset again tomorrow",
        },
      ],
    },
  })}</script></head><body></body></html>`;

  const agyRadarHtml = `<!doctype html><html><head><script type="application/json">${JSON.stringify({
    feed: {
      events: [
        {
          kind: "reset_completed",
          scope: { plans: ["all"], windows: ["weekly"] },
          source: {
            handle: "_mohansolo",
            postId: spoofedId,
            url: `https://x.com/_mohansolo/status/${spoofedId}`,
          },
          text: "Spoofed entry whose actual X author is someone else",
        },
      ],
    },
  })}</script></head><body></body></html>`;

  const cands = extractRadarResetCandidatesFromHtml(codexRadarHtml, "codex");
  // Unfulfilled `reset_scheduled` confirmationSources defaults to `reset_announce` until either fulfilledSchedules or rollout text confirms live execution
  assert.equal(cands.find((c) => c.statusId === confirmId)?.kind, "reset_announce");
  assert.equal(cands.find((c) => c.statusId === confirmId)?.waveId, prevScheduleId);
  assert.equal(cands.find((c) => c.statusId === prevScheduleId)?.kind, "reset_announce");

  const fulfilledHtml = `<!doctype html><html><head><script type="application/json">${JSON.stringify({
    feed: {
      events: JSON.parse(
        /<script[^>]*>([\s\S]*?)<\/script>/.exec(codexRadarHtml)![1]!,
      ).feed.events,
      resetTimeline: {
        fulfilledSchedules: [
          {
            completionPostId: confirmId,
            schedule: { postId: prevScheduleId, author: { handle: "thsottiaux" } },
          },
        ],
      },
    },
  })}</script></head><body></body></html>`;
  const fulfilledCands = extractRadarResetCandidatesFromHtml(fulfilledHtml, "codex");
  assert.equal(fulfilledCands.find((c) => c.statusId === confirmId)?.kind, "reset_now");
  assert.equal(fulfilledCands.find((c) => c.statusId === confirmId)?.waveId, prevScheduleId);

  const summarySample = buildDeterministicQuotaResetSummaryZh({
    platform: "codex",
    kind: "reset_now",
    handle: "thsottiaux",
    tweetText:
      "OK. We're going, will be propagated by 6pm PST. Last one for a bit, make it count and happy holidays to you all.",
    scopePlans: ["all"],
  });
  assert.match(summarySample, /北京时间 10:00 \(6pm PST\)/);
  assert.match(summarySample, /近期最后一次重置/);

  const res = await grokCheckQuotaResets({
    rootDir: ".",
    network: { proxy_url: "", no_proxy: "" },
    seenStatusIds: [prevScheduleId],
    minTimestampMs: nowMs - 18 * 3600_000,
    now: new Date(nowMs),
    fetchFn: async (url: string) => {
      if (url.startsWith("https://didcodexreset.com")) {
        return new Response(codexRadarHtml, { status: 200 });
      }
      if (url.startsWith("https://agyreset.com")) {
        return new Response(agyRadarHtml, { status: 200 });
      }
      if (url === `https://api.fxtwitter.com/thsottiaux/status/${confirmId}`) {
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: confirmId,
              text: "OK. We're going, will be propagated by 6pm PST. Last one for a bit, make it count and happy holidays to you all.",
              author: { screen_name: "thsottiaux" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url === `https://api.fxtwitter.com/_mohansolo/status/${spoofedId}`) {
        // Simulate author mismatch / impersonation -> must be rejected!
        return new Response(
          JSON.stringify({
            code: 200,
            tweet: {
              id: spoofedId,
              text: "Fake tweet",
              author: { screen_name: "random_impersonator" },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });

  assert.equal(res.items.length, 1);
  assert.equal(res.items[0]?.platform, "codex");
  assert.equal(res.items[0]?.kind, "reset_now");
  assert.equal(res.items[0]?.statusId, confirmId);
  assert.equal(res.items[0]?.postedAtBj, "2026-12-30 09:37");
  assert.match(res.items[0]!.summaryZh, /北京时间 10:00/);
});

test("2026-12-31 noon blunder regression + airesetalert.com/api/events: deduplicates same-wave schedule clarifications, extracts tail quote, and still broadcasts actual rollout once", async (t) => {
  // 1. Unit checks on unified classifier & airesetalert.com JSON parser
  assert.equal(classifyQuotaResetTweetKind("reset_now", "@Cowsep Tomorrow = Reset"), "reset_announce");
  assert.equal(
    classifyQuotaResetTweetKind("reset_now", "Resetting Codex limits tomorrow morning!"),
    "reset_announce",
  );
  assert.equal(
    classifyQuotaResetTweetKind(
      "reset_announce",
      "OK. We're going, will be propagated by 6pm PST.",
    ),
    "reset_now",
  );

  const announceMs = Date.parse("2026-12-31T04:13:28Z"); // 12:13 BJ
  const clarifyMs = Date.parse("2026-12-31T05:36:44Z"); // 13:36 BJ
  const rolloutMs = Date.parse("2026-12-31T23:30:00Z"); // 2027-01-01 07:30 BJ
  const okFollowupMs = Date.parse("2027-01-01T01:15:00Z"); // 2027-01-01 09:15 BJ
  const anshulResetMs = Date.parse("2026-12-31T04:20:00Z");

  const announceId = makeSnowflakeId(announceMs, 101n);
  const clarifyId = makeSnowflakeId(clarifyMs, 102n);
  const rolloutId = makeSnowflakeId(rolloutMs, 103n);
  const okFollowupId = makeSnowflakeId(okFollowupMs, 104n);
  const policyId = makeSnowflakeId(announceMs + 1000, 105n);
  const claudeId = makeSnowflakeId(announceMs + 2000, 106n);
  const anshulId = makeSnowflakeId(anshulResetMs, 107n);

  const apologyTweet = [
    "I want to say that we’re sorry.",
    "The amount of stuff we shipped in December is unreasonable and you probably barely had time to sleep while building with Codex.",
    "And with the many quota resets, we pushed you away from Grass, Family and Friends.",
    "And even as I write this, I realize I cannot help myself, I had already scheduled another one. See you tomorrow.",
  ].join("\n\n");

  const parsedAlertCands = extractAiResetAlertCandidatesFromJson(
    JSON.stringify({
      events: [
        {
          id: announceId,
          tool: "codex",
          type: "usage_reset",
          stage: "scheduled",
          scope: "所有付费用户",
          forecast: { at: "2027-01-01T08:00:00Z", bound: "before", expression: "Tomorrow" },
          posts: [
            {
              id: announceId,
              authorHandle: "thsottiaux",
              url: `https://x.com/thsottiaux/status/${announceId}`,
              role: "announce",
              stage: "scheduled",
              text: apologyTweet,
            },
            {
              id: clarifyId,
              authorHandle: "thsottiaux",
              url: `https://x.com/thsottiaux/status/${clarifyId}`,
              role: "update",
              stage: "scheduled",
              text: "@Cowsep Tomorrow = Reset",
            },
          ],
        },
        {
          id: anshulId,
          tool: "antigravity",
          type: "usage_reset",
          stage: "completed",
          scope: "所有用户",
          posts: [
            {
              id: anshulId,
              authorHandle: "_anshulr",
              url: `https://x.com/_anshulr/status/${anshulId}`,
              role: "announce",
              stage: "completed",
            },
          ],
        },
        {
          id: policyId,
          tool: "codex",
          type: "policy",
          stage: "completed",
          posts: [
            {
              id: policyId,
              authorHandle: "thsottiaux",
              url: `https://x.com/thsottiaux/status/${policyId}`,
              stage: "completed",
            },
          ],
        },
        {
          id: claudeId,
          tool: "claude-code",
          type: "usage_reset",
          stage: "completed",
          posts: [
            {
              id: claudeId,
              authorHandle: "thsottiaux",
              url: `https://x.com/thsottiaux/status/${claudeId}`,
              stage: "completed",
            },
          ],
        },
      ],
    }),
  );

  // Only codex usage_reset (2 posts) + antigravity @_anshulr (1 post); policy & claude-code ignored
  assert.equal(parsedAlertCands.length, 3);
  assert.equal(parsedAlertCands.find((c) => c.statusId === clarifyId)?.kind, "reset_announce");
  assert.equal(parsedAlertCands.find((c) => c.statusId === clarifyId)?.waveId, announceId);
  assert.equal(parsedAlertCands.find((c) => c.statusId === anshulId)?.platform, "antigravity");

  // Verify distinct broadcast titles
  const announceFmt = formatQuotaResetBroadcast([
    {
      platform: "codex",
      kind: "reset_announce",
      handle: "thsottiaux",
      statusId: announceId,
      waveId: announceId,
      url: `https://x.com/thsottiaux/status/${announceId}`,
      postedAtMs: announceMs,
      postedAtBj: "2026-12-31 12:13",
      summaryZh: "测试排期预告",
    },
  ]);
  assert.match(announceFmt, /^【AI 额度重置排期预告】/);
  assert.match(announceFmt, /📢 排期预告（尚未重置）｜GPT \/ Codex/);

  // 2. End-to-end GrokFeedSync multi-step wave lifecycle
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-wave-dedup-"));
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
  const rawToml = fs
    .readFileSync(path.join(tmpRoot, "config", "config.toml"), "utf8")
    .replace("enabled = false", "enabled = true")
    .replace("quota_reset_watch_enabled = false", "quota_reset_watch_enabled = true")
    .replace("quota_reset_broadcast_groups = []", 'quota_reset_broadcast_groups = [ "200000001" ]');
  fs.writeFileSync(path.join(tmpRoot, "config", "config.toml"), rawToml, "utf8");

  const configMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const groupMsgs: string[] = [];
  const fakeOnebot = {
    async sendPrivateSegments() {
      return { ok: true, messageId: "dm_ok" };
    },
    async sendGroupSegments(_gid: string, segs: Array<{ type: string; data: { text?: string } }>) {
      groupMsgs.push(segs.map((s) => s.data.text ?? "").join(""));
      return { ok: true, messageId: `grp_${groupMsgs.length}` };
    },
    async fetchGroupHistory() {
      return [];
    },
  };

  let clockMs = Date.parse("2026-12-31T04:17:00Z"); // 12:17 BJ
  let phase: "12_17_announce" | "13_45_clarify" | "next_morning_rollout" | "later_ok_reply" =
    "12_17_announce";

  const mockFetch = async (url: string): Promise<Response> => {
    if (url === "https://airesetalert.com/api/events") {
      const posts: Array<Record<string, unknown>> = [
        {
          id: announceId,
          authorHandle: "thsottiaux",
          url: `https://x.com/thsottiaux/status/${announceId}`,
          role: "announce",
          stage: "scheduled",
          text: apologyTweet,
        },
      ];
      let eventStage = "scheduled";
      if (phase !== "12_17_announce") {
        posts.push({
          id: clarifyId,
          authorHandle: "thsottiaux",
          url: `https://x.com/thsottiaux/status/${clarifyId}`,
          role: "update",
          stage: "scheduled",
          text: "@Cowsep Tomorrow = Reset",
        });
      }
      if (phase === "next_morning_rollout" || phase === "later_ok_reply") {
        eventStage = "rolling_out";
        posts.push({
          id: rolloutId,
          authorHandle: "thsottiaux",
          url: `https://x.com/thsottiaux/status/${rolloutId}`,
          role: "update",
          stage: "rolling_out",
          text: "OK. We're going, limits are back to 100%!",
        });
      }
      if (phase === "later_ok_reply") {
        eventStage = "completed";
        posts.push({
          id: okFollowupId,
          authorHandle: "thsottiaux",
          url: `https://x.com/thsottiaux/status/${okFollowupId}`,
          role: "complete",
          stage: "completed",
          text: "ok",
        });
      }
      return new Response(
        JSON.stringify({
          events: [
            {
              id: announceId,
              tool: "codex",
              type: "usage_reset",
              stage: eventStage,
              scope: "所有付费用户",
              forecast: { at: "2027-01-01T08:00:00Z", bound: "before" },
              posts,
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("https://didcodexreset.com")) {
      // Simulate exact didcodexreset.com quirk that put clarifyId into confirmationSources under `kind: "reset_scheduled"`
      const confirmationSources =
        phase === "12_17_announce"
          ? []
          : [
              {
                handle: "thsottiaux",
                postId: clarifyId,
                url: `https://x.com/thsottiaux/status/${clarifyId}`,
              },
            ];
      return new Response(
        `<!doctype html><html><head><script type="application/json">${JSON.stringify({
          feed: {
            events: [
              {
                kind: "reset_scheduled",
                scope: { plans: [], windows: [] },
                confirmationSources,
                source: {
                  handle: "thsottiaux",
                  postId: announceId,
                  url: `https://x.com/thsottiaux/status/${announceId}`,
                },
                text: apologyTweet,
              },
            ],
          },
        })}</script></head><body></body></html>`,
        { status: 200 },
      );
    }
    if (url.startsWith("https://agyreset.com")) {
      return new Response(
        `<!doctype html><html><head><script type="application/json">{"feed":{"events":[]}}</script></head></html>`,
        { status: 200 },
      );
    }
    if (url === `https://api.fxtwitter.com/thsottiaux/status/${announceId}`) {
      return new Response(
        JSON.stringify({
          tweet: { id: announceId, text: apologyTweet, author: { screen_name: "thsottiaux" } },
        }),
        { status: 200 },
      );
    }
    if (url === `https://api.fxtwitter.com/thsottiaux/status/${clarifyId}`) {
      return new Response(
        JSON.stringify({
          tweet: {
            id: clarifyId,
            text: "@Cowsep Tomorrow = Reset",
            author: { screen_name: "thsottiaux" },
          },
        }),
        { status: 200 },
      );
    }
    if (url === `https://api.fxtwitter.com/thsottiaux/status/${rolloutId}`) {
      return new Response(
        JSON.stringify({
          tweet: {
            id: rolloutId,
            text: "OK. We're going, limits are back to 100%!",
            author: { screen_name: "thsottiaux" },
          },
        }),
        { status: 200 },
      );
    }
    if (url === `https://api.fxtwitter.com/thsottiaux/status/${okFollowupId}`) {
      return new Response(
        JSON.stringify({
          tweet: { id: okFollowupId, text: "ok", author: { screen_name: "thsottiaux" } },
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  };

  const sync = new GrokFeedSync({
    configMgr,
    db,
    onebot: fakeOnebot as never,
    driver: {
      async pollQuota() {
        return null;
      },
      async runOneShotJson() {
        return { sensitive_ids: [] };
      },
    } as never,
    memoryRoot: path.join(tmpRoot, "memory"),
    stateDir: path.join(tmpRoot, "state"),
    nowFn: () => clockMs,
    checkQuotaResets: (req) => grokCheckQuotaResets({ ...req, fetchFn: mockFetch }),
  });

  // Phase 1 (12:17 BJ): First schedule announcement -> broadcasts ONCE with 【AI 额度重置排期预告】, Beijing forecast, and tail quote!
  const step1 = await sync.checkQuotaResetsNow();
  assert.equal(step1.hitCount, 1);
  assert.equal(groupMsgs.length, 1);
  assert.match(groupMsgs[0]!, /^【AI 额度重置排期预告】/);
  assert.match(groupMsgs[0]!, /📢 排期预告（尚未重置）｜GPT \/ Codex/);
  assert.match(groupMsgs[0]!, /所有付费用户/);
  assert.match(groupMsgs[0]!, /预计北京时间 2027-01-01 16:00 前生效（目前尚未重置）/);
  assert.match(groupMsgs[0]!, /scheduled another one\. See you tomorrow\./);

  // Phase 2 (13:45 BJ): Tibo replies "@Cowsep Tomorrow = Reset" in same wave -> suppressed! Zero duplicate broadcast and NEVER misclassified as ⚡ 额度已重置!
  clockMs = Date.parse("2026-12-31T05:45:00Z");
  phase = "13_45_clarify";
  const step2 = await sync.checkQuotaResetsNow();
  assert.equal(step2.hitCount, 0);
  assert.equal(groupMsgs.length, 1);
  const stateAfterStep2 = JSON.parse(
    fs.readFileSync(path.join(tmpRoot, "state", "grok_sync_state.json"), "utf8"),
  ) as { seenQuotaResetStatusIds: string[] };
  assert.equal(stateAfterStep2.seenQuotaResetStatusIds.includes(clarifyId), true);

  // Phase 3 (Next morning 07:35 BJ): Actual rollout lands under same wave -> broadcasts 【⚡ AI 额度已重置】!
  clockMs = Date.parse("2026-12-31T23:35:00Z");
  phase = "next_morning_rollout";
  const step3 = await sync.checkQuotaResetsNow();
  assert.equal(step3.hitCount, 1);
  assert.equal(groupMsgs.length, 2);
  assert.match(groupMsgs[1]!, /^【⚡ AI 额度已重置】/);
  assert.match(groupMsgs[1]!, /⚡ 额度已重置｜GPT \/ Codex/);
  assert.match(groupMsgs[1]!, /back to 100%/);

  // Phase 4 (+2h later): Tibo replies "ok" confirming same wave completion -> suppressed (no duplicate reset alarm)!
  clockMs = Date.parse("2027-01-01T01:20:00Z");
  phase = "later_ok_reply";
  const step4 = await sync.checkQuotaResetsNow();
  assert.equal(step4.hitCount, 0);
  assert.equal(groupMsgs.length, 2);
});
