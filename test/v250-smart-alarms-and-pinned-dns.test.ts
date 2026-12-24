import assert from "node:assert/strict";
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
import { CardInspector, extractHtmlReadableSummary } from "../src/qq/card-inspector.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import {
  computeNextRecurringFireMs,
  formatBeijingDateTime,
  parseBeijingDateTimeMs,
  resolveMidnightMorningFireMs,
} from "../src/scheduler/alarm-timing.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function setupTempWorkspace(prefix: string): {
  tmp: string;
  cfgMgr: ConfigManager;
  db: RuntimeDB;
  router: DaemonMcpRouter;
  agentHomeDir: string;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const agentHomeDir = path.join(tmp, "agent-home");
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "private"), { recursive: true });
  fs.mkdirSync(agentHomeDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, "data", "state"), { recursive: true });

  const rawToml = fs
    .readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8")
    .replace(/owner_qq\s*=\s*"[^"]*"/, 'owner_qq = "100000001"');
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
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const gate4b = new Local4BGate(cfgMgr, path.join(tmp, "data", "state"));
  const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir });
  const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
  const cardInspector = new CardInspector({ agentHomeDir });
  const qqMcp = new QqMcpService({
    configMgr: cfgMgr,
    db,
    onebot,
    mediaResolver,
    stickersDir: path.join(tmp, "stickers"),
    cardInspector,
  });
  const lifeMcp = new LifeMcpService(db, gate4b, () => cfgMgr.snapshot.config.bot.owner_qq);
  const memoryMcp = new MemoryMcpService(path.join(tmp, "memory"), "100000001");
  const router = new DaemonMcpRouter({ qqMcp, memoryMcp, lifeMcp });

  return { tmp, cfgMgr, db, router, agentHomeDir };
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    scopeKey: "group:200000001",
    turnId: "turn_v250_test",
    procGen: "g1",
    conversationId: "conv_v250",
    isGroup: true,
    triggerMsgId: "",
    triggerSenderId: "100000002",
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

function cleanupTmp(tmp: string): void {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

test("v2.5.0-1: Midnight 00:00~05:59 '明早 / 明天早上' Beijing-time disambiguation", async () => {
  // 1. Direct algorithm tests
  const sentMidnight = parseBeijingDateTimeMs("2027-03-10 01:40:00");
  const llmPlusOneDayMorning = parseBeijingDateTimeMs("2027-03-11 08:00:00");
  const expectedSameDayMorning = parseBeijingDateTimeMs("2027-03-10 08:00:00");

  const fixed = resolveMidnightMorningFireMs(
    llmPlusOneDayMorning,
    "我先睡了，明早 8 点叫我起来抢票！",
    sentMidnight,
  );
  assert.equal(fixed.adjusted, true);
  assert.equal(fixed.fireAtMs, expectedSameDayMorning);

  // Explicit calendar date / weekday / "后天" / recurring must NOT be shifted
  for (const explicitText of [
    "3月11日明早8点叫我",
    "11号早上8点提醒我",
    "周四明早8点提醒我",
    "后天早上8点叫我",
    "每天早上8点提醒我",
  ]) {
    const res = resolveMidnightMorningFireMs(llmPlusOneDayMorning, explicitText, sentMidnight);
    assert.equal(res.adjusted, false, `Should not shift explicit date utterance: ${explicitText}`);
    assert.equal(res.fireAtMs, llmPlusOneDayMorning);
  }

  // Daytime "明早 8 点" (e.g. sent at 14:20) genuinely means tomorrow morning -> NOT shifted
  const sentAfternoon = parseBeijingDateTimeMs("2027-03-10 14:20:00");
  const daytimeRes = resolveMidnightMorningFireMs(
    llmPlusOneDayMorning,
    "明早 8 点提醒我交周报",
    sentAfternoon,
  );
  assert.equal(daytimeRes.adjusted, false);
  assert.equal(daytimeRes.fireAtMs, llmPlusOneDayMorning);

  // 2. End-to-end LifeMcpService + RuntimeDB inbound message utterance lookup
  const { tmp, db, router } = setupTempWorkspace("cortex-v250-midnight-");
  const realDateNow = Date.now;
  try {
    const fakeNow = parseBeijingDateTimeMs("2027-03-10 02:15:00");
    Date.now = () => fakeNow;

    db.insertMessage({
      scope_key: "group:200000001",
      platform_msg_id: "88001",
      sender_id: "100000002",
      sender_name: "NightOwl",
      is_bot: 0,
      is_self: 0,
      raw_text: "熬不住了先睡，明天早上 8 点半叫我开组会",
      rendered_text: "熬不住了先睡，明天早上 8 点半叫我开组会",
      media_json: "[]",
      ts_ms: fakeNow,
    });

    const turn = makeTurn({ triggerMsgId: "88001", triggerSenderId: "100000002" });
    const setRes = await router.dispatchToolCall(turn, "life_set_alarm", {
      fire_at_iso: "2027-03-11T08:30:00+08:00",
      note: "起床开组会",
    });
    assert.equal(setRes.isError, false, setRes.text);
    assert.ok(setRes.text.includes("2027-03-10 08:30"), setRes.text);
    assert.ok(setRes.text.includes("自动对齐为即将天亮的今天早晨"), setRes.text);

    const alarms = db.listPendingAlarms("group:200000001");
    assert.equal(alarms.length, 1);
    assert.equal(alarms[0]!.fire_at_ms, parseBeijingDateTimeMs("2027-03-10 08:30:00"));
    assert.equal(alarms[0]!.creator_id, "100000002");
  } finally {
    Date.now = realDateNow;
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.5.0-2: Recurring alarms, missed-tick coalescing, life_update_alarm, creator permissions & Codex weekdays array", async () => {
  const { tmp, db, router, agentHomeDir } = setupTempWorkspace("cortex-v250-recurring-");
  const realDateNow = Date.now;
  try {
    // 2027-03-12 is Friday in Beijing Time
    const fridayMorningNow = parseBeijingDateTimeMs("2027-03-12 08:00:00");
    Date.now = () => fridayMorningNow;

    // 1. Member A (100000002) creates a weekday recurring alarm via Codex tool pipeline (validates integer[] weekdays)
    const memberACodexTurn = makeTurn({
      backend: "codex",
      triggerSenderId: "100000002",
    });
    const setWeekly = await callCodexTool(
      router,
      memberACodexTurn,
      "life_set_alarm",
      {
        repeat: "weekly",
        time_of_day: "09:30",
        weekdays: [1, 2, 3, 4, 5],
        note: "工作日晨会打卡",
      },
      agentHomeDir,
    );
    assert.equal(setWeekly.isError, false, setWeekly.text);
    assert.ok(setWeekly.text.includes("工作日(周一至周五) 09:30"), setWeekly.text);
    assert.ok(setWeekly.text.includes("2027-03-12 09:30"), setWeekly.text);

    const idMatch = setWeekly.text.match(/\b(alm_[0-9a-f]+)\b/);
    assert.ok(idMatch, `Expected alarm_id in: ${setWeekly.text}`);
    const alarmId = idMatch[1]!;

    // 2. Non-creator Member B (100000003) cannot update or cancel Member A's group alarm
    const memberBTurn = makeTurn({
      backend: "codex",
      triggerSenderId: "100000003",
    });
    const hijackUpdate = await callCodexTool(
      router,
      memberBTurn,
      "life_update_alarm",
      { alarm_id: alarmId, note: "篡改提醒" },
      agentHomeDir,
    );
    assert.equal(hijackUpdate.isError, true);
    assert.ok(hijackUpdate.text.includes("权限不足"), hijackUpdate.text);

    const hijackCancel = await callCodexTool(
      router,
      memberBTurn,
      "life_cancel_alarm",
      { alarm_id: alarmId },
      agentHomeDir,
    );
    assert.equal(hijackCancel.isError, true);
    assert.ok(hijackCancel.text.includes("权限不足"), hijackCancel.text);

    // 3. Creator Member A updates time_of_day & note in-place via life_update_alarm
    const okUpdate = await callCodexTool(
      router,
      memberACodexTurn,
      "life_update_alarm",
      {
        alarm_id: alarmId,
        time_of_day: "10:00",
        note: "晨会改十点开始",
      },
      agentHomeDir,
    );
    assert.equal(okUpdate.isError, false, okUpdate.text);
    assert.ok(okUpdate.text.includes("工作日(周一至周五) 10:00"), okUpdate.text);

    const listRes = await callCodexTool(router, memberACodexTurn, "life_list_alarms", {}, agentHomeDir);
    assert.equal(listRes.isError, false);
    assert.ok(listRes.text.includes(alarmId));
    assert.ok(listRes.text.includes("创建人:100000002"), listRes.text);

    // 4. Friday 10:00 firing completes -> automatically advances across weekend to Monday 2027-03-15 10:00!
    const friday10am = parseBeijingDateTimeMs("2027-03-12 10:00:05");
    const claimed = db.claimNextDueAlarm(friday10am);
    assert.ok(claimed);
    assert.equal(claimed.alarm_id, alarmId);

    db.completeAlarm(alarmId, friday10am);
    const afterFriday = db.getAlarmById(alarmId, "group:200000001");
    assert.ok(afterFriday);
    assert.equal(afterFriday.status, "pending");
    assert.equal(
      formatBeijingDateTime(afterFriday.fire_at_ms),
      "2027-03-15 10:00:00",
      "Weekly [1..5] alarm should skip Sat/Sun to Monday 10:00",
    );

    // 5. Multi-day offline missed-tick coalescing: bot comes back online Saturday 2027-03-20 15:00 -> coalesces to single Monday 2027-03-22 10:00 firing
    const afterOutageNow = parseBeijingDateTimeMs("2027-03-20 15:00:00");
    db.completeAlarm(alarmId, afterOutageNow);
    const coalesced = db.getAlarmById(alarmId, "group:200000001");
    assert.ok(coalesced);
    assert.equal(coalesced.status, "pending");
    assert.equal(formatBeijingDateTime(coalesced.fire_at_ms), "2027-03-22 10:00:00");

    // 6. Interval alarm retry exhaustion advances to next cycle instead of permanently failing
    const nextInterval = computeNextRecurringFireMs(
      { kind: "interval", everyMinutes: 30 },
      parseBeijingDateTimeMs("2027-03-22 12:05:00"),
      parseBeijingDateTimeMs("2027-03-22 10:00:00"),
    );
    assert.equal(formatBeijingDateTime(nextInterval), "2027-03-22 12:30:00");

    const intvBaseMs = parseBeijingDateTimeMs("2027-03-22 10:00:00");
    db.insertAlarm({
      alarm_id: "alm_intv_test",
      scope_key: "group:200000001",
      fire_at_ms: intvBaseMs,
      note: "喝水提醒",
      status: "firing",
      creator_id: "100000002",
      repeat_rule: JSON.stringify({ kind: "interval", everyMinutes: 30 }),
      created_ms: fridayMorningNow,
    });
    assert.equal(
      db.rescheduleAlarmRetry("alm_intv_test", intvBaseMs + 60_000, 1, intvBaseMs + 5_000),
      "retried",
    );
    const retryOutcome = db.rescheduleAlarmRetry(
      "alm_intv_test",
      intvBaseMs + 120_000,
      1,
      intvBaseMs + 65_000,
    );
    assert.equal(retryOutcome, "advanced_next_cycle");
    const survived = db.getAlarmById("alm_intv_test");
    assert.equal(survived?.status, "pending");
    assert.equal(formatBeijingDateTime(survived!.fire_at_ms), "2027-03-22 10:30:00");

    // 7. Bot owner (100000001) CAN cancel Member A's group alarm
    const ownerTurn = makeTurn({
      backend: "codex",
      triggerSenderId: "100000001",
    });
    const ownerCancel = await callCodexTool(
      router,
      ownerTurn,
      "life_cancel_alarm",
      { alarm_id: alarmId },
      agentHomeDir,
    );
    assert.equal(ownerCancel.isError, false, ownerCancel.text);
    assert.equal(db.getAlarmById(alarmId)?.status, "cancelled");
  } finally {
    Date.now = realDateNow;
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.5.0-3: CardInspector socket lookup-pinned single-pass DNS anti-rebinding & structured HTML-to-Markdown extraction", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-v250-dns-"));
  let localServerHits = 0;
  const localSecretServer = http.createServer((_req, res) => {
    localServerHits += 1;
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<html><body>INTERNAL_SECRET_LEAK</body></html>");
  });

  await new Promise<void>((resolve) => localSecretServer.listen(0, "127.0.0.1", () => resolve()));
  const addr = localSecretServer.address();
  assert.ok(addr && typeof addr === "object");
  const localPort = addr.port;

  try {
    // 1. Multi-record DNS response containing a loopback IP MUST be blocked inside socket lookup with 0 TCP hits
    let multiLookupCalls = 0;
    const multiRecordInspector = new CardInspector({
      agentHomeDir: tmp,
      hostLookup: async () => {
        multiLookupCalls += 1;
        return ["203.0.113.10", "127.0.0.1"];
      },
    });
    const blockedMulti = await multiRecordInspector.inspect({
      scopeKey: "group:200000001",
      url: `http://poisoned.example.com:${localPort}/secret`,
      maxWatchDurationSec: 120,
      maxWatchBytes: 5 * 1024 * 1024,
    });
    assert.equal(blockedMulti.ok, false);
    assert.ok(blockedMulti.text.includes("安全边界拦截"), blockedMulti.text);
    assert.equal(multiLookupCalls, 1, "DNS lookup must run only once inside socket lookup");
    assert.equal(localServerHits, 0, "Local 127.0.0.1 server must never be reached");

    // 2. TOCTOU DNS Rebinding simulation:
    // Call #1 returns public TEST-NET-3 IP 203.0.113.1 (unreachable blackhole);
    // Call #2 (if a vulnerable 2nd lookup occurred at socket-connect time!) returns 127.0.0.1!
    // With pinned single-pass socket lookup, hostLookup is called ONLY ONCE and 127.0.0.1 is NEVER contacted!
    let rebindLookupCalls = 0;
    const rebindInspector = new CardInspector({
      agentHomeDir: tmp,
      hostLookup: async () => {
        rebindLookupCalls += 1;
        return rebindLookupCalls === 1 ? ["203.0.113.1"] : ["127.0.0.1"];
      },
    });
    // Use a closed/fast-timeout race via safeFetch behavior: inspect has 20s default signal, so test via a fast unreachable blackhole or aborting safeFetch
    const rebindRes = await (rebindInspector as unknown as {
      safeFetch: (u: string, init?: RequestInit) => Promise<{ url: string; response: Response }>;
    })
      .safeFetch(`http://toctou-rebind.example.com:${localPort}/secret`, {
        signal: AbortSignal.timeout(250),
      })
      .then(
        () => "unexpected_ok",
        (err: Error) => err.message,
      );
    assert.notEqual(rebindRes, "unexpected_ok");
    assert.equal(
      rebindLookupCalls,
      1,
      "Pinned socket lookup must query DNS exactly once, eliminating TOCTOU rebinding window",
    );
    assert.equal(localServerHits, 0, "Rebound 127.0.0.1 server must receive 0 connections");

    // 3. Structured HTML-to-Markdown readable summary extraction
    const sampleHtml = `<!doctype html>
<html>
<head>
  <title>Fallback Title</title>
  <meta property="og:title" content="Single-Pass Pinned DNS Guide" />
  <meta name="description" content="Eliminating TOCTOU DNS rebinding in Node.js agents." />
</head>
<body>
  <header><nav><a href="/">Top Menu</a> | <a href="/pricing">Pricing</a></nav></header>
  <aside>Sidebar Ad Noise</aside>
  <main>
    <article>
      <h1>Why Preflight DNS Is Not Enough</h1>
      <p>Calling <code>dns.lookup</code> before <code>fetch()</code> leaves a TOCTOU window.</p>
      <h2>Core Defenses</h2>
      <ul>
        <li>Validate every A/AAAA record inside <code>net.connect</code> lookup</li>
        <li>Pin the validated public IP directly to the socket</li>
      </ul>
      <blockquote>Never trust a second DNS query after validation.</blockquote>
      <pre><code class="language-ts">const req = http.request({
  agent: false,
  lookup: pinnedLookup, // blocks &lt;127.0.0.1&gt;
});</code></pre>
    </article>
  </main>
  <footer>Footer Copyright Noise 2026</footer>
</body>
</html>`;

    const summary = extractHtmlReadableSummary(sampleHtml);
    assert.equal(summary.title, "Single-Pass Pinned DNS Guide");
    assert.equal(summary.description, "Eliminating TOCTOU DNS rebinding in Node.js agents.");
    assert.ok(!summary.bodySnippet.includes("Top Menu"), "Nav chrome should be stripped");
    assert.ok(!summary.bodySnippet.includes("Sidebar Ad Noise"), "Aside noise should be stripped");
    assert.ok(!summary.bodySnippet.includes("Footer Copyright Noise"), "Footer noise should be stripped");
    assert.ok(summary.bodySnippet.includes("# Why Preflight DNS Is Not Enough"), summary.bodySnippet);
    assert.ok(summary.bodySnippet.includes("## Core Defenses"), summary.bodySnippet);
    assert.ok(summary.bodySnippet.includes("`dns.lookup`"), summary.bodySnippet);
    assert.ok(summary.bodySnippet.includes("- Validate every A/AAAA record inside `net.connect` lookup"), summary.bodySnippet);
    assert.ok(summary.bodySnippet.includes("> Never trust a second DNS query after validation."), summary.bodySnippet);
    assert.ok(
      summary.bodySnippet.includes("```") &&
        summary.bodySnippet.includes("  lookup: pinnedLookup, // blocks <127.0.0.1>"),
      summary.bodySnippet,
    );
  } finally {
    await new Promise<void>((resolve) => localSecretServer.close(() => resolve()));
    cleanupTmp(tmp);
  }
});
