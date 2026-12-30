import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { AgySessionPool } from "../src/drivers/agy-session-pool.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { IpcProcessSecretRegistry } from "../src/ipc/process-secrets.ts";

function makeTurnAuth(scopeKey: string, turnId: string): ActiveTurnAuth {
  return {
    turnId,
    scopeKey,
    procGen: "",
    conversationId: "",
    isGroup: scopeKey.startsWith("group:"),
    isMainChatTurn: true,
    triggerSenderId: "100000001",
    triggerMsgId: "m_1",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    taskSources: [{ senderId: "100000001", msgId: "m_1", direct: true, humanAt: true }],
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
  };
}

function createFixture(overrides?: {
  warmIdleTtlSec?: number;
  reuseFirstStepMs?: number;
  turnTimeoutMs?: number;
  idleReaperIntervalMs?: number;
}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2183-"));
  fs.mkdirSync(path.join(tmp, "config", "persona"), { recursive: true });
  const exampleCfg = fs.readFileSync(
    path.resolve("config/config.example.toml"),
    "utf8",
  );
  const patchedCfg = exampleCfg
    .replace(
      /warm_worker_idle_ttl_sec\s*=\s*\d+/,
      `warm_worker_idle_ttl_sec = ${overrides?.warmIdleTtlSec ?? 240}`,
    )
    .replace(
      /warm_reuse_first_step_timeout_ms\s*=\s*\d+/,
      `warm_reuse_first_step_timeout_ms = ${overrides?.reuseFirstStepMs ?? 25000}`,
    )
    .replace(
      /turn_timeout_ms\s*=\s*\d+/,
      `turn_timeout_ms = ${overrides?.turnTimeoutMs ?? 10000}`,
    );
  fs.writeFileSync(path.join(tmp, "config", "config.toml"), patchedCfg, "utf8");
  fs.copyFileSync(
    path.resolve("config/persona/agent.example.md"),
    path.join(tmp, "config", "persona", "agent.md"),
  );
  fs.copyFileSync(
    path.resolve("config/persona/attention_rules.example.md"),
    path.join(tmp, "config", "persona", "attention_rules.md"),
  );

  const mockScript = path.join(tmp, "mock-agy.mjs");
  const spawnLogPath = path.join(tmp, "spawn-log.jsonl");
  fs.writeFileSync(spawnLogPath, "", "utf8");
  fs.writeFileSync(
    mockScript,
    [
      'import fs from "node:fs";',
      'import readline from "node:readline";',
      "const args = process.argv.slice(2);",
      'const convIdx = args.indexOf("--conversation");',
      'const resumedConv = convIdx >= 0 ? args[convIdx + 1] : "";',
      'const convId = resumedConv || "conv_mock_1";',
      "const procGen = process.env.BOT_AGY_PROC_GEN || \"\";",
      "const spawnRecord = { pid: process.pid, procGen, resumedConv, args };",
      `fs.appendFileSync(${JSON.stringify(spawnLogPath)}, JSON.stringify(spawnRecord) + "\\n");`,
      'console.log(JSON.stringify({ event: "init", conversation_id: convId }));',
      "let turnIndex = 0;",
      "const rl = readline.createInterface({ input: process.stdin });",
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  turnIndex += 1;",
      "  const msg = JSON.parse(line);",
      '  const text = String(msg?.message?.content ?? "");',
      '  if (text.includes("[ZOMBIE_ON_REUSE]") && turnIndex >= 2) {',
      "    // Simulate half-open zombie hang on reused warm worker: emit 0 events",
      "    return;",
      "  }",
      '  if (text.includes("[SLOW_AFTER_FIRST_STEP]")) {',
      '    setTimeout(() => {',
      '      console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_type: "agent_response", text_delta: "slow_ok:" + process.pid } }));',
      "    }, 20);",
      '    setTimeout(() => {',
      '      console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "slow_ok:" + process.pid, usage: { input_tokens: 120 } } }));',
      "    }, 320);",
      "    return;",
      "  }",
      '  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: convId, step_type: "agent_response", text_delta: "ok:" + process.pid } }));',
      '  console.log(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: convId, response: "ok:" + process.pid, usage: { input_tokens: 100 } } }));',
      "});",
    ].join("\n"),
    "utf8",
  );

  const cfgMgr = new ConfigManager(tmp);
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  const registry = new IpcProcessSecretRegistry();
  const fallbackSecret = crypto
    .createHash("sha256")
    .update("v2183-test-ipc")
    .digest("hex");

  const pool = new AgySessionPool({
    configMgr: cfgMgr,
    db,
    agentHomeDir: path.join(tmp, "agent-home"),
    stateDir: path.join(tmp, "state"),
    ipcPort: 18799,
    ipcSecret: fallbackSecret,
    ipcSecretRegistry: registry,
    idleReaperIntervalMs: overrides?.idleReaperIntervalMs ?? 30_000,
    spawnFn: ((_cmd: string, args: readonly string[], opts: object) =>
      spawn(process.execPath, [mockScript, ...args], opts as never)) as typeof spawn,
  });

  const readSpawnLog = (): Array<{
    pid: number;
    procGen: string;
    resumedConv: string;
    args: string[];
  }> =>
    fs
      .readFileSync(spawnLogPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => JSON.parse(l));

  const cleanup = async () => {
    await pool.shutdown();
    db.close();
    await delay(80);
    fs.rmSync(tmp, { recursive: true, force: true });
  };

  return { tmp, cfgMgr, db, registry, pool, readSpawnLog, cleanup };
}

test("v2.18.3: zombie reused warm worker triggers fast first-step respawn with --conversation without waiting full 90s turn_timeout_ms", async () => {
  const f = createFixture({
    turnTimeoutMs: 10_000,
    reuseFirstStepMs: 160,
    warmIdleTtlSec: 240,
  });
  try {
    const scope = "group:200000001";
    const t1 = makeTurnAuth(scope, "turn_1");
    const r1 = await f.pool.executeTurn(scope, "第一轮正常提问", t1);
    assert.equal(r1.timedOut, false);
    assert.equal(r1.error, undefined);
    assert.equal(r1.conversationId, "conv_mock_1");
    assert.equal(f.pool.getWarmWorkerCount(), 1);

    const spawnsAfterT1 = f.readSpawnLog();
    assert.equal(spawnsAfterT1.length, 1);
    const firstWorker = spawnsAfterT1[0]!;

    // Turn 2 reuses firstWorker, which hangs silently (0 events). Fast 160ms guard must kill it and respawn fresh worker with --conversation conv_mock_1.
    const t2Start = Date.now();
    const t2 = makeTurnAuth(scope, "turn_2");
    const r2 = await f.pool.executeTurn(scope, "[ZOMBIE_ON_REUSE] 第二轮复用遇假死", t2);
    const elapsed = Date.now() - t2Start;

    assert.equal(r2.timedOut, false);
    assert.equal(r2.error, undefined);
    assert.equal(r2.conversationId, "conv_mock_1");
    assert.ok(elapsed < 4000, `Expected fast respawn well below 10s turn_timeout_ms, got ${elapsed}ms`);

    const spawnsAfterT2 = f.readSpawnLog();
    assert.equal(spawnsAfterT2.length, 2);
    const secondWorker = spawnsAfterT2[1]!;
    assert.notEqual(secondWorker.pid, firstWorker.pid);
    assert.notEqual(secondWorker.procGen, firstWorker.procGen);
    assert.equal(secondWorker.resumedConv, "conv_mock_1");
    assert.match(r2.monologueText, new RegExp(`ok:${secondWorker.pid}`));
  } finally {
    await f.cleanup();
  }
});

test("v2.18.3: reused warm worker that emits first step_update promptly is NOT interrupted by fast first-step guard", async () => {
  const f = createFixture({
    turnTimeoutMs: 10_000,
    reuseFirstStepMs: 140,
    warmIdleTtlSec: 240,
  });
  try {
    const scope = "group:200000001";
    const r1 = await f.pool.executeTurn(scope, "首轮预热", makeTurnAuth(scope, "turn_warm_1"));
    assert.equal(r1.error, undefined);

    // Emits step_update at 20ms (< 140ms) and finishes at 320ms (> 140ms): must stay on the same warm worker!
    const r2 = await f.pool.executeTurn(
      scope,
      "[SLOW_AFTER_FIRST_STEP] 正常长思考轮次",
      makeTurnAuth(scope, "turn_warm_2"),
    );
    assert.equal(r2.timedOut, false);
    assert.equal(r2.error, undefined);

    const spawns = f.readSpawnLog();
    assert.equal(spawns.length, 1, "Must keep reusing the single active warm worker");
    assert.match(r2.monologueText, new RegExp(`slow_ok:${spawns[0]!.pid}`));
  } finally {
    await f.cleanup();
  }
});

test("v2.18.3: cancelled/recalled turn on zombie reused worker aborts at fast timeout without respawning", async () => {
  const f = createFixture({
    turnTimeoutMs: 10_000,
    reuseFirstStepMs: 140,
    warmIdleTtlSec: 240,
  });
  try {
    const scope = "group:200000001";
    await f.pool.executeTurn(scope, "首轮预热", makeTurnAuth(scope, "turn_c1"));

    const t2 = makeTurnAuth(scope, "turn_c2");
    setTimeout(() => {
      t2.cancelled = true;
    }, 40);

    const res = await f.pool.executeTurn(scope, "[ZOMBIE_ON_REUSE] 撤回消息", t2);
    assert.equal(res.timedOut, true);
    assert.equal(f.readSpawnLog().length, 1, "Cancelled turn must not respawn a fresh worker");
  } finally {
    await f.cleanup();
  }
});

test("v2.18.3: idle warm worker is proactively reaped after warm_worker_idle_ttl_sec and seamlessly resumed on next turn", async () => {
  const f = createFixture({
    turnTimeoutMs: 10_000,
    reuseFirstStepMs: 25_000,
    warmIdleTtlSec: 1,
    idleReaperIntervalMs: 60,
  });
  try {
    const scope = "group:200000001";
    const r1 = await f.pool.executeTurn(scope, "首轮对话", makeTurnAuth(scope, "turn_ttl_1"));
    assert.equal(r1.error, undefined);
    assert.equal(f.pool.getWarmWorkerCount(), 1);

    // Wait > 1s for proactive background reaper to evict the idle warm worker
    await delay(1250);
    assert.equal(f.pool.getWarmWorkerCount(), 0, "Expired idle warm worker must be reaped");

    // Next turn seamlessly spawns a fresh worker resuming conv_mock_1
    const r2 = await f.pool.executeTurn(scope, "闲置后再唤醒", makeTurnAuth(scope, "turn_ttl_2"));
    assert.equal(r2.timedOut, false);
    assert.equal(r2.error, undefined);
    const spawns = f.readSpawnLog();
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1]!.resumedConv, "conv_mock_1");
  } finally {
    await f.cleanup();
  }
});
