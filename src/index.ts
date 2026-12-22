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
import { LifeMcpService } from "./mcp/life-mcp.ts";
import { MemoryMcpService } from "./mcp/memory-mcp.ts";
import { QqMcpService } from "./mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "./mcp/router.ts";
import { CardInspector } from "./qq/card-inspector.ts";
import { MediaResolver } from "./qq/media-resolver.ts";
import { OneBotClient } from "./qq/onebot-client.ts";
import { QqMusicService } from "./qq/qq-music.ts";
import { ScriptSandboxRunner } from "./sandbox/script-runner.ts";
import { GrokFeedSync } from "./scheduler/grok-feed-sync.ts";
import { HeavyTaskManager } from "./scheduler/heavy-task-manager.ts";
import { SleepRunner } from "./scheduler/sleep-runner.ts";
import { TurnQueue } from "./scheduler/turn-queue.ts";
import { ActivityBus } from "./webui/activity-bus.ts";
import { WebUiController } from "./webui/webui-server.ts";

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
  if (fs.existsSync(lockPath)) {
    try {
      const existingPid = Number(fs.readFileSync(lockPath, "utf8").trim());
      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        throw new Error(
          `Another BotAgy_Daemon instance is already running (PID=${existingPid}). Refusing duplicate startup.`,
        );
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("already running")) {
        throw err;
      }
    }
  }
  fs.writeFileSync(lockPath, String(process.pid), "utf8");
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
  const ipcHost = initCfg.network.daemon_ipc_host;
  const ipcPort = initCfg.network.daemon_ipc_port;

  const drawingMgr = new DrawingManager(ROOT_DIR, { allowLegacySeed: initCfg.models.backend !== "codex" });
  const preToolGuard = new PreToolGuard(agentHomeDir, drawingMgr);
  const hardGuard = new HardGuard();
  const gate4b = new Local4BGate(configMgr, stateDir);
  const mediaResolver = new MediaResolver({ configMgr, db, agentHomeDir });
  const onebot = new OneBotClient({ configMgr, db, mediaResolver });
  const qqMusic = new QqMusicService(stateDir);
  const cardInspector = new CardInspector({ agentHomeDir });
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
  const lifeMcp = new LifeMcpService(db, gate4b);
  const mcpRouter = new DaemonMcpRouter({ qqMcp, memoryMcp, lifeMcp, extensionRegistry });
  const activityBus = new ActivityBus(300);
  qqMcp.setActivityBus(activityBus);
  // Select once per daemon lifetime. A turn must never migrate or be replayed across providers.
  const sessionPool = initCfg.models.backend === "codex"
    ? new CodexDriver({
        configMgr, db, agentHomeDir, router: mcpRouter, activityBus,
        sendImages: qqMcp.deliverTaskImages.bind(qqMcp),
        checkDraw: (turn, prompt) => drawingMgr.checkQuota(turn, configMgr.snapshot.config, prompt, {isBuiltinAgy:false}).allowed,
      })
    : new AgySessionPool({ configMgr, db, agentHomeDir, stateDir, ipcPort, ipcSecret });

  const turnQueue = new TurnQueue({
    configMgr,
    db,
    driver: sessionPool,
    hardGuard,
    gate4b,
    memoryRoot,
    activityBus,
  });

  const browserTasks =
    sessionPool.backend === "agy"
      ? new BrowserTaskManager({
          configMgr,
          agentHomeDir,
          generatedRootDir: drawingMgr.generatedRootDir,
          ipcPort,
          ipcSecret,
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
          getTargetModel: () => sessionPool.targetChatModel,
          activityBus,
        })
      : undefined;

  if (heavyTasks) {
    heavyTasks.enableCallbackDeliveryTracking();
    qqMcp.setHeavyTaskManager(heavyTasks);
    heavyTasks.setTaskCompletedHandler((payload) => {
      turnQueue.enqueueHeavyTaskCallback(payload);
    });
    turnQueue.setHeavyCallbackPostTurnHandler(async (payload, completedTurn) => {
      await qqMcp.ensureHeavyTaskCallbackDelivered(payload, completedTurn);
      heavyTasks.markCallbackDelivered(payload.taskId, payload.status);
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
    turnQueue.handleInbound(msg);
  });
  onebot.on("recall", (evt) => {
    heavyTasks?.cancelByRecalledMsg(evt.scopeKey, evt.platformMsgId);
    void turnQueue.handleRecall(evt);
  });
  onebot.on("socialRequest", (evt) => {
    void qqMcp.notifyOwnerSocialRequest(evt).catch((err) => {
      console.warn(`[OneBot] Failed to notify socialRequest: ${err instanceof Error ? err.message : String(err)}`);
    });
  });

  // 启动内部受控 IPC HTTP 服务与本地 WebUI 控制面板 (127.0.0.1:18790)
  const startedAtMs = Date.now();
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
  });

  const ipcServer = http.createServer(async (req, res) => {
    try {
      if (await webUi.handleRequest(req, res)) {
        return;
      }

      if (req.method === "GET" && req.url === "/health") {
        const q = sessionPool.getCurrentQuota();
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            ok: true,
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
          }),
        );
        return;
      }

      // 内部钩子与 MCP 路由均需强校验随机进程密钥
      const auth = req.headers.authorization;
      if (sessionPool.backend !== "agy" || auth !== `Bearer ${ipcSecret}`) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ decision: "deny", error: "Unauthorized IPC request" }));
        return;
      }

      const scopeHdr = String(req.headers["x-bot-agy-scope"] ?? "");
      const procGenHdr = String(req.headers["x-bot-agy-proc-gen"] ?? "");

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
        if (turn && decision.decision === "allow") {
          turn.actionStarted = true;
          const rawToolName = String(body.toolCall?.name ?? "").trim();
          const isMcpToolCall =
            rawToolName === "call_mcp_tool" ||
            rawToolName.startsWith("bot-agy") ||
            mcpRouter
              .getTools()
              .some(
                (t) =>
                  rawToolName === t.name ||
                  rawToolName.endsWith(`_${t.name}`) ||
                  rawToolName.endsWith(`:${t.name}`),
              );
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
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });

        if (rpc.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: rpc.id,
              result: { tools: mcpRouter.getTools() },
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
            heavyTasks?.resolveTurnAuth(scopeHdr, procGenHdr, convId);
          const toolName = String(rpc.params?.name ?? "");
          const toolArgs = ((rpc.params?.arguments ?? {}) as Record<string, unknown>) || {};
          if (turn && !turn.cancelled) {
            turn.actionStarted = true;
          }
          const out = await mcpRouter.dispatchToolCall(turn, toolName, toolArgs);
          if (sessionPool instanceof AgySessionPool) {
            sessionPool.touchTurnActivity(procGenHdr);
          }
          heavyTasks?.resolveTurnAuth(scopeHdr, procGenHdr, convId);
          if (turn?.trace && mcpRouter.getTools().some(t => t.name === toolName)) {
            turn.trace.noteToolResult(toolName, out.isError);
            turn.trace.event("工具", toolName + (out.isError ? " 执行失败" : " 执行完成"));
          }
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

        res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }));
        return;
      }

      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (err) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          decision: "deny",
          error: err instanceof Error ? err.message : String(err),
        }),
      );
    }
  });

  await new Promise<void>((resolve, reject) => {
    ipcServer.once("error", reject);
    ipcServer.listen(ipcPort, ipcHost, () => resolve());
  });

  console.log(
    `[BotAgy_Daemon] Listening IPC & WebUI on http://${ipcHost}:${ipcPort} (bot=${initCfg.bot.primary_name}, model=${sessionPool.targetChatModel})`,
  );

  db.reviews.markInterrupted();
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
  onebot.start();

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[BotAgy_Daemon] Caught ${signal}, shutting down cleanly...`);
    configMgr.stopWatch();
    extensionRegistry.stopWatch();
    onebot.stop();
    turnQueue.stop();
    grokSync.stop();
    sleepRunner.stop();
    await heavyTasks?.shutdown();
    await browserTasks?.shutdown();
    await sessionPool.shutdown();
    ipcServer.close();
    memoryMcp.close();
    db.close();
    releaseLock();
    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[BotAgy_Daemon FATAL]", err);
  process.exit(1);
});
