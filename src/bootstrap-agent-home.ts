import fs from "node:fs";
import path from "node:path";

const PRE_TOOL_CHECK_MJS = `#!/usr/bin/env node
// PreToolUse 硬护栏钩子：零外部依赖，Fail-Closed 回调守护进程校验路径边界与工具配额

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function deny(reason) {
  process.stdout.write(JSON.stringify({ decision: "deny", reason }) + "\\n");
  process.exit(0);
}

function allow() {
  process.stdout.write(JSON.stringify({ decision: "allow" }) + "\\n");
  process.exit(0);
}

try {
  const raw = await readStdin();
  const payload = raw.trim() ? JSON.parse(raw) : {};
  const port = process.env.BOT_AGY_IPC_PORT;
  const secret = process.env.BOT_AGY_IPC_SECRET;
  const scopeKey = process.env.BOT_AGY_SCOPE_KEY || "";
  const procGen = process.env.BOT_AGY_PROC_GEN || "";
  const roleMode = process.env.BOT_AGY_ROLE_MODE || "chat";

  if (roleMode === "sleep_distill") {
    const toolName = String((payload && payload.toolCall && payload.toolCall.name) || "").trim();
    if (toolName === "finish") {
      allow();
    }
    deny("Sleep distillation mode is pure text/JSON extraction; only the finish tool is allowed.");
  }

  if (!port || !secret) {
    deny("Missing BOT_AGY_IPC_PORT or BOT_AGY_IPC_SECRET (fail-closed).");
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(\`http://127.0.0.1:\${port}/internal/pre-tool\`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": \`Bearer \${secret}\`,
        "X-Bot-Agy-Scope": scopeKey,
        "X-Bot-Agy-Proc-Gen": procGen,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!resp.ok) {
      deny(\`Daemon guard HTTP \${resp.status} (fail-closed).\`);
    }
    const decision = await resp.json();
    if (decision && decision.decision === "allow") {
      allow();
    }
    deny((decision && decision.reason) || "Blocked by PreToolUse policy.");
  } finally {
    clearTimeout(timer);
  }
} catch (err) {
  deny(\`PreToolUse guard error (fail-closed): \${err instanceof Error ? err.message : String(err)}\`);
}
`;

const PRE_INVOCATION_STEER_MJS = `#!/usr/bin/env node
// PreInvocation 运行中插话引导 (Mid-Turn Steering) 与撤回优雅刹停钩子：
// - invocationNum === 0 或无头蒸馏模式：0ms 本地直返 {}，零额外 HTTP 开销；
// - invocationNum >= 1：向守护进程拉取运行期间刚到达的追补/改口消息（injectSteps）或撤回终止信号（terminate）。

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function emitAndExit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
  process.exit(0);
}

try {
  const roleMode = process.env.BOT_AGY_ROLE_MODE || "chat";
  if (roleMode === "sleep_distill" || roleMode === "quota_poll") {
    emitAndExit({});
  }

  const raw = await readStdin();
  const payload = raw.trim() ? JSON.parse(raw) : {};
  const invocationNum = Number(payload.invocationNum ?? 0);

  if (!Number.isFinite(invocationNum) || invocationNum < 1) {
    emitAndExit({});
  }

  const port = process.env.BOT_AGY_IPC_PORT;
  const secret = process.env.BOT_AGY_IPC_SECRET;
  const scopeKey = process.env.BOT_AGY_SCOPE_KEY || "";
  const procGen = process.env.BOT_AGY_PROC_GEN || "";
  if (!port || !secret) {
    emitAndExit({});
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const resp = await fetch(\`http://127.0.0.1:\${port}/internal/pre-invocation\`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": \`Bearer \${secret}\`,
        "X-Bot-Agy-Scope": scopeKey,
        "X-Bot-Agy-Proc-Gen": procGen,
      },
      body: JSON.stringify({
        conversationId: payload.conversationId || "",
        invocationNum,
        initialNumSteps: Number(payload.initialNumSteps ?? 0),
      }),
      signal: controller.signal,
    });
    if (!resp.ok) {
      emitAndExit({});
    }
    const data = await resp.json();
    const out = {};
    if (Array.isArray(data?.injectSteps) && data.injectSteps.length > 0) {
      out.injectSteps = data.injectSteps;
    }
    if (typeof data?.terminationBehavior === "string" && data.terminationBehavior.length > 0) {
      out.terminationBehavior = data.terminationBehavior;
    }
    emitAndExit(out);
  } finally {
    clearTimeout(timer);
  }
} catch {
  emitAndExit({});
}
`;

const DAEMON_MCP_BRIDGE_MJS = `#!/usr/bin/env node
// 极薄 stdio-to-Daemon 同进程 MCP 转发垫片：
// 所有工具列表与工具执行 100% 运行在守护进程主进程内存空间，自动携带父 agy 进程不可伪造的 scope_key 与 proc_gen

import { createInterface } from "node:readline";

const port = process.env.BOT_AGY_IPC_PORT;
const secret = process.env.BOT_AGY_IPC_SECRET;
const scopeKey = process.env.BOT_AGY_SCOPE_KEY || "";
const procGen = process.env.BOT_AGY_PROC_GEN || "";

function sendJson(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

async function handleLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }

  const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;

  if (msg.method === "initialize") {
    if (hasId) {
      sendJson({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: (msg.params && msg.params.protocolVersion) || "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "bot-agy-daemon-mcp", version: "2.0.0" },
        },
      });
    }
    return;
  }

  if (msg.method === "ping") {
    if (hasId) sendJson({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (!hasId) {
    return;
  }

  if (!port || !secret) {
    sendJson({
      jsonrpc: "2.0",
      id: msg.id,
      error: { code: -32001, message: "Daemon IPC credentials missing (fail-closed)" },
    });
    return;
  }

  try {
    const resp = await fetch(\`http://127.0.0.1:\${port}/internal/mcp\`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": \`Bearer \${secret}\`,
        "X-Bot-Agy-Scope": scopeKey,
        "X-Bot-Agy-Proc-Gen": procGen,
      },
      body: JSON.stringify(msg),
    });
    const out = await resp.json();
    sendJson(out);
  } catch (err) {
    sendJson({
      jsonrpc: "2.0",
      id: msg.id,
      error: {
        code: -32002,
        message: \`Daemon MCP IPC call failed: \${err instanceof Error ? err.message : String(err)}\`,
      },
    });
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  void handleLine(line);
});
`;

function writeIfChanged(filePath: string, content: string): void {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, "utf8") === content) {
      return;
    }
  } catch {
    /* overwrite */
  }
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, content, "utf8");
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, content, "utf8");
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/**
 * 自动初始化被 .gitignore 排除的 agent-home/.agents 受控工作区（Hooks + MCP Bridge + 隔离 .git 根边界）：
 * 让克隆仓库的新用户无需手配绝对路径即可开箱启动，同时避免将动态路径与会话缓存提交进 Git。
 */
export function ensureAgentHomeWorkspace(
  agentHomeDir: string,
  nodeBin: string = process.execPath,
): void {
  const root = path.resolve(agentHomeDir);
  const resolvedNode = path.resolve(nodeBin);

  // 确保 agent-home 具备独立的 .git 边界目录，防止 agy CLI 向上遍历越过 agent-home 读取外层仓库配置
  const gitBoundaryDir = path.join(root, ".git");
  if (!fs.existsSync(gitBoundaryDir)) {
    fs.mkdirSync(gitBoundaryDir, { recursive: true });
    writeIfChanged(path.join(gitBoundaryDir, "HEAD"), "ref: refs/heads/main\n");
  }

  const preToolPath = path.join(root, ".agents", "hooks", "pre-tool-check.mjs");
  const preInvokePath = path.join(root, ".agents", "hooks", "pre-invocation-steer.mjs");
  const mcpBridgePath = path.join(root, ".agents", "mcp", "daemon-mcp-bridge.mjs");
  const hooksJsonPath = path.join(root, ".agents", "hooks.json");
  const pluginJsonPath = path.join(root, ".agents", "plugins", "bot-agy-core", "plugin.json");
  const mcpConfigPath = path.join(root, ".agents", "plugins", "bot-agy-core", "mcp_config.json");

  writeIfChanged(preToolPath, PRE_TOOL_CHECK_MJS);
  writeIfChanged(preInvokePath, PRE_INVOCATION_STEER_MJS);
  writeIfChanged(mcpBridgePath, DAEMON_MCP_BRIDGE_MJS);

  const hooksJson = JSON.stringify(
    {
      "bot-agy-security-and-quota-guard": {
        enabled: true,
        PreToolUse: [
          {
            matcher: ".*",
            hooks: [
              {
                type: "command",
                command: `"${resolvedNode}" "${preToolPath}"`,
                timeout: 8,
              },
            ],
          },
        ],
        PreInvocation: [
          {
            type: "command",
            command: `"${resolvedNode}" "${preInvokePath}"`,
            timeout: 5,
          },
        ],
      },
    },
    null,
    2,
  ) + "\n";
  writeIfChanged(hooksJsonPath, hooksJson);

  writeIfChanged(pluginJsonPath, JSON.stringify({ name: "bot-agy-core" }) + "\n");
  const mcpConfigJson =
    JSON.stringify(
      {
        mcpServers: {
          "bot-agy": {
            command: resolvedNode,
            args: [mcpBridgePath],
          },
        },
      },
      null,
      2,
    ) + "\n";
  writeIfChanged(mcpConfigPath, mcpConfigJson);
}
