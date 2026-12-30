import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { AgentDriver } from "../src/drivers/types.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import {
  redactInternalCredentials,
  sanitizeAndValidateOutbound,
} from "../src/guard/outbound-guard.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { callCodexTool } from "../src/mcp/codex-tools.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import {
  cleanMemoryOperationalNoise,
  scanMemoryOperationalNoise,
} from "../src/memory/memory-hygiene.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient, type OneBotSegment } from "../src/qq/onebot-client.ts";
import {
  encodePcm16LeToWav,
  joinTranscript,
  speechRanges,
} from "../src/qq/voice-transcriber.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { BackgroundResourceScheduler } from "../src/scheduler/background-resources.ts";
import { SleepRunner } from "../src/scheduler/sleep-runner.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function setupTempWorkspace(prefix: string, extraTomlPatch?: (raw: string, tmp: string) => string): {
  tmp: string;
  cfgMgr: ConfigManager;
} {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "groups"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "people"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "public", "diary"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "private"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "memory", "review_pending"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "agent-home"), { recursive: true });

  let rawToml = fs.readFileSync(path.join(PROJECT_ROOT, "config", "config.example.toml"), "utf8");
  if (extraTomlPatch) {
    rawToml = extraTomlPatch(rawToml, tmp);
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
    procGen: "gen_v210",
    conversationId: "conv_v210",
    triggeredByHumanAt: true,
    triggerMsgId: "91001",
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

test("1. Outbound U+FFFD block, dual-tier credential guard with placeholder exemption, and multi-bubble partial progress feedback", async () => {
  // (a) U+FFFD replacement char blocked
  const garbled = sanitizeAndValidateOutbound(["解析结果\uFFFD出现乱码"], true, { charsSent: 0, bubblesSent: 0 }, 500, 3);
  assert.equal(garbled.ok, false);
  assert.ok(garbled.reason?.includes("U+FFFD"));

  // (b) High-entropy synthetic credentials blocked on outbound QQ text (derived dynamically from SHA-256 seeds so zero secret-shaped literals exist in static source files)
  const testEntropy = (seed: string, len: number) =>
    crypto.createHash("sha256").update(`unit-test-dummy-fixture:${seed}`).digest("base64url").replace(/[-_]/g, "A").slice(0, len);
  const fakeSk = ["sk", "proj", testEntropy("openai", 32)].join("-");
  const fakeGh = ["ghp", testEntropy("github", 36)].join("_");
  const fakeCookie = ["p_skey", testEntropy("cookie", 20)].join("=");
  const fakeProxy = `http://bot_user:${testEntropy("proxy", 12)}@proxy.internal.invalid:7890`;

  for (const leakSample of [
    `调试鉴权头 Bearer ${fakeSk}`,
    `读到令牌 ${fakeGh}`,
    `抓包里有 ${fakeCookie}`,
    `代理填了 ${fakeProxy}`,
  ]) {
    const res = sanitizeAndValidateOutbound([leakSample], true, { charsSent: 0, bubblesSent: 0 }, 500, 3);
    assert.equal(res.ok, false, `Expected outbound block on: ${leakSample}`);
  }

  // (c) Tech-chat tutorial placeholders, Git commit SHAs, and MD5s pass cleanly without false positives!
  const placeholderRepeats = "sk-" + "x".repeat(32);
  const placeholderWords = "sk-proj-" + "your-api-key-here-replace-me";
  for (const safeSample of [
    `把环境变量设成 OPENAI_API_KEY=${placeholderRepeats} 就能跑通本地接口`,
    `文档示例是 ${placeholderWords}，记得换成自己的`,
    "刚核对了提交 0f68b6b7040a0655b3366ea923389b4fa2423b99 和缓存 MD5 da92b3db5218c5be53aad53e57d1b6e6",
    "本地免密代理填 http://127.0.0.1:7890 即可",
  ]) {
    const res = sanitizeAndValidateOutbound([safeSample], true, { charsSent: 0, bubblesSent: 0 }, 500, 3);
    assert.equal(res.ok, true, `Expected safe sample to pass: ${safeSample} (reason=${res.reason})`);
  }

  // (d) Internal subagent / sandbox redaction scrubs real tokens in-place while keeping diagnostics & placeholders intact
  const shortPlaceholder = "sk-" + "x".repeat(24);
  const scrubbed = redactInternalCredentials(
    `日志诊断：上游网关 401 (header=${fakeSk}, proxy=${fakeProxy})，建议参照示例 ${shortPlaceholder} 检查配置`,
  );
  assert.ok(!scrubbed.includes("K9mP4vQ8xL2n"));
  assert.ok(!scrubbed.includes("Tr9_mK4pQ2xL"));
  assert.ok(scrubbed.includes("sk-[REDACTED]"));
  assert.ok(scrubbed.includes("http://bot_user:[REDACTED]@proxy.internal.invalid:7890"));
  assert.ok(scrubbed.includes(shortPlaceholder));

  // (e) Multi-bubble partial failure reports exact sent count so model doesn't repeat bubble #1
  const sentTexts: string[] = [];
  const mockOb = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { message?: OneBotSegment[] };
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/send_group_msg") {
      const txt = (body.message ?? []).map((s) => String(s.data?.text ?? "")).join("");
      if (txt.includes("FAIL_SECOND_BUBBLE")) {
        res.end(JSON.stringify({ status: "failed", retcode: 1200, wording: "risk_rejected" }));
        return;
      }
      sentTexts.push(txt);
      res.end(JSON.stringify({ status: "ok", retcode: 0, data: { message_id: 70000 + sentTexts.length } }));
      return;
    }
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  });
  await new Promise<void>((r) => mockOb.listen(0, "127.0.0.1", () => r()));
  const port = (mockOb.address() as { port: number }).port;
  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v210-ob-", (raw) =>
    raw.replace("http://127.0.0.1:3003", `http://127.0.0.1:${port}`),
  );
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: path.join(tmp, "agent-home") });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: path.join(tmp, "memory"),
    });
    const turn = makeTurn({ triggeredByHumanAt: false });
    const partialRes = await qqMcp.sendMessage(turn, {
      segments: ["第一句已经成功送到群里啦", "FAIL_SECOND_BUBBLE"],
    });
    assert.equal(partialRes.ok, false);
    assert.equal(sentTexts.length, 1);
    assert.equal(turn.outboundBubbles, 1);
    assert.ok(partialRes.text.includes("前 1 条气泡已成功发出"));
    assert.ok(partialRes.text.includes("请勿重复发送已成功的前序内容"));
  } finally {
    mockOb.close();
    db.close();
    cleanupTmp(tmp);
  }
});

test("2. Per-person distillation fault isolation & Zero-Token memory operational noise hygiene", async () => {
  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v210-mem-");
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const memRoot = path.join(tmp, "memory");

  try {
    // Seed Person B (100000202) with an existing detailed group section (>250 bytes)
    const richOldSection =
      "在本群长期负责图形渲染引擎与 Vulkan 管线答疑，分享过延迟着色器调优方案、帧率分析工具链与显存对齐踩坑笔记，经常帮新人排查着色器编译报错，和大家约好周末一起复盘光追采样降噪对比测试。";
    const personBPath = path.join(memRoot, "public", "people", "100000202.md");
    fs.writeFileSync(
      personBPath,
      [
        "---",
        "name: 渲染老哥",
        "relation: 群技术骨干",
        "---",
        "",
        "## 基本印象",
        "",
        "熟悉图形学与 C++ 性能优化。",
        "",
        "## group:200000001",
        "",
        richOldSection,
        "",
      ].join("\n"),
      "utf8",
    );

    for (let i = 1; i <= 6; i++) {
      db.insertMessage({
        scope_key: "group:200000001",
        platform_msg_id: `m_${i}`,
        sender_id: i % 2 === 0 ? "100000201" : "100000202",
        sender_name: i % 2 === 0 ? "新群友甲" : "渲染老哥",
        is_bot: 0,
        is_self: 0,
        raw_text: `今天我们讨论了 Rust 异步运行时和音频 DSP 滤波器的第 ${i} 个细节`,
        rendered_text: `今天我们讨论了 Rust 异步运行时和音频 DSP 滤波器的第 ${i} 个细节`,
        media_json: "[]",
        ts_ms: 1_780_000_000_000 + i * 1000,
      });
    }

    const sess = {
      scope_key: "group:200000001",
      conversation_id: "conv_old",
      model_id: "gemini-4-neon-high",
      persona_hash: cfgMgr.snapshot.personaHash,
      last_context_tokens: 135_000,
      cumulative_input_tokens: 150_000,
      last_active_ms: Date.now() - 10_000,
      last_sleep_ms: 0,
    };
    db.upsertScopeSession(sess);

    // Fake driver returns valid group_working_note + valid Person A, but Person B has a lazy omission / drastic shrink!
    const fakeDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      executeTurn: async () => ({
        conversationId: "c",
        monologueText: "",
        lastStepContextTokens: 0,
        cumulativeInputTokens: 0,
        durationMs: 1,
        timedOut: false,
      }),
      runOneShotJson: async <T>() =>
        ({
          group_working_note: "本群近期重点讨论了 Rust 异步运行时调度与音频 DSP 滤波器设计。",
          people_updates: [
            {
              qq: "100000201",
              display_name: "新群友甲",
              basic_impression: "关注 Rust 与音频 DSP 开发。",
              group_note: "在群里积极分享了音频 DSP 滤波器实现心得。",
            },
            {
              qq: "100000202",
              display_name: "渲染老哥",
              basic_impression: "",
              group_note: "...其余同上",
            },
          ],
          diary_entry: "大家一起探讨了 Rust 异步与音频 DSP。",
        }) as unknown as T,
      invalidateScopeConversation: async () => {},
      scheduleScopeRotation: async () => "rotated_idle",
      onConfigOrPersonaUpdated: () => {},
      pollQuota: async () => null,
      getCurrentQuota: () => null,
      shutdown: async () => {},
    };

    const sleepRunner = new SleepRunner({
      configMgr: cfgMgr,
      db,
      driver: fakeDriver,
      memoryRoot: memRoot,
      agentHomeDir: path.join(tmp, "agent-home"),
    });

    const ok = await sleepRunner.distillSingleScope(sess);
    assert.equal(ok, true, "Batch must still succeed when only 1 person card failed validation!");

    // Group note & Person A committed!
    assert.ok(
      fs.readFileSync(path.join(memRoot, "public", "groups", "200000001.md"), "utf8").includes("音频 DSP"),
    );
    assert.ok(
      fs.readFileSync(path.join(memRoot, "public", "people", "100000201.md"), "utf8").includes("音频 DSP"),
    );
    // Person B's rich old section is 100% preserved untouched, and rejected snippet is parked in review_pending!
    const afterPersonB = fs.readFileSync(personBPath, "utf8");
    assert.ok(afterPersonB.includes(richOldSection));
    assert.ok(!afterPersonB.includes("其余同上"));
    const pendingFiles = fs.readdirSync(path.join(memRoot, "review_pending"));
    assert.ok(pendingFiles.some((f) => f.startsWith("person_rejected_100000202_")));

    // (b) Zero-Token Operational Noise Hygiene Scanner & CAS Cleaner
    const noisyGroupPath = path.join(memRoot, "public", "groups", "200000001.md");
    fs.writeFileSync(
      noisyGroupPath,
      [
        "# 群聊近期记忆 (200000001)",
        "",
        "- 群友们约好周五晚上一起联机打合作卡牌。",
        "- 已派后台小分身 #task_88ef12 去拆帧处理 51 帧动图。",
        "- 调用 sandbox_run_script 执行成功 exitCode=0。",
        "- 渲染老哥分享了最新的着色器调试技巧。",
      ].join("\n"),
      "utf8",
    );

    const scan = scanMemoryOperationalNoise(memRoot);
    assert.equal(scan.totalCandidates, 2);
    const hitFile = scan.files.find((f) => f.relPath === "public/groups/200000001.md");
    assert.ok(hitFile);
    assert.deepEqual(
      hitFile.candidates.map((c) => c.lineNumber),
      [4, 5],
    );

    // Stale revision must be rejected via CAS
    await assert.rejects(
      () =>
        cleanMemoryOperationalNoise({
          memoryRoot: memRoot,
          backupRootDir: path.join(tmp, "backups"),
          items: [{ relPath: hitFile.relPath, revision: "stale_rev_000", lineNumbers: [4] }],
        }),
      /内容已更新/,
    );

    const cleaned = await cleanMemoryOperationalNoise({
      memoryRoot: memRoot,
      backupRootDir: path.join(tmp, "backups"),
      items: [{ relPath: hitFile.relPath, revision: hitFile.revision, lineNumbers: [4, 5] }],
    });
    assert.equal(cleaned.cleanedFiles, 1);
    assert.equal(cleaned.removedLines, 2);
    const cleanedBody = fs.readFileSync(noisyGroupPath, "utf8");
    assert.ok(cleanedBody.includes("联机打合作卡牌") && cleanedBody.includes("着色器调试技巧"));
    assert.ok(!cleanedBody.includes("#task_88ef12") && !cleanedBody.includes("sandbox_run_script"));
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("3. BackgroundResourceScheduler halves concurrency and yields sleep_distill while foreground chat is busy", async () => {
  let fgBusy = true;
  const sched = new BackgroundResourceScheduler({
    capacityFn: () => 4,
    foregroundBusy: () => fgBusy,
    maxSleepYieldMs: 10_000,
  });

  try {
    // Foreground busy: capacity 4 -> limit 2
    assert.equal(sched.getStatus().limit, 2);

    // Enqueue a sleep_distill while foreground is busy -> should wait cleanly
    let sleepAcquired = false;
    const sleepPromise = sched.acquire("sleep_distill").then((rel) => {
      sleepAcquired = true;
      return rel;
    });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(sleepAcquired, false, "sleep_distill must yield while foreground is busy");

    // Heavy tasks still acquire up to foreground-halved limit (2)
    const relHeavy1 = await sched.acquire("heavy_task");
    const relHeavy2 = await sched.acquire("heavy_task");
    assert.equal(sched.getStatus().active, 2);

    // Aborting a queued 3rd heavy task cleans up pending queue immediately
    const ac = new AbortController();
    const abortedPromise = sched.acquire("heavy_task", ac.signal);
    ac.abort("cancelled_by_user");
    await assert.rejects(() => abortedPromise);

    relHeavy1();
    relHeavy2();

    // Foreground finishes turn -> limit restores to 4 and sleep_distill immediately drains!
    fgBusy = false;
    sched.notifyForegroundStateChanged();
    const relSleep = await sleepPromise;
    assert.equal(sleepAcquired, true);
    assert.equal(sched.getStatus().limit, 4);
    relSleep();
    assert.equal(sched.getStatus().active, 0);
  } finally {
    sched.stop();
  }
});

test("4. Dual-track voice: speechRanges silence cut, NTQQ local Ptt SILK cache revival, and Agy + Codex offline voice transcription", async () => {
  // (a) speechRanges finds quiet 160ms silence valley around 8s instead of hard-cutting at 10s
  const sr = 16000;
  const totalSamples = new Float32Array(sr * 13);
  totalSamples.fill(0.15); // active speech energy
  // Insert a 300ms silence pause at 8.0s ~ 8.3s
  for (let i = Math.floor(8.0 * sr); i < Math.floor(8.3 * sr); i++) {
    totalSamples[i] = 0.0005;
  }
  const ranges = speechRanges(totalSamples, sr);
  assert.equal(ranges.length, 2);
  assert.equal(ranges[1]!.overlap, false, "Natural silence pause cut should not require forced overlap");
  assert.ok(ranges[0]!.end >= 8.0 * sr && ranges[0]!.end <= 8.35 * sr);

  // joinTranscript deduplicates forced-cut overlap suffix/prefix
  assert.equal(joinTranscript("今天晚上一起去吃火锅", "吃火锅顺便聊聊新项目", true), "今天晚上一起去吃火锅顺便聊聊新项目");

  // encodePcm16LeToWav produces valid 44-byte RIFF WAVE header
  const wav = encodePcm16LeToWav(Buffer.alloc(320, 0), 16000);
  assert.equal(wav.length, 364);
  assert.equal(wav.toString("ascii", 0, 4), "RIFF");
  assert.equal(wav.toString("ascii", 8, 12), "WAVE");

  // (b) End-to-end NTQQ Ptt/<YYYY-MM>/Ori/<md5>.amr revival + offline transcription in BOTH Agy & Codex modes!
  const mockOb = http.createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    // Simulate SnowLuma /get_record expired / unavailable!
    if (req.url === "/get_record") {
      res.end(JSON.stringify({ status: "failed", retcode: -1, wording: "record_expired" }));
      return;
    }
    res.end(JSON.stringify({ status: "ok", retcode: 0, data: {} }));
  });
  await new Promise<void>((r) => mockOb.listen(0, "127.0.0.1", () => r()));
  const port = (mockOb.address() as { port: number }).port;

  const { tmp, cfgMgr } = setupTempWorkspace("qq-cortex-v210-voice-", (raw, tmpDir) => {
    const ntDir = path.join(tmpDir, "nt_data").replace(/\\/g, "\\\\");
    return raw
      .replace("http://127.0.0.1:3003", `http://127.0.0.1:${port}`)
      .replace('ntqq_data_dir = ""', `ntqq_data_dir = "${ntDir}"`);
  });
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const prevVoiceEnv = process.env.QQ_VOICE_COMMAND;

  try {
    // Create fake NTQQ Ptt/2026-12/Ori/<md5>.amr with valid SILK_V3 magic header
    const silkPayload = Buffer.concat([
      Buffer.from("\x02#!SILK_V3", "latin1"),
      Buffer.from("synthetic_silk_frames_for_offline_asr_test", "utf8"),
    ]);
    const silkMd5 = crypto.createHash("md5").update(silkPayload).digest("hex");
    const pttDir = path.join(tmp, "nt_data", "Ptt", "2026-12", "Ori");
    fs.mkdirSync(pttDir, { recursive: true });
    fs.writeFileSync(path.join(pttDir, `${silkMd5}.amr`), silkPayload);

    // Create a mock local offline voice worker script that reads stdin SILK bytes and outputs Chinese text
    const mockWorkerPath = path.join(tmp, "mock-voice-worker.mjs");
    fs.writeFileSync(
      mockWorkerPath,
      [
        'import fs from "node:fs";',
        "const buf = fs.readFileSync(0);",
        'if (!buf.toString("latin1", 0, 10).includes("#!SILK_V3")) process.exit(2);',
        'process.stdout.write("主人今晚八点记得上线测一下新版语音识别");',
      ].join("\n"),
      "utf8",
    );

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
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(path.join(tmp, "memory"), "100000001"),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, path.join(tmp, "state"))),
    });

    const reg = mediaResolver.registerInboundMedia("group:200000001", {
      kind: "voice",
      md5: silkMd5,
      fileRef: "expired_remote_voice.amr",
    });

    // When QQ_VOICE_COMMAND is unset (no voice pack installed), Codex rejects voice honestly
    delete process.env.QQ_VOICE_COMMAND;
    const codexTurnNoPack = makeTurn({ backend: "codex" });
    const noPackRes = await callCodexTool(
      router,
      codexTurnNoPack,
      "qq_prepare_media",
      { media_id: reg.mediaId },
      agentHome,
    );
    assert.ok(noPackRes.text.includes("无法直接收听语音"));

    // Now enable local offline voice worker via QQ_VOICE_COMMAND
    process.env.QQ_VOICE_COMMAND = JSON.stringify([process.execPath, mockWorkerPath]);

    // Codex backend now understands the QQ voice message via offline transcription!
    const codexTurn = makeTurn({ backend: "codex" });
    const codexVoiceRes = await callCodexTool(
      router,
      codexTurn,
      "qq_prepare_media",
      { media_id: reg.mediaId },
      agentHome,
    );
    assert.equal(codexVoiceRes.isError, false, codexVoiceRes.text);
    assert.ok(codexVoiceRes.text.includes("主人今晚八点记得上线测一下新版语音识别"));

    // Agy backend ALSO recovers the expired voice via local NTQQ Ptt cache + offline transcript!
    const agyTurn = makeTurn({ backend: "agy" });
    const agyVoiceRes = await qqMcp.prepareMedia(agyTurn, { media_id: reg.mediaId });
    assert.equal(agyVoiceRes.ok, true, agyVoiceRes.text);
    assert.ok(agyVoiceRes.text.includes("主人今晚八点记得上线测一下新版语音识别"));
  } finally {
    if (prevVoiceEnv === undefined) {
      delete process.env.QQ_VOICE_COMMAND;
    } else {
      process.env.QQ_VOICE_COMMAND = prevVoiceEnv;
    }
    mockOb.close();
    db.close();
    cleanupTmp(tmp);
  }
});
