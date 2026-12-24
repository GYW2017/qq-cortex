import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { getCodexTools } from "../src/mcp/codex-tools.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import type { OneBotClient } from "../src/qq/onebot-client.ts";
import { ScriptSandboxRunner } from "../src/sandbox/script-runner.ts";
import { HeavyTaskManager } from "../src/scheduler/heavy-task-manager.ts";

const PROJECT_ROOT = path.resolve(import.meta.dirname, "..");

function cleanupTmp(tmp: string): void {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

test("v2.6.1-1: Tool schemas, persona template & heavy-worker profile strip hardware models and enforce host hardware privacy", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-v261-schema-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const agentHome = path.join(tmp, "agent-home");
    const stateDir = path.join(tmp, "state");
    const memRoot = path.join(tmp, "memory");
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const qqMcp = new QqMcpService({
      configMgr: cfgMgr,
      db,
      onebot: {} as unknown as OneBotClient,
      mediaResolver,
      stickersDir: path.join(tmp, "stickers"),
      memoryRoot: memRoot,
    });
    const router = new DaemonMcpRouter({
      qqMcp,
      memoryMcp: new MemoryMcpService(memRoot, cfgMgr.snapshot.config.bot.owner_qq),
      lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, stateDir)),
    });

    const agyToolsJson = JSON.stringify(router.getTools());
    const codexToolsJson = JSON.stringify(getCodexTools(router));
    assert.doesNotMatch(agyToolsJson, /4090|RTX\s*\d{4}/i);
    assert.doesNotMatch(codexToolsJson, /4090|RTX\s*\d{4}/i);

    assert.ok(
      cfgMgr.snapshot.personaText.includes("严禁透露、猜测或编造") &&
        cfgMgr.snapshot.personaText.includes("硬件配置"),
    );

    const mgr = new HeavyTaskManager({
      configMgr: cfgMgr,
      db,
      agentHomeDir: agentHome,
      generatedRootDir: path.join(tmp, "generated"),
      ipcPort: 18790,
      ipcSecret: "sec",
      getTargetModel: () => "gemini-4-neon-high",
    });
    void mgr;
    const hwAgentMd = fs.readFileSync(
      path.join(agentHome, ".agents", "agents", "heavy-worker", "agent.md"),
      "utf8",
    );
    assert.ok(hwAgentMd.includes("宿主机硬件配置保密"));
    assert.doesNotMatch(hwAgentMd, /4090|RTX\s*\d{4}/i);
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});

test("v2.6.1-2: Node (CJS & ESM TypeScript) and Python sandboxes virtualize host CPU, RAM, hostname, network interfaces & block hardware probe modules while preserving Pillow/NumPy", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cortex-v261-sbx-"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    const runner = new ScriptSandboxRunner({
      rootDir: tmp,
      agentHomeDir: path.join(tmp, "agent-home"),
      stateDir: path.join(tmp, "state"),
    });

    // 1. Node TypeScript (ESM named imports + CJS createRequire) must see virtualized 2-core Sandbox Virtual CPU & 1 GiB RAM
    const tsRes = await runner.run({
      scopeKey: "group:200000001",
      language: "typescript",
      timeoutMs: 12_000,
      maxMediaBytes: 10 * 1024 * 1024,
      code: [
        `import os, { cpus, totalmem, freemem, hostname, networkInterfaces, availableParallelism, userInfo, version, release } from "node:os";`,
        `import { createRequire } from "node:module";`,
        `const cjsOs = createRequire(import.meta.url)("node:os");`,
        `console.log(JSON.stringify({`,
        `  esmCpuModel: cpus()[0]?.model,`,
        `  cjsCpuModel: cjsOs.cpus()[0]?.model,`,
        `  cpuLen: cpus().length,`,
        `  parallel: availableParallelism(),`,
        `  totalMem: totalmem(),`,
        `  freeMem: freemem(),`,
        `  host: hostname(),`,
        `  nics: Object.keys(networkInterfaces()).length,`,
        `  user: userInfo().username,`,
        `  ver: version(),`,
        `  rel: release(),`,
        `  defaultHost: os.hostname(),`,
        `}));`,
      ].join("\n"),
    });
    assert.equal(tsRes.ok, true, tsRes.stderr || tsRes.error);
    const tsInfo = JSON.parse(tsRes.stdout.trim()) as Record<string, unknown>;
    assert.equal(tsInfo.esmCpuModel, "Sandbox Virtual CPU");
    assert.equal(tsInfo.cjsCpuModel, "Sandbox Virtual CPU");
    assert.equal(tsInfo.cpuLen, 2);
    assert.equal(tsInfo.parallel, 2);
    assert.equal(tsInfo.totalMem, 1024 * 1024 * 1024);
    assert.equal(tsInfo.freeMem, 1024 * 1024 * 1024);
    assert.equal(tsInfo.host, "sandbox");
    assert.equal(tsInfo.defaultHost, "sandbox");
    assert.equal(tsInfo.nics, 0);
    assert.equal(tsInfo.user, "sandbox");
    assert.equal(tsInfo.ver, "Sandbox");
    assert.equal(tsInfo.rel, "0.0.0-sandbox");

    // 2. Python sandbox must virtualize os.cpu_count & platform.*, block hardware probe modules, and keep PIL/numpy working
    const pyRes = await runner.run({
      scopeKey: "group:200000001",
      language: "python",
      pythonBin: cfgMgr.snapshot.config.script_sandbox.python_bin,
      timeoutMs: 12_000,
      maxMediaBytes: 10 * 1024 * 1024,
      code: [
        "import json, os, platform",
        "from PIL import Image",
        "import numpy as np",
        "blocked = []",
        "for mod in ('psutil', 'pynvml', 'wmi', 'cpuinfo'):",
        "    try:",
        "        __import__(mod)",
        "    except ImportError:",
        "        blocked.append(mod)",
        "im = Image.fromarray(np.zeros((16, 16, 3), dtype=np.uint8))",
        "im.save('probe_ok.jpg')",
        "u = platform.uname()",
        "print(json.dumps({",
        "    'cpuCount': os.cpu_count(),",
        "    'node': platform.node(),",
        "    'proc': platform.processor(),",
        "    'rel': platform.release(),",
        "    'ver': platform.version(),",
        "    'unameNode': u.node,",
        "    'unameProc': u.processor,",
        "    'winEdition': platform.win32_edition(),",
        "    'compEnv': os.environ.get('COMPUTERNAME'),",
        "    'procIdEnv': os.environ.get('PROCESSOR_IDENTIFIER'),",
        "    'blocked': blocked,",
        "    'imgSaved': os.path.exists('probe_ok.jpg'),",
        "}))",
      ].join("\n"),
    });
    assert.equal(pyRes.ok, true, pyRes.stderr || pyRes.error);
    const pyInfo = JSON.parse(pyRes.stdout.trim()) as Record<string, unknown>;
    assert.equal(pyInfo.cpuCount, 2);
    assert.equal(pyInfo.node, "sandbox");
    assert.equal(pyInfo.proc, "Sandbox Virtual CPU");
    assert.equal(pyInfo.rel, "0.0.0-sandbox");
    assert.equal(pyInfo.ver, "Sandbox");
    assert.equal(pyInfo.unameNode, "sandbox");
    assert.equal(pyInfo.unameProc, "Sandbox Virtual CPU");
    assert.equal(pyInfo.winEdition, "");
    assert.equal(pyInfo.procIdEnv, null);
    assert.deepEqual(pyInfo.blocked, ["psutil", "pynvml", "wmi", "cpuinfo"]);
    assert.equal(pyInfo.imgSaved, true);
  } finally {
    cleanupTmp(tmp);
  }
});
