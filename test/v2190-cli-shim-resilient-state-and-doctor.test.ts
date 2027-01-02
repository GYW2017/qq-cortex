import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runDoctor } from "../scripts/doctor.ts";
import {
  buildSafeCliLaunchSpec,
  extractNpmNodeTargetFromCmd,
  isProcessPidAlive,
  killProcessTreeAndWait,
  runBoundedCliCommand,
} from "../src/utils/cli-launch.ts";
import {
  lastGoodSnapshotPath,
  readResilientJsonStateSync,
  writeResilientJsonStateSync,
} from "../src/utils/resilient-json-state.ts";

test("v2.19.0-1: Windows .cmd npm shim direct-Node extractor & runBoundedCliCommand preserve complex quotes/%VAR%/newlines without cmd.exe mangling, and killProcessTreeAndWait reaps grandchild trees", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2190-cli-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  // 1. Create a standard npm-generated Windows .cmd shim + underlying ES module target
  const pkgBinDir = path.join(tmpDir, "node_modules", "demo-cli", "bin");
  fs.mkdirSync(pkgBinDir, { recursive: true });
  const jsEntry = path.join(pkgBinDir, "cli.mjs");
  fs.writeFileSync(
    jsEntry,
    `import process from "node:process";\nconsole.log(JSON.stringify({ argv: process.argv.slice(2) }));\n`,
    "utf8",
  );

  const cmdShim = path.join(tmpDir, "demo-cli.cmd");
  fs.writeFileSync(
    cmdShim,
    [
      "@ECHO off",
      "GOTO start",
      ":find_dp0",
      "SET dp0=%~dp0",
      "EXIT /b",
      ":start",
      "SETLOCAL",
      "CALL :find_dp0",
      `"%dp0%\\node_modules\\demo-cli\\bin\\cli.mjs" %*`,
    ].join("\r\n"),
    "utf8",
  );

  const extracted = extractNpmNodeTargetFromCmd(cmdShim);
  assert.equal(extracted, jsEntry);

  const spec = buildSafeCliLaunchSpec(cmdShim, ["-p", 'hello "%PATH%" & <tag>'], {
    platform: "win32",
  });
  assert.equal(spec.launchMode, "npm_shim_node_direct");
  assert.equal(spec.command, process.execPath);
  assert.equal(spec.args[0], jsEntry);

  // Execute with hostile cmd.exe characters (%SystemRoot%, quotes, ampersands, pipes, newlines)
  const trickyArg = 'Line1 "%SystemRoot%" & echo PWNED | <xml>\nLine2 "quoted" 100% safe!';
  if (process.platform === "win32") {
    const execRes = await runBoundedCliCommand({
      bin: cmdShim,
      args: ["--prompt", trickyArg],
      timeoutMs: 8000,
    });
    assert.equal(execRes.launchMode, "npm_shim_node_direct");
    const parsed = JSON.parse(execRes.stdout.trim()) as { argv: string[] };
    assert.deepEqual(parsed.argv, ["--prompt", trickyArg]);
  } else {
    const execRes = await runBoundedCliCommand({
      bin: jsEntry,
      args: ["--prompt", trickyArg],
      timeoutMs: 8000,
    });
    assert.equal(execRes.launchMode, "node_direct");
    const parsed = JSON.parse(execRes.stdout.trim()) as { argv: string[] };
    assert.deepEqual(parsed.argv, ["--prompt", trickyArg]);
  }

  // 2. Verify killProcessTreeAndWait terminates both parent AND spawned grandchild process!
  const pidFile = path.join(tmpDir, "grandchild.pid");
  const parentScript = path.join(tmpDir, "spawn-tree.mjs");
  fs.writeFileSync(
    parentScript,
    [
      `import { spawn } from "node:child_process";`,
      `import fs from "node:fs";`,
      `const grand = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(grand.pid), "utf8");`,
      `console.log("TREE_READY");`,
      `setInterval(() => {}, 1000);`,
    ].join("\n"),
    "utf8",
  );

  const parentChild = spawn(process.execPath, [parentScript], {
    windowsHide: true,
    detached: process.platform !== "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });

  await new Promise<void>((resolve, reject) => {
    const to = setTimeout(() => reject(new Error("Timed out waiting for TREE_READY")), 5000);
    parentChild.stdout.on("data", (d: Buffer) => {
      if (d.toString("utf8").includes("TREE_READY")) {
        clearTimeout(to);
        resolve();
      }
    });
  });

  const grandPid = Number(fs.readFileSync(pidFile, "utf8").trim());
  assert.ok(grandPid > 0 && isProcessPidAlive(grandPid), "Grandchild should be alive before kill");

  const killed = await killProcessTreeAndWait(parentChild, { graceMs: 3000 });
  assert.equal(killed, true);
  // Brief settle window for OS PID table reap
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(isProcessPidAlive(parentChild.pid), false, "Parent process must be dead");
  assert.equal(isProcessPidAlive(grandPid), false, "Grandchild process must also be dead");
});

test("v2.19.0-2: Resilient dual-snapshot JSON state (.last-good.json) self-heals truncated/empty state files and preserves .corrupt-*.bak evidence", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2190-state-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  interface DemoSyncState {
    lastLocalBriefDate: string;
    seenQuotaResetWaveKeys: string[];
  }

  const stateFile = path.join(tmpDir, "grok_sync_state.json");
  const goodState: DemoSyncState = {
    lastLocalBriefDate: "2027-01-03",
    seenQuotaResetWaveKeys: ["antigravity:reset_now:2138086935554113935"],
  };

  writeResilientJsonStateSync(stateFile, goodState);
  assert.equal(fs.existsSync(stateFile), true);
  assert.equal(fs.existsSync(lastGoodSnapshotPath(stateFile)), true);

  // Simulate mid-write power loss leaving truncated half-JSON in primary state file
  fs.writeFileSync(stateFile, '{"lastLocalBriefDate": "2027-01-03", "seenQuotaResetWaveKeys": ["anti', "utf8");

  const recoveries: Array<{ reason: string; corruptBackupPath?: string; usedLastGood: boolean }> = [];
  const recovered = readResilientJsonStateSync<DemoSyncState>(stateFile, {
    fallback: () => ({ lastLocalBriefDate: "", seenQuotaResetWaveKeys: [] }),
    validate: (p) => {
      if (!p || typeof p !== "object" || Array.isArray(p)) return null;
      const obj = p as DemoSyncState;
      return Array.isArray(obj.seenQuotaResetWaveKeys) ? obj : null;
    },
    onRecovered: (info) => recoveries.push(info),
  });

  assert.deepEqual(recovered, goodState);
  assert.equal(recoveries.length, 1);
  assert.equal(recoveries[0]?.usedLastGood, true);
  assert.ok(
    recoveries[0]?.corruptBackupPath && fs.existsSync(recoveries[0]!.corruptBackupPath!),
    "Corrupted file must be preserved as .corrupt-*.bak",
  );
  // Primary file must also be healed on disk
  assert.deepEqual(JSON.parse(fs.readFileSync(stateFile, "utf8")), goodState);

  // Simulate missing primary file (interrupted mid-rename) -> still heals from .last-good.json
  fs.rmSync(stateFile, { force: true });
  const healedMissing = readResilientJsonStateSync<DemoSyncState>(stateFile, {
    fallback: () => ({ lastLocalBriefDate: "", seenQuotaResetWaveKeys: [] }),
  });
  assert.deepEqual(healedMissing, goodState);
  assert.equal(fs.existsSync(stateFile), true);
});

test("v2.19.0-3: Read-only Doctor checks validate full stack without creating/mutating files and strictly mask QQ IDs & proxy endpoints", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2190-doctor-"));
  t.after(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
  let toml = fs.readFileSync(path.resolve("config", "config.example.toml"), "utf8");
  toml = toml.replace('proxy_url = ""', 'proxy_url = "http://127.0.0.1:18080"');
  fs.writeFileSync(path.join(tmpRoot, "config", "config.toml"), toml, "utf8");
  fs.cpSync(
    path.resolve("config", "persona", "agent.example.md"),
    path.join(tmpRoot, "config", "persona", "agent.md"),
  );
  fs.cpSync(
    path.resolve("config", "persona", "attention_rules.example.md"),
    path.join(tmpRoot, "config", "persona", "attention_rules.md"),
  );

  const snapshotFilesBefore = fs.readdirSync(tmpRoot).sort();
  const report = await runDoctor({
    rootDir: tmpRoot,
    skipLiveNetworkProbes: true,
  });
  const snapshotFilesAfter = fs.readdirSync(tmpRoot).sort();

  // Strictly read-only: must not create agent-home/, data/, memory/, or logs/
  assert.deepEqual(snapshotFilesAfter, snapshotFilesBefore);

  const serialized = JSON.stringify(report);
  // Must mask QQ numbers (100000001 / 100000002 -> 10***01 / 10***02) and never echo proxy endpoint
  assert.ok(!serialized.includes("100000001"), "Full owner QQ must be masked in doctor report");
  assert.ok(!serialized.includes("100000002"), "Full bot QQ must be masked in doctor report");
  assert.ok(!serialized.includes("18080"), "Proxy port must never appear in doctor report");
  assert.ok(report.checks.some((c) => c.id === "runtime.node" && c.status === "ok"));
  assert.ok(report.checks.some((c) => c.id === "config.schema" && c.status === "ok"));
});
