import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ensureAgentHomeWorkspace } from "./bootstrap-agent-home.ts";
import { ConfigManager } from "./config.ts";
import { BrowserTaskManager } from "./browser/browser-task-manager.ts";
import { RuntimeDB } from "./db.ts";
import { DrawingManager } from "./drawing/image-provider.ts";
import { AgySessionPool } from "./drivers/agy-session-pool.ts";
import { CodexDriver } from "./drivers/codex-driver.ts";
import { ExtensionRegistry } from "./extensions/registry.ts";
import { HardGuard } from "./gate/hard-guard.ts";
import { Local4BGate } from "./gate/local-4b-gate.ts";
import { PreToolGuard, type PreToolHookInput } from "./guard/pre-tool-hook.ts";
import { IpcProcessSecretRegistry } from "./ipc/process-secrets.ts";
import { LifeMcpService } from "./mcp/life-mcp.ts";
import { MemoryMcpService } from "./mcp/memory-mcp.ts";
import { QqMcpService } from "./mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "./mcp/router.ts";
import { CardInspector } from "./qq/card-inspector.ts";
import { MediaResolver } from "./qq/media-resolver.ts";
import { OneBotClient } from "./qq/onebot-client.ts";
import { QqMusicService } from "./qq/qq-music.ts";
import { ScriptSandboxRunner } from "./sandbox/script-runner.ts";
import { BackgroundResourceScheduler } from "./scheduler/background-resources.ts";
import { GrokFeedSync } from "./scheduler/grok-feed-sync.ts";
import { HeavyTaskManager } from "./scheduler/heavy-task-manager.ts";
import { SleepRunner } from "./scheduler/sleep-runner.ts";
import { TurnQueue } from "./scheduler/turn-queue.ts";
import { ActivityBus } from "./webui/activity-bus.ts";
import { WebUiController } from "./webui/webui-server.ts";
import { WhaleTownService } from "./whaletown/whaletown-service.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireSingleInstanceLock(lockPath: string): () => void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const myPidText = String(process.pid);

  const tryCreateExclusive = (): boolean => {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeFileSync(fd, myPidText, "utf8");
      } finally {
        fs.closeSync(fd);
      }
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        return false;
      }
      throw err;
    }
  };

  if (!tryCreateExclusive()) {
    let existingPid = 0;
    try {
      existingPid = Number(fs.readFileSync(lockPath, "utf8").trim());
    } catch {
      existingPid = 0;
    }
    if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
      throw new Error(
        `Another BotAgy_Daemon instance is already running (PID=${existingPid}). Refusing duplicate startup.`,
      );
    }
    // Stale lock file from dead process: atomically replace via temp + rename
    const tmpLock = `${lockPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpLock, myPidText, "utf8");
    fs.renameSync(tmpLock, lockPath);
  }

  return () => {
    try {
      if (fs.existsSync(lockPath)) {
        const recorded = Number(fs.readFileSync(lockPath, "utf8").trim());
        if (recorded === process.pid) {
          fs.rmSync(lockPath, { force: true });
        }
      }
    } catch {
      // ignore
    }
  };
}

function verifyIpcBearerHeader(authHeader: string | undefined, expectedSecret: string): boolean {
  if (typeof authHeader !== "string" || !expectedSecret) return false;
  const expectedBuf = Buffer.from(`Bearer ${expectedSecret}`, "utf8");
  const actualBuf = Buffer.from(authHeader, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

async function main(): Promise<void> {
  const stateDir = path.join(ROOT_DIR, "data", "state");
  const releaseLock = acquireSingleInstanceLock(path.join(stateDir, "daemon.lock"));

  const configMgr = new ConfigManager(ROOT_DIR);
  const initCfg = configMgr.snapshot.config;

  const db = new RuntimeDB(path.join(ROOT_DIR, "data", "runtime.sqlite"), initCfg.models.backend);
  const agentHomeDir = path.join(ROOT_DIR, "agent-home");
  ensureAgentHomeWorkspace(agentHomeDir);
  const memoryRoot = path.join(ROOT_DIR, "memory");
  const stickersDir = path.join(ROOT_DIR, "data", "stickers");

  const ipcSecret = crypto.randomBytes(32).toString("hex");
  const ipcSecretRegistry = new IpcProcessSecretRegistry();
  const ipcHost = initCfg.network.daemon_ipc_host;
  const ipcPort = initCfg.network.daemon_ipc_port;

  const drawingMgr = new DrawingManager(ROOT_DIR, {
    allowLegacySeed: initCfg.models.backend !== "codex",
    getPythonBin: () => configMgr.snapshot.config.script_sandbox.python_bin,
  });
  const preToolGuard = new PreToolGuard(agentHomeDir, drawingMgr);
  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(configMgr, stateDir);
  const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir });
  const onebot = new OneBotClient({ configMgr, db, mediaResolver });
  const qqMusic = new QqMusicService(stateDir);
  const cardInspector = new CardInspector({
    agentHomeDir,
    rootDir: ROOT_DIR,
    getProxyUrl: () => configMgr.snapshot.config.network.proxy_url,
    getFfmpegBin: () => mediaResolver.resolveFfmpegExecutable(),
    getPythonBin: () => configMgr.snapshot.config.script_sandbox.python_bin,
  });
  const scriptRunner = new ScriptSandboxRunner({
    rootDir: ROOT_DIR,
    agentHomeDir,
    stateDir,
  });
  const extensionRegistry = new ExtensionRegistry({
    extensionsDir: path.join(ROOT_DIR, "extensions"),
    configMgr,
    scriptRunner,
  });
  preToolGuard.setOwnerOnlyToolPredicate((subTool) => extensionRegistry.isOwnerOnlyTool(subTool));

  const qqMcp = new QqMcpService({
    configMgr,
    db,
    onebot,
    mediaResolver,
    stickersDir,
    memoryRoot,
    drawingMgr,
    qqMusic,
    cardInspector,
    scriptRunner,
  });
  const memoryMcp = new MemoryMcpService(
    memoryRoot,
    initCfg.bot.owner_qq,
    path.join(ROOT_DIR, "data", "memory_index.sqlite"),
  );
  const lifeMcp = new LifeMcpService(
    db,
    gate4b,
    () => configMgr.snapshot.config.bot.owner_qq,
  );
  const activityBus = new ActivityBus(300);
  qqMcp.setActivityBus(activityBus);
  const whaleTown = new WhaleTownService({
    rootDir: ROOT_DIR,
    configMgr,
    activityBus,
    notifyOwnerDm: async (text: string) => {
      const ownerQq = String(configMgr.snapshot.config.bot.owner_qq ?? "").trim();
      if (!ownerQq || !configMgr.snapshot.config.network.outbound_enabled) return;
      await onebot.sendPrivateSegments(ownerQq, [{ type: "text", data: { text } }]);
    },
  });
  const mcpRouter = new DaemonMcpRouter({
    qqMcp,
    memoryMcp,
    lifeMcp,
    extensionRegistry,
    whaleTown,
  });

  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    console.error("[BotAgy_Daemon] Unhandled Promise Rejection:", msg);
    activityBus.push({
      kind: "system",
      summary: `[异常捕获] 未处理的异步异常已被守护兜底拦截：${(reason instanceof Error ? reason.message : String(reason)).slice(0, 160)}`,
    });
  });
  process.on("uncaughtException", (err) => {
    console.error("[BotAgy_Daemon] Uncaught Exception:", err.stack || err.message);
    activityBus.push({
      kind: "system",
      summary: `[严重异常] 捕获未处理的运行时异常：${err.message.slice(0, 160)}`,
    });
  });
  // Select once per daemon lifetime. A turn must never migrate or be replayed across providers.
  const sessionPool = initCfg.models.backend === "codex"
    ? new CodexDriver({
        configMgr, db, agentHomeDir, router: mcpRouter, activityBus,
        sendImages: qqMcp.deliverTaskImages.bind(qqMcp),
        checkDraw: (turn, prompt) => drawingMgr.checkQuota(turn, configMgr.snapshot.config, prompt, {isBuiltinAgy:false}).allowed,
      })
    : new AgySessionPool({
        configMgr,
        db,
        agentHomeDir,
        stateDir,
        ipcPort,
        ipcSecret,
        ipcSecretRegistry,
      });

  const turnQueue = new TurnQueue({
    configMgr,
    db,
    driver: sessionPool,
    hardGuard,
    gate4b,
    memoryRoot,
    activityBus,
  });

  const bgResources = new BackgroundResourceScheduler({
    foregroundBusy: () => turnQueue.activeScopeCount > 0,
  });
  turnQueue.setForegroundStateNotifier(() => {
    bgResources.notifyForegroundStateChanged();
  });

  const browserTasks =
    sessionPool.backend === "agy"
      ? new BrowserTaskManager({
          configMgr,
          agentHomeDir,
          generatedRootDir: drawingMgr.generatedRootDir,
          ipcPort,
          ipcSecret,
          ipcSecretRegistry,
          getTargetModel: () => sessionPool.targetChatModel,
          activityBus,
        })
      : undefined;

  if (browserTasks) {
    qqMcp.setBrowserTaskManager(browserTasks);
    browserTasks.setStepCompletedHandler((payload) => {
      turnQueue.enqueueBrowserCallback(payload);
    });
    turnQueue.setBrowserCallbackPostTurnHandler(async (payload, completedTurn) => {
      await qqMcp.ensureBrowserCallbackDelivered(payload, completedTurn);
    });
  }

  const heavyTasks =
    sessionPool.backend === "agy"
      ? new HeavyTaskManager({
          configMgr,
          db,
          agentHomeDir,
          generatedRootDir: drawingMgr.generatedRootDir,
          ipcPort,
          ipcSecret,
          ipcSecretRegistry,
          getTargetModel: () => sessionPool.targetChatModel,
          activityBus,
          bgResources,
        })
      : undefined;

  if (heavyTasks) {
    heavyTasks.enableCallbackDeliveryTracking();
    qqMcp.setHeavyTaskManager(heavyTasks);
    heavyTasks.setTaskCompletedHandler((payload) => {
      turnQueue.enqueueHeavyTaskCallback(payload);
    });
    turnQueue.setHeavyCallbackPostTurnHandler(async (payload, completedTurn) => {
      const delivered = await qqMcp.ensureHeavyTaskCallbackDelivered(payload, completedTurn);
      heavyTasks.markCallbackDelivered(
        payload.taskId,
        payload.status,
        delivered.errorNote ?? "",
        delivered.confirmed,
      );
    });
    turnQueue.setHeavyTaskBannerProvider((scopeKey) => heavyTasks.getScopeProgressBanner(scopeKey));
    turnQueue.setTurnTimeoutFallbackHandler(async (timedOutTurn) => {
      await qqMcp.deliverTurnTimeoutApology(timedOutTurn);
    });
  }
  const grokSync = new GrokFeedSync({
    configMgr,
    db,
    onebot,
    driver: sessionPool,
    memoryRoot,
    stateDir,
    activityBus,
  });
  const sleepRunner = new SleepRunner({
    configMgr,
    db,
    driver: sessionPool,
    memoryRoot,
    agentHomeDir,
    activityBus,
    bgResources,
  });
  turnQueue.setContextRotationNotifier((scopeKey, contextTokens) => {
    sleepRunner.notifyScopeContext(scopeKey, contextTokens);
  });

  // 事件总线绑定
  configMgr.on("updated", ({ snapshot, personaChanged }) => {
    console.log(
      `[Config] Hot-reloaded v${snapshot.version} (personaChanged=${personaChanged}, hash=${snapshot.personaHash})`,
    );
    activityBus.push({
      kind: "config",
      summary: `配置原子热重载生效 v${snapshot.version}${personaChanged ? `（人设已更新 hash=${snapshot.personaHash}）` : ""}`,
    });
    sessionPool.onConfigOrPersonaUpdated(snapshot.personaHash);
  });
  configMgr.on("reloadError", (errMsg) => {
    console.error(`[Config] Hot-reload rejected (keeping v${configMgr.snapshot.version}): ${errMsg}`);
    activityBus.push({
      kind: "config",
      summary: `配置热重载被拦截（已保留旧版配置）：${errMsg}`,
    });
  });

  onebot.on("connected", () => {
    console.log(`[OneBot] Connected to ${configMgr.snapshot.config.network.snowluma_ws}`);
    activityBus.push({
      kind: "system",
      summary: `SnowLuma OneBot WebSocket 已连接 (${configMgr.snapshot.config.network.snowluma_ws})`,
    });
    void qqMcp.retryPendingSocialNotifications().catch((err) => {
      console.warn("[OneBot] retryPendingSocialNotifications error:", err instanceof Error ? err.message : String(err));
    });
    void onebot
      .catchUpMissedRecentDirectMessages()
      .then((res) => {
        if (res.recoveredDirect > 0 || res.backfilledContext > 0) {
          console.log(
            `[OneBot] Reconnect 60s catch-up: recoveredDirect=${res.recoveredDirect} backfilledContext=${res.backfilledContext} scopes=${res.recoveredScopes.join(",") || "none"}`,
          );
        }
        if (res.recoveredDirect > 0) {
          activityBus.push({
            kind: "inbound",
            summary: `[重连漏接补捞] 已自动回捞重连空窗期内 ${res.recoveredDirect} 条直达呼叫 (${res.recoveredScopes.join(", ")})`,
          });
        }
      })
      .catch((err) => {
        console.warn(
          "[OneBot] catchUpMissedRecentDirectMessages error:",
          err instanceof Error ? err.message : String(err),
        );
      });
  });
  onebot.on("disconnected", () => {
    console.warn("[OneBot] WebSocket disconnected; reconnecting...");
    activityBus.push({
      kind: "system",
      summary: "SnowLuma OneBot WebSocket 断开，正在重连...",
    });
  });
  onebot.on("wsError", (msg) => {
    console.warn(`[OneBot] WS error: ${msg}`);
  });
  onebot.on("inboundMessage", (msg) => {
    try {
      turnQueue.handleInbound(msg);
    } catch (err) {
      console.error(
        `[OneBot] turnQueue.handleInbound failed for ${msg.scopeKey}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  });
  onebot.on("recall", (evt) => {
    try {
      heavyTasks?.cancelByRecalledMsg(evt.scopeKey, evt.platformMsgId);
      qqMcp.forgetPendingDrawByRecalledMsg(evt.scopeKey, evt.platformMsgId);
    } catch (err) {
      console.warn(`[OneBot] cancelByRecalledMsg error:`, err);
    }
    void turnQueue.handleRecall(evt).catch((err) => {
      console.warn(
        `[OneBot] turnQueue.handleRecall failed for ${evt.scopeKey}:`,
        err instanceof Error ? err.message : String(err),
      );
    });
  });
  turnQueue.setRecallSideEffectHandler((scopeKey, platformMsgId) => {
    heavyTasks?.cancelByRecalledMsg(scopeKey, platformMsgId);
    qqMcp.forgetPendingDrawByRecalledMsg(scopeKey, platformMsgId);
  });
  turnQueue.setWebUiRecallMediaSnapshotter((scopeKey, rawMediaJson) => {
    void mediaResolver.snapshotRecalledMediaForWebUi(scopeKey, rawMediaJson);
  });
  onebot.on("socialRequest", (evt) => {
    void qqMcp.notifyOwnerSocialRequest(evt).catch((err) => {
      console.warn(`[OneBot] Failed to notify socialRequest: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  // 启动内部受控 IPC HTTP 服务与本地 WebUI 控制面板 (127.0.0.1:18790)
  const startedAtMs = Date.now();
  const instanceId = crypto.randomUUID();
  const startScriptPath = path.join(ROOT_DIR, "scripts", "start-bot-agy.ps1");
  const allowChildSpawn =
    typeof (process as unknown as { permission?: { has?: (s: string) => boolean } }).permission?.has ===
    "function"
      ? Boolean(
          (process as unknown as { permission: { has: (s: string) => boolean } }).permission.has(
            "child",
          ),
        )
      : true;
  let triggerGracefulRestart: (() => Promise<void>) | undefined;
  if (process.platform === "win32" && allowChildSpawn && fs.existsSync(startScriptPath)) {
    const restartFlagPath = path.join(stateDir, "restart.requested");
    triggerGracefulRestart = async () => {
      try {
        fs.mkdirSync(stateDir, { recursive: true });
        fs.writeFileSync(restartFlagPath, String(Date.now()), "utf8");
      } catch {
        // ignore marker write failure; WMI fallback below still recovers
      }
      const { spawn } = await import("node:child_process");
      const oldPid = process.pid;
      const safeScript = startScriptPath.replace(/'/g, "''");
      const safeRoot = ROOT_DIR.replace(/'/g, "''");
      // 通过 Win32_Process.Create 脱离计划任务 Job Object，待旧 PID 退出且 2.5s 后若服务壳未就地拉起则兜底执行 start-bot-agy.ps1
      const innerWatchdog =
        `for ($i = 0; $i -lt 40; $i++) { if (-not (Get-Process -Id ${oldPid} -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 300 }; ` +
        `Start-Sleep -Milliseconds 2200; ` +
        `if (-not (Get-NetTCPConnection -State Listen -LocalPort ${ipcPort} -ErrorAction SilentlyContinue)) { ` +
        `& '${safeScript}' -SkipTunnel -RootDir '${safeRoot}' }`;
      const encodedInner = Buffer.from(innerWatchdog, "utf16le").toString("base64");
      const launcherCmd =
        `$cmd = 'powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -EncodedCommand ${encodedInner}'; ` +
        `Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $cmd } | Out-Null`;
      const helper = spawn(
        "powershell.exe",
        ["-NoProfile", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-Command", launcherCmd],
        {
          cwd: ROOT_DIR,
          detached: true,
          stdio: "ignore",
          windowsHide: true,
        },
      );
      helper.unref();
      setTimeout(() => {
        void shutdown("WEBUI_RESTART", 75);
      }, 350);
    };
  }

  const webUi = new WebUiController({
    rootDir: ROOT_DIR,
    memoryRoot,
    stickersDir,
    configMgr,
    db,
    driver: sessionPool,
    onebot,
    mediaResolver,
    qqMcp,
    extensionRegistry,
    gate4b,
    turnQueue,
    grokSync,
    sleepRunner,
    drawingMgr,
    qqMusic,
    activityBus,
    startedAtMs,
    instanceId,
    getInFlightExtra: () => ({
      heavyTasks: heavyTasks ? heavyTasks.listPublicTasks().length : 0,
      browserGameActive: browserTasks ? Boolean(browserTasks.getPublicSnapshot().active) : false,
    }),
    restartHandler: triggerGracefulRestart,
  });

  const ipcServer = http.createServer((req, res) => {
    void (async () => {
      try {
        if (await webUi.handleRequest(req, res)) {
          return;
        }

        if (req.method === "GET" && req.url === "/health") {
          const hostSec = webUi.verifyHostBoundary(req);
          if (!hostSec.ok) {
            res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ ok: false, error: hostSec.reason ?? "Forbidden" }));
            return;
          }

          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          // 未携带本机管理台鉴权凭证时仅返回最小存活布尔值，绝不暴露 QQ 号、模型、配额与在途任务详情
          if (!webUi.isRequestAuthenticated(req)) {
            res.end(JSON.stringify({ ok: true }));
            return;
          }

          const q = sessionPool.getCurrentQuota();
          res.end(
            JSON.stringify({
              ok: true,
              instanceId,
              bot: configMgr.snapshot.config.bot.primary_name,
              selfQq: configMgr.snapshot.config.bot.self_qq,
              uptimeSec: Math.floor((Date.now() - startedAtMs) / 1000),
              configVersion: configMgr.snapshot.version,
              personaHash: configMgr.snapshot.personaHash,
              snowlumaWsConnected: onebot.isConnected,
              outboundEnabled: configMgr.snapshot.config.network.outbound_enabled,
              backend: sessionPool.backend,
              configuredBackend: configMgr.snapshot.config.models.backend,
              codex: sessionPool.backend === "codex" ? sessionPool.getCodexStatus() : undefined,
              activeChatModel: sessionPool.targetChatModel,
              quota: q
                ? {
                    mode: q.mode,
                    gemini5h: Number(q.gemini5h.toFixed(4)),
                    geminiWeekly: Number(q.geminiWeekly.toFixed(4)),
                    claudeWeekly: Number(q.claudeWeekly.toFixed(4)),
                    fetchedAtMs: q.fetchedAtMs,
                  }
                : null,
              queue: {
                pendingScopes: turnQueue.pendingScopeCount,
                pendingCallbacks: turnQueue.pendingCallbackCount,
                activeScopes: turnQueue.activeScopeCount,
                tasks: sessionPool.backend === "codex" ? sessionPool.tasks.pool.stats() : undefined,
              },
              browserGame: browserTasks ? browserTasks.getPublicSnapshot() : { active: false },
              heavyTasks: heavyTasks ? heavyTasks.listPublicTasks() : [],
              backgroundResources: bgResources.getStatus(),
            }),
          );
          return;
        }

        const scopeHdr = String(req.headers["x-bot-agy-scope"] ?? "");
        const procGenHdr = String(req.headers["x-bot-agy-proc-gen"] ?? "");

        // 内部钩子与 MCP 路由均按子进程专属 procGen 恒时强校验单进程独立密钥（退出即吊销，禁止跨进程共用伪造）
        const auth = req.headers.authorization;
        if (sessionPool.backend !== "agy" || !ipcSecretRegistry.verify(procGenHdr, auth)) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ decision: "deny", error: "Unauthorized IPC request" }));
          return;
        }

        if (req.method === "POST" && req.url === "/internal/pre-tool") {
          const body = (await readJsonBody(req)) as PreToolHookInput;
          if (sessionPool instanceof AgySessionPool) {
            sessionPool.touchTurnActivity(procGenHdr);
          }
          const turn =
            sessionPool.resolveTurnAuth(scopeHdr, procGenHdr, body.conversationId) ??
            heavyTasks?.resolveTurnAuth(scopeHdr, procGenHdr, body.conversationId) ??
            browserTasks?.resolveTurnAuth(scopeHdr, procGenHdr, body.conversationId);
          const decision = preToolGuard.evaluate(turn, body, configMgr.snapshot.config);
          if (turn?.isHeavyBackgroundWorker && decision.decision === "deny") {
            heavyTasks?.notePreToolDenial(
              procGenHdr,
              String(body.toolCall?.name ?? "").trim(),
              decision.reason ?? "",
            );
          }
          if (turn && decision.decision === "allow") {
            turn.actionStarted = true;
            const rawToolName = String(body.toolCall?.name ?? "").trim();
            const isMcpToolCall =
              rawToolName === "call_mcp_tool" ||
              rawToolName.startsWith("bot-agy") ||
              mcpRouter.hasRegisteredTool(rawToolName);
            const rawReadPath = String(
              body.toolCall?.args?.AbsolutePath ??
                body.toolCall?.args?.Path ??
                body.toolCall?.args?.path ??
                body.toolCall?.args?.file_path ??
                "",
            );
            const isInternalMcpSchemaRead =
              (rawToolName === "read_file" || rawToolName === "view_file") &&
              /[\\/]\.gemini[\\/]antigravity-cli[\\/]mcp[\\/]/i.test(rawReadPath);
            if (turn.isHeavyBackgroundWorker && rawToolName && !isMcpToolCall && !isInternalMcpSchemaRead) {
              heavyTasks?.noteToolProgress(procGenHdr, rawToolName);
            }
          }
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(decision));
          return;
        }

        if (req.method === "POST" && req.url === "/internal/pre-invocation") {
          const body = (await readJsonBody(req)) as {
            conversationId?: string;
            invocationNum?: number;
          };
          if (sessionPool instanceof AgySessionPool) {
            sessionPool.touchTurnActivity(procGenHdr);
          }
          const turn =
            sessionPool.resolveTurnAuth(scopeHdr, procGenHdr, body.conversationId) ??
            heavyTasks?.resolveTurnAuth(scopeHdr, procGenHdr, body.conversationId) ??
            browserTasks?.resolveTurnAuth(scopeHdr, procGenHdr, body.conversationId);
          const steerOut = turnQueue.handlePreInvocation(
            scopeHdr,
            turn,
            Number(body.invocationNum ?? 0),
          );
          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(steerOut));
          return;
        }

        if (req.method === "POST" && req.url === "/internal/mcp") {
          const rpc = (await readJsonBody(req)) as {
            id?: unknown;
            method?: string;
            params?: Record<string, unknown>;
          };

          if (rpc.method === "tools/list") {
            const isBrowserWorker = procGenHdr.startsWith("bgpg_");
            const isHeavyWorker = procGenHdr.startsWith("hvpg_");
            const tools = isBrowserWorker
              ? mcpRouter.getBrowserWorkerTools()
              : isHeavyWorker
                ? mcpRouter.getHeavyWorkerTools(scopeHdr || undefined)
                : mcpRouter.getTools(scopeHdr || undefined);
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { tools },
              }),
            );
            return;
          }

          if (rpc.method === "tools/call") {
            const meta = (rpc.params?._meta ?? {}) as Record<string, unknown>;
            const convId = String(meta["antigravity.google/conversation_id"] ?? "");
            if (sessionPool instanceof AgySessionPool) {
              sessionPool.touchTurnActivity(procGenHdr);
            }
            const turn =
              sessionPool.resolveTurnAuth(scopeHdr, procGenHdr, convId) ??
              heavyTasks?.resolveTurnAuth(scopeHdr, procGenHdr, convId) ??
              browserTasks?.resolveTurnAuth(scopeHdr, procGenHdr, convId);
            const toolName = String(rpc.params?.name ?? "");
            const toolArgs = ((rpc.params?.arguments ?? {}) as Record<string, unknown>) || {};
            if (turn && !turn.cancelled) {
              turn.actionStarted = true;
            }
            let out: Awaited<ReturnType<typeof mcpRouter.dispatchToolCall>>;
            try {
              out = await mcpRouter.dispatchToolCall(turn, toolName, toolArgs);
            } catch (toolErr) {
              console.error(`[MCP] Uncaught exception in tool "${toolName}":`, toolErr);
              activityBus.push({
                kind: "system",
                scopeKey: turn?.scopeKey,
                summary: `[工具异常] ${toolName} 抛出未捕获错误，已脱敏返回给模型`,
              });
              out = {
                isError: true,
                text: `工具 ${toolName || "unknown"} 内部执行异常，请换一种方式处理或稍后再试`,
              };
            }
            if (sessionPool instanceof AgySessionPool) {
              sessionPool.touchTurnActivity(procGenHdr);
            }
            heavyTasks?.resolveTurnAuth(scopeHdr, procGenHdr, convId);
            if (turn?.trace && mcpRouter.hasRegisteredTool(toolName)) {
              turn.trace.noteToolResult(toolName, out.isError);
              turn.trace.event("工具", toolName + (out.isError ? " 执行失败" : " 执行完成"));
            }
            res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  isError: out.isError,
                  content: [{ type: "text", text: out.text }],
                },
              }),
            );
            return;
          }

          res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
          return;
        }

        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Not found" }));
      } catch (err) {
        console.error("[IPC] Request handler error:", err instanceof Error ? err.message : String(err));
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              decision: "deny",
              error: "Internal IPC server error",
            }),
          );
        } else if (!res.writableEnded) {
          try {
            res.end();
          } catch {
            // ignore
          }
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    ipcServer.once("error", reject);
    ipcServer.listen(ipcPort, ipcHost, () => resolve());
  });

  console.log(
    `[BotAgy_Daemon] Listening IPC & WebUI on http://${ipcHost}:${ipcPort} (bot=${initCfg.bot.primary_name}, model=${sessionPool.targetChatModel})`,
  );

  db.reviews.markInterrupted();
  const recoveredAlarms = db.recoverInterruptedAlarms();
  if (recoveredAlarms > 0) {
    console.log(`[BotAgy_Daemon] Recovered ${recoveredAlarms} interrupted alarm(s) back to pending.`);
  }
  const interruptedHeavy = db.markInterruptedHeavyTasks();
  if (interruptedHeavy > 0) {
    console.log(
      `[BotAgy_Daemon] Marked ${interruptedHeavy} unfinished heavy subagent task(s) from prior run as interrupted.`,
    );
  }
  configMgr.startWatch();
  extensionRegistry.startWatch();
  turnQueue.start();
  grokSync.start();
  sleepRunner.start();
  whaleTown.start();
  onebot.start();

  let shuttingDown = false;
  const runSafeCleanup = async (label: string, fn: () => unknown | Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      console.warn(`[BotAgy_Daemon] Shutdown step "${label}" error:`, err instanceof Error ? err.message : String(err));
    }
  };
  const shutdown = async (signal: string, exitCode = 0) => {
    if (shuttingDown) {
      console.warn(`[BotAgy_Daemon] Received second ${signal} during shutdown; forcing immediate exit.`);
      releaseLock();
      process.exit(exitCode || 1);
    }
    shuttingDown = true;
    console.log(`[BotAgy_Daemon] Caught ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => {
      console.warn("[BotAgy_Daemon] Shutdown exceeded 10s deadline; forcing exit.");
      releaseLock();
      process.exit(exitCode || 1);
    }, 10_000);
    forceTimer.unref();

    await runSafeCleanup("configMgr.stopWatch", () => configMgr.stopWatch());
    await runSafeCleanup("extensionRegistry.stopWatch", () => extensionRegistry.stopWatch());
    await runSafeCleanup("onebot.stop", () => onebot.stop());
    await runSafeCleanup("turnQueue.stop", () => turnQueue.stop());
    await runSafeCleanup("grokSync.stop", () => grokSync.stop());
    await runSafeCleanup("whaleTown.stop", () => whaleTown.stop());
    await runSafeCleanup("sleepRunner.stop", () => sleepRunner.stop());
    await runSafeCleanup("bgResources.stop", () => bgResources.stop());
    await runSafeCleanup("heavyTasks.shutdown", () => heavyTasks?.shutdown());
    await runSafeCleanup("browserTasks.shutdown", () => browserTasks?.shutdown());
    await runSafeCleanup("sessionPool.shutdown", () => sessionPool.shutdown());
    await runSafeCleanup("ipcServer.close", () => ipcServer.close());
    await runSafeCleanup("memoryMcp.close", () => memoryMcp.close());
    await runSafeCleanup("db.close", () => db.close());
    releaseLock();
    clearTimeout(forceTimer);
    process.exit(exitCode);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[BotAgy_Daemon FATAL]", err);
  process.exit(1);
});
