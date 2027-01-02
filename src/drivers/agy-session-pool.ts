import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ConfigManager } from "../config.ts";
import type { RuntimeDB } from "../db.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import {
  buildAllowlistedChildEnv,
  type IpcProcessSecretRegistry,
} from "../ipc/process-secrets.ts";
import { attachBoundedJsonlReader, type BoundedJsonlHandle } from "../utils/bounded-jsonl.ts";
import { buildSafeCliLaunchSpec } from "../utils/cli-launch.ts";
import {
  readResilientJsonStateSync,
  writeResilientJsonStateSync,
} from "../utils/resilient-json-state.ts";
import type { AgentDriver, QuotaStatus, TurnExecutionResult } from "./types.ts";

interface PendingTurnResolver {
  turnAuth: ActiveTurnAuth;
  startedMs: number;
  lastActivityMs: number;
  firstActivityReceived: boolean;
  monologueChunks: string[];
  lastStepContextTokens: number;
  observedConversationId: string;
  resolve: (res: TurnExecutionResult) => void;
  watchdogTimer: NodeJS.Timeout | null;
}

interface WarmWorker {
  scopeKey: string;
  procGen: string;
  modelId: string;
  personaHash: string;
  conversationId: string;
  child: ChildProcessWithoutNullStreams;
  rl: BoundedJsonlHandle;
  busy: boolean;
  lastUsedMs: number;
  turnsCompleted: number;
  initDone: boolean;
  pendingTurn: PendingTurnResolver | null;
  recycleAfterTurn: boolean;
  pendingSleepRotationMs: number;
}

function killProcessTreeWindows(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
        windowsHide: true,
        stdio: "ignore",
      });
      killer.on("error", () => {});
    } else {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    // Process already exited
  }
}

/** 从可能包含多段重试输出（如 "{...}\n{...}"）的文本中按花括号与字符串引号平衡提取最后一个合法顶层 JSON 对象 */
function extractLastBalancedJsonObject(input: string): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let startIdx = -1;
  let lastComplete: string | null = null;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) startIdx = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && startIdx >= 0) {
          lastComplete = input.slice(startIdx, i + 1);
          startIdx = -1;
        }
      }
    }
  }
  return lastComplete;
}

/**
 * 解析结构化 JSON 输出：兼容模型在 --json-schema 下仍偶发包裹 ```json ... ``` Markdown 代码围栏、前后空行或多轮重试拼接的情况，
 * 避免 SleepRunner 记忆蒸馏与超长会话轮转因首字符 '`' 或多段 JSON 粘连抛 SyntaxError。
 */
export function parseStructuredJsonResponse<T>(rawText: string): T {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) {
    return {} as T;
  }
  let firstErr: unknown;
  try {
    return JSON.parse(trimmed) as T;
  } catch (e) {
    firstErr = e;
  }

  const exactFence = trimmed.match(/^```(?:json)?\s*\r?\n?([\s\S]*?)\r?\n?```\s*$/i);
  if (exactFence && exactFence[1]) {
    try {
      return JSON.parse(exactFence[1].trim()) as T;
    } catch {
      /* continue */
    }
  }

  const allFences = [...trimmed.matchAll(/```(?:json)?\s*\r?\n([\s\S]*?)\r?\n?```/gi)];
  for (let i = allFences.length - 1; i >= 0; i--) {
    const candidate = allFences[i]?.[1]?.trim();
    if (candidate) {
      try {
        return JSON.parse(candidate) as T;
      } catch {
        /* continue */
      }
    }
  }

  const firstObj = trimmed.indexOf("{");
  const lastObj = trimmed.lastIndexOf("}");
  const firstArr = trimmed.indexOf("[");
  const lastArr = trimmed.lastIndexOf("]");
  if (firstObj >= 0 && lastObj > firstObj && (firstArr < 0 || firstObj < firstArr)) {
    try {
      return JSON.parse(trimmed.slice(firstObj, lastObj + 1)) as T;
    } catch {
      /* fall through to balanced scanner */
    }
  }
  const balancedObj = extractLastBalancedJsonObject(trimmed);
  if (balancedObj) {
    try {
      return JSON.parse(balancedObj) as T;
    } catch {
      /* continue */
    }
  }
  if (firstArr >= 0 && lastArr > firstArr) {
    try {
      return JSON.parse(trimmed.slice(firstArr, lastArr + 1)) as T;
    } catch {
      /* continue */
    }
  }

  throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
}

export class AgySessionPool implements AgentDriver {
  readonly backend = "agy" as const;
  private readonly configMgr: ConfigManager;
  private readonly db: RuntimeDB;
  private readonly agentHomeDir: string;
  private readonly ipcPort: number;
  private readonly ipcSecret: string;
  private readonly ipcSecretRegistry?: IpcProcessSecretRegistry;
  private readonly quotaStatePath: string;
  private readonly workers = new Map<string, WarmWorker>();
  private readonly activeTurnsByProcGen = new Map<string, ActiveTurnAuth>();
  private readonly scopeLocks = new Map<string, Promise<void>>();
  private readonly idleReaperTimer: NodeJS.Timeout;
  private readonly spawnFn: typeof spawn;
  private readonly hasCustomSpawnFn: boolean;
  private quotaStatus: QuotaStatus | null = null;
  private activeModelMode: "normal" | "stepdown" | "emergency" = "normal";
  private closed = false;

  constructor(opts: {
    configMgr: ConfigManager;
    db: RuntimeDB;
    agentHomeDir: string;
    stateDir: string;
    ipcPort: number;
    ipcSecret: string;
    ipcSecretRegistry?: IpcProcessSecretRegistry;
    idleReaperIntervalMs?: number;
    spawnFn?: typeof spawn;
  }) {
    this.configMgr = opts.configMgr;
    this.db = opts.db;
    this.agentHomeDir = path.resolve(opts.agentHomeDir);
    this.ipcPort = opts.ipcPort;
    this.ipcSecret = opts.ipcSecret;
    this.ipcSecretRegistry = opts.ipcSecretRegistry;
    this.spawnFn = opts.spawnFn ?? spawn;
    this.hasCustomSpawnFn = Boolean(opts.spawnFn);
    this.quotaStatePath = path.join(path.resolve(opts.stateDir), "quota_state.json");
    fs.mkdirSync(path.dirname(this.quotaStatePath), { recursive: true });
    this.ensureSleepDistillerAgentProfile();
    const reaperMs = Math.max(25, opts.idleReaperIntervalMs ?? 30_000);
    this.idleReaperTimer = setInterval(() => {
      this.reapExpiredIdleWorkers();
    }, reaperMs);
    this.idleReaperTimer.unref();
  }

  private ensureSleepDistillerAgentProfile(): void {
    const profilePath = path.join(
      this.agentHomeDir,
      ".agents",
      "agents",
      "sleep-distiller",
      "agent.md",
    );
    fs.mkdirSync(path.dirname(profilePath), { recursive: true });
    const content = [
      "---",
      "name: sleep-distiller",
      "description: 后台纯结构化 JSON 记忆蒸馏器（仅允许 finish 收尾工具）。",
      "tools:",
      "  - finish",
      "---",
      "",
      "你是后台结构化 JSON 提取与记忆整理器。请严格按照输入要求的 JSON Schema 提炼结果：若当前可用工具中包含 `finish`，请直接调用一次 `finish` 工具提交完整结构化结果立即结束；否则直接输出单个纯 JSON 对象，严禁调用除 `finish` 以外的任何工具。",
      "",
    ].join("\n");
    const existing = fs.existsSync(profilePath) ? fs.readFileSync(profilePath, "utf8") : "";
    if (existing !== content) {
      const tmp = `${profilePath}.tmp.${process.pid}`;
      fs.writeFileSync(tmp, content, "utf8");
      fs.renameSync(tmp, profilePath);
    }
  }

  /** 当主进程在 PreToolUse 或 MCP 收到工具请求/完成时刷新活跃时间戳，驱动滑动看门狗续期 */
  touchTurnActivity(procGen: string): void {
    if (!procGen) return;
    for (const w of this.workers.values()) {
      if (w.procGen === procGen && w.pendingTurn) {
        w.pendingTurn.firstActivityReceived = true;
        w.pendingTurn.lastActivityMs = Date.now();
        return;
      }
    }
  }

  getWarmWorkerCount(): number {
    return this.workers.size;
  }

  /** 主动清理闲置时间达到 warm_worker_idle_ttl_sec 的空闲温热子进程，避免长闲置连接半开假死 */
  reapExpiredIdleWorkers(nowMs = Date.now()): number {
    if (this.closed) return 0;
    const ttlSec = this.configMgr.snapshot.config.models.warm_worker_idle_ttl_sec ?? 240;
    if (ttlSec <= 0) return 0;
    const ttlMs = ttlSec * 1000;
    let reaped = 0;
    for (const w of [...this.workers.values()]) {
      if (!w.busy && !w.pendingTurn && nowMs - w.lastUsedMs >= ttlMs) {
        this.destroyWorker(w, "warm_idle_ttl_reap");
        reaped += 1;
      }
    }
    return reaped;
  }

  /** 供 Daemon IPC (PreToolUse & MCP) 通过不可伪造的 procGen + scopeKey 查询当前有效轮次授权 */
  resolveTurnAuth(scopeKey: string, procGen: string, conversationId?: string): ActiveTurnAuth | undefined {
    if (procGen) {
      const byGen = this.activeTurnsByProcGen.get(procGen);
      if (byGen && byGen.scopeKey === scopeKey && !byGen.cancelled) {
        if (conversationId && !byGen.conversationId) {
          byGen.conversationId = conversationId;
        }
        return byGen;
      }
    }
    if (conversationId) {
      for (const turn of this.activeTurnsByProcGen.values()) {
        if (turn.conversationId === conversationId && !turn.cancelled) {
          return turn;
        }
      }
    }
    return undefined;
  }

  get targetChatModel(): string {
    const cfg = this.configMgr.snapshot.config;
    return this.activeModelMode === "normal" ? cfg.models.primary_model : cfg.models.stepdown_model;
  }

  private buildChildEnv(extra: Record<string, string>, procSecret?: string): NodeJS.ProcessEnv {
    const netCfg = this.configMgr.snapshot.config.network;
    return buildAllowlistedChildEnv(netCfg, {
      BOT_AGY_IPC_PORT: String(this.ipcPort),
      BOT_AGY_IPC_SECRET: procSecret || this.ipcSecret,
      ...extra,
    });
  }

  private async withScopeLock<T>(scopeKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.scopeLocks.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((res) => {
      release = res;
    });
    this.scopeLocks.set(scopeKey, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.scopeLocks.get(scopeKey) === next) {
        this.scopeLocks.delete(scopeKey);
      }
    }
  }

  private evictIdleIfNeeded(): void {
    const maxWarm = this.configMgr.snapshot.config.models.session_pool_max_warm;
    if (this.workers.size < maxWarm) return;

    const idleWorkers = [...this.workers.values()]
      .filter((w) => !w.busy)
      .sort((a, b) => a.lastUsedMs - b.lastUsedMs);

    while (this.workers.size >= maxWarm && idleWorkers.length > 0) {
      const victim = idleWorkers.shift()!;
      this.destroyWorker(victim, "lru_evict");
    }
  }

  private destroyWorker(worker: WarmWorker, _reason: string): void {
    if (this.workers.get(worker.scopeKey) === worker) {
      this.workers.delete(worker.scopeKey);
    }
    this.ipcSecretRegistry?.revoke(worker.procGen);
    try {
      worker.rl.close();
      worker.child.stdin.end();
    } catch {
      // ignore
    }
    setTimeout(() => {
      if (worker.child.exitCode === null) {
        killProcessTreeWindows(worker.child.pid);
      }
    }, 1200).unref();
  }

  private spawnWarmWorker(scopeKey: string, resumeConvId: string): WarmWorker {
    const snap = this.configMgr.snapshot;
    const cfg = snap.config;
    const modelId = this.targetChatModel;
    if (!modelId.startsWith(cfg.models.allowed_model_prefix)) {
      throw new Error(`Model "${modelId}" blocked by allowed_model_prefix "${cfg.models.allowed_model_prefix}"`);
    }

    this.evictIdleIfNeeded();

    const procGen = `pg_${crypto.randomBytes(8).toString("hex")}`;
    const procSecret = this.ipcSecretRegistry?.issue(procGen) ?? this.ipcSecret;
    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--agent",
      cfg.models.agent_name,
      "--model",
      modelId,
      "--dangerously-skip-permissions",
      "--disable-slash-commands",
      "--settings",
      JSON.stringify({ useG1Credits: false }),
    ];
    if (resumeConvId) {
      args.push("--conversation", resumeConvId);
    }

    const childEnv = this.buildChildEnv(
      {
        BOT_AGY_SCOPE_KEY: scopeKey,
        BOT_AGY_PROC_GEN: procGen,
        BOT_AGY_ROLE_MODE: "chat",
      },
      procSecret,
    );
    const launch = this.hasCustomSpawnFn
      ? { command: cfg.models.agy_bin, args, windowsVerbatimArguments: false }
      : buildSafeCliLaunchSpec(cfg.models.agy_bin, args, { pathEnv: childEnv.PATH });
    const child = this.spawnFn(launch.command, launch.args, {
      cwd: this.agentHomeDir,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
    });

    let worker!: WarmWorker;
    const rl = attachBoundedJsonlReader(child.stdout, {
      onLine: (line) => {
        this.handleWorkerLine(worker, line);
      },
      onOversized: () => {
        if (worker?.pendingTurn) {
          worker.pendingTurn.firstActivityReceived = true;
          worker.pendingTurn.lastActivityMs = Date.now();
        }
        console.warn(`[AgySessionPool] Skipped oversized stdout JSONL frame (>4MiB) on ${scopeKey}`);
      },
    });
    worker = {
      scopeKey,
      procGen,
      modelId,
      personaHash: snap.personaHash,
      conversationId: resumeConvId,
      child,
      rl,
      busy: false,
      lastUsedMs: Date.now(),
      turnsCompleted: 0,
      initDone: false,
      pendingTurn: null,
      recycleAfterTurn: false,
      pendingSleepRotationMs: 0,
    };

    let stderrTail = "";
    let workerClosed = false;
    const finalizeWorkerTermination = (reasonSuffix: string) => {
      if (workerClosed) return;
      workerClosed = true;
      this.ipcSecretRegistry?.revoke(procGen);
      if (this.workers.get(scopeKey) === worker) {
        this.workers.delete(scopeKey);
      }
      const pending = worker.pendingTurn;
      if (pending) {
        worker.pendingTurn = null;
        pending.turnAuth.cancelled = true;
        this.activeTurnsByProcGen.delete(worker.procGen);
        if (pending.watchdogTimer) clearTimeout(pending.watchdogTimer);
        pending.resolve({
          conversationId: pending.observedConversationId || worker.conversationId,
          monologueText: pending.monologueChunks.join(""),
          lastStepContextTokens: pending.lastStepContextTokens,
          cumulativeInputTokens: 0,
          durationMs: Date.now() - pending.startedMs,
          timedOut: false,
          error: `agy worker exited unexpectedly (${reasonSuffix}): ${stderrTail.trim()}`,
        });
      }
    };

    child.on("error", (err) => {
      stderrTail = `${stderrTail}\n${err.message}`.slice(-800);
      finalizeWorkerTermination(`error=${err.message}`);
    });
    child.stdin.on("error", (err) => {
      stderrTail = `${stderrTail}\nstdin=${err.message}`.slice(-800);
    });
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    child.stderr.on("data", (chunk) => {
      stderrTail = (stderrTail + String(chunk)).slice(-800);
    });

    child.once("close", (code) => {
      finalizeWorkerTermination(`code=${code}`);
    });

    this.workers.set(scopeKey, worker);
    return worker;
  }

  private handleWorkerLine(worker: WarmWorker, line: string): void {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) return;
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    const eventType = String(evt.event ?? "");
    if (eventType === "init") {
      worker.initDone = true;
      const cid = String(evt.conversation_id ?? "");
      if (cid) {
        worker.conversationId = cid;
        if (worker.pendingTurn) {
          worker.pendingTurn.observedConversationId = cid;
          worker.pendingTurn.turnAuth.conversationId = cid;
        }
      }
      return;
    }

    const pending = worker.pendingTurn;
    if (!pending) return;

    if (eventType === "step_update") {
      pending.firstActivityReceived = true;
      pending.lastActivityMs = Date.now();
      const su = (evt.step_update ?? {}) as Record<string, unknown>;
      const cid = String(su.conversation_id ?? "");
      if (cid) {
        worker.conversationId = cid;
        pending.observedConversationId = cid;
        pending.turnAuth.conversationId = cid;
      }
      const stepType = String(su.step_type ?? "");
      const state = String(su.state ?? "");
      if (stepType === "agent_response" && typeof su.text_delta === "string") {
        pending.monologueChunks.push(su.text_delta);
      }
      // ISS-10: 取最后一次模型步骤的单步上下文长度 (input_tokens + cache_read_tokens)，而非会话累计数
      if (su.usage && typeof su.usage === "object" && (stepType === "agent_response" || state === "DONE")) {
        const u = su.usage as Record<string, unknown>;
        const stepIn = Number(u.input_tokens ?? 0);
        const stepCache = Number(u.cache_read_tokens ?? 0);
        if (stepIn + stepCache > 0) {
          pending.lastStepContextTokens = stepIn + stepCache;
        }
      }
      return;
    }

    if (eventType === "result") {
      pending.firstActivityReceived = true;
      worker.turnsCompleted += 1;
      const resObj = (evt.result ?? {}) as Record<string, unknown>;
      const cid = String(resObj.conversation_id ?? pending.observedConversationId ?? worker.conversationId);
      if (cid) {
        worker.conversationId = cid;
      }
      const usage = (resObj.usage ?? {}) as Record<string, unknown>;
      const cumulativeInput = Number(usage.input_tokens ?? 0);
      const status = String(resObj.status ?? "");
      const revoked = pending.turnAuth.cancelled;
      const errMsg = revoked ? "轮次已撤销" : status !== "SUCCESS" ? String(resObj.error ?? `status=${status}`) : undefined;
      const monologue =
        pending.monologueChunks.length > 0
          ? pending.monologueChunks.join("")
          : String(resObj.response ?? "");

      worker.pendingTurn = null;
      worker.busy = false;
      worker.lastUsedMs = Date.now();
      pending.turnAuth.cancelled = true;
      this.activeTurnsByProcGen.delete(worker.procGen);
      if (pending.watchdogTimer) clearTimeout(pending.watchdogTimer);

      const contextTokens =
        pending.lastStepContextTokens > 0 ? pending.lastStepContextTokens : cumulativeInput;

      if (worker.pendingSleepRotationMs > 0) {
        this.db.upsertScopeSession({
          scope_key: worker.scopeKey,
          conversation_id: "",
          model_id: this.targetChatModel,
          persona_hash: this.configMgr.snapshot.personaHash,
          last_context_tokens: 0,
          cumulative_input_tokens: 0,
          last_active_ms: Date.now(),
          last_sleep_ms: worker.pendingSleepRotationMs,
        });
      } else if (cid && !revoked) {
        const prevSession = this.db.getScopeSession(worker.scopeKey);
        this.db.upsertScopeSession({
          scope_key: worker.scopeKey,
          conversation_id: cid,
          model_id: worker.modelId,
          persona_hash: worker.personaHash,
          last_context_tokens: contextTokens,
          cumulative_input_tokens: cumulativeInput,
          last_active_ms: Date.now(),
          last_sleep_ms: prevSession?.last_sleep_ms ?? 0,
        });
      }

      // ISS-09: 若模型或人设在运行期间发生变更，在轮次边界优雅回收旧进程
      if (
        worker.recycleAfterTurn ||
        worker.modelId !== this.targetChatModel ||
        worker.personaHash !== this.configMgr.snapshot.personaHash
      ) {
        this.destroyWorker(worker, "turn_boundary_config_switch");
      }

      pending.resolve({
        conversationId: cid,
        monologueText: monologue.trim(),
        lastStepContextTokens: contextTokens,
        cumulativeInputTokens: cumulativeInput,
        durationMs: Date.now() - pending.startedMs,
        timedOut: false,
        error: errMsg,
      });
    }
  }

  async executeTurn(
    scopeKey: string,
    promptText: string,
    turnAuth: ActiveTurnAuth,
  ): Promise<TurnExecutionResult> {
    if (this.closed) {
      throw new Error("AgySessionPool is shut down.");
    }
    return this.withScopeLock(scopeKey, async () => {
      const outerStartedMs = Date.now();
      const snap = this.configMgr.snapshot;
      const saved = this.db.getScopeSession(scopeKey);

      // ISS-09: 若人设卡发生变更，该 scope 轮换全新 conversation_id（避免旧系统提示残留）
      let resumeConvId = saved?.conversation_id ?? "";
      if (saved && saved.persona_hash !== snap.personaHash) {
        resumeConvId = "";
        this.db.clearScopeConversation(scopeKey);
      }

      const idleTtlSec = snap.config.models.warm_worker_idle_ttl_sec ?? 240;
      const idleTtlMs = idleTtlSec > 0 ? idleTtlSec * 1000 : 0;

      let existing = this.workers.get(scopeKey);
      if (
        existing &&
        (existing.busy ||
          existing.modelId !== this.targetChatModel ||
          existing.personaHash !== snap.personaHash ||
          (resumeConvId === "" && existing.conversationId !== "") ||
          (idleTtlMs > 0 && Date.now() - existing.lastUsedMs >= idleTtlMs))
      ) {
        if (existing.conversationId && resumeConvId) {
          resumeConvId = existing.conversationId;
        }
        this.destroyWorker(existing, "stale_or_idle_expired_before_turn");
        existing = undefined;
      }

      const runAttempt = (
        allowWarmReuse: boolean,
      ): Promise<{ retryWithFreshWorker: true } | { result: TurnExecutionResult }> => {
        if (!allowWarmReuse) {
          const stale = this.workers.get(scopeKey);
          if (stale) {
            this.destroyWorker(stale, "respawn_fresh_worker");
          }
        }
        let worker = allowWarmReuse ? this.workers.get(scopeKey) : undefined;
        const isReusedWorker = worker !== undefined;
        if (!worker) {
          worker = this.spawnWarmWorker(scopeKey, resumeConvId);
        }

        const activeWorker = worker;
        turnAuth.procGen = activeWorker.procGen;
        turnAuth.conversationId = activeWorker.conversationId;
        turnAuth.cancelled = false;
        this.activeTurnsByProcGen.set(activeWorker.procGen, turnAuth);

        activeWorker.busy = true;
        activeWorker.lastUsedMs = Date.now();

        const rawFirstStepMs = snap.config.models.warm_reuse_first_step_timeout_ms ?? 25_000;
        const baseIdleLimitMs = snap.config.models.turn_timeout_ms;
        const reuseFirstStepMs =
          isReusedWorker && rawFirstStepMs > 0
            ? Math.min(rawFirstStepMs, baseIdleLimitMs)
            : 0;

        return new Promise<{ retryWithFreshWorker: true } | { result: TurnExecutionResult }>(
          (resolveAttempt) => {
            const startedMs = Date.now();
            const pending: PendingTurnResolver = {
              turnAuth,
              startedMs,
              lastActivityMs: startedMs,
              firstActivityReceived: false,
              monologueChunks: [],
              lastStepContextTokens: 0,
              observedConversationId: activeWorker.conversationId,
              resolve: (res) => resolveAttempt({ result: res }),
              watchdogTimer: null,
            };

            const hasTurnSideEffects = () =>
              turnAuth.actionStarted ||
              turnAuth.outboundChars > 0 ||
              turnAuth.outboundBubbles > 0 ||
              turnAuth.webSearchCount > 0 ||
              turnAuth.usedBrowserSubagent;

            // 双层滑动活跃看门狗 + 复用旧热进程首步快超时自愈：
            // - 复用旧热进程且尚未收到首条事件/工具动作时，若超过 warm_reuse_first_step_timeout_ms (默认 25s)，立即掐掉半开假死旧进程并透明拉起新进程续接
            // - 单步卡死空闲上限 = turn_timeout_ms (默认 90s；用过浏览器子代理则为 browser_turn_timeout_ms = 120s)
            // - 持续有工具/思考进展时自动滑动续期，整轮总上限放宽至 max(240s, idleLimit * 2.5)
            const scheduleWatchdogCheck = (delayMs: number) => {
              pending.watchdogTimer = setTimeout(() => {
                if (activeWorker.pendingTurn !== pending) return;
                const now = Date.now();
                const idleLimitMs = turnAuth.usedBrowserSubagent
                  ? snap.config.models.browser_turn_timeout_ms
                  : snap.config.models.turn_timeout_ms;
                const sideEffects = hasTurnSideEffects();
                const usingFastFirstStepGuard =
                  reuseFirstStepMs > 0 && !pending.firstActivityReceived && !sideEffects;
                const currentIdleLimitMs = usingFastFirstStepGuard ? reuseFirstStepMs : idleLimitMs;
                const hardTotalLimitMs = Math.max(240_000, Math.round(idleLimitMs * 2.5));
                const idleElapsed = now - pending.lastActivityMs;
                const totalElapsed = now - startedMs;

                if (idleElapsed < currentIdleLimitMs && totalElapsed < hardTotalLimitMs) {
                  const nextCheckMs = Math.max(
                    50,
                    Math.min(currentIdleLimitMs - idleElapsed, hardTotalLimitMs - totalElapsed),
                  );
                  scheduleWatchdogCheck(nextCheckMs);
                  return;
                }

                activeWorker.pendingTurn = null;
                activeWorker.busy = false;
                this.activeTurnsByProcGen.delete(activeWorker.procGen);
                const latestConvId = pending.observedConversationId || activeWorker.conversationId;
                if (latestConvId && resumeConvId) {
                  resumeConvId = latestConvId;
                }
                this.destroyWorker(
                  activeWorker,
                  usingFastFirstStepGuard ? "warm_reuse_first_step_timeout" : "turn_watchdog_timeout",
                );
                killProcessTreeWindows(activeWorker.child.pid);

                if (usingFastFirstStepGuard && !this.closed && !turnAuth.cancelled) {
                  console.warn(
                    `[AgySessionPool] Reused warm worker ${activeWorker.procGen} on ${scopeKey} stalled (${totalElapsed}ms with 0 events); respawning fresh worker.`,
                  );
                  resolveAttempt({ retryWithFreshWorker: true });
                  return;
                }

                turnAuth.cancelled = true;
                resolveAttempt({
                  result: {
                    conversationId: latestConvId,
                    monologueText: pending.monologueChunks.join("").trim(),
                    lastStepContextTokens: pending.lastStepContextTokens,
                    cumulativeInputTokens: 0,
                    durationMs: totalElapsed,
                    timedOut: true,
                    error: `Turn watchdog timeout (idle=${idleElapsed}ms, total=${totalElapsed}ms)`,
                  },
                });
              }, delayMs);
            };

            scheduleWatchdogCheck(reuseFirstStepMs > 0 ? reuseFirstStepMs : baseIdleLimitMs);
            activeWorker.pendingTurn = pending;

            const payload = JSON.stringify({
              event: "user",
              message: { content: promptText },
            });
            const handleWriteFailure = (reason: string) => {
              if (activeWorker.pendingTurn !== pending) return;
              activeWorker.pendingTurn = null;
              activeWorker.busy = false;
              this.activeTurnsByProcGen.delete(activeWorker.procGen);
              if (pending.watchdogTimer) clearTimeout(pending.watchdogTimer);
              this.destroyWorker(activeWorker, "stdin_write_failed");
              killProcessTreeWindows(activeWorker.child.pid);

              if (
                isReusedWorker &&
                !pending.firstActivityReceived &&
                !hasTurnSideEffects() &&
                !this.closed &&
                !turnAuth.cancelled
              ) {
                resolveAttempt({ retryWithFreshWorker: true });
                return;
              }

              turnAuth.cancelled = true;
              resolveAttempt({
                result: {
                  conversationId: pending.observedConversationId || activeWorker.conversationId,
                  monologueText: pending.monologueChunks.join("").trim(),
                  lastStepContextTokens: pending.lastStepContextTokens,
                  cumulativeInputTokens: 0,
                  durationMs: Date.now() - pending.startedMs,
                  timedOut: false,
                  error: `agy worker exited unexpectedly (${reason})`,
                },
              });
            };

            try {
              if (activeWorker.child.stdin.destroyed || activeWorker.child.exitCode !== null) {
                throw new Error("agy worker stdin already closed");
              }
              activeWorker.child.stdin.write(payload + "\n", "utf8", (writeErr) => {
                if (writeErr) {
                  handleWriteFailure(`stdin write failed: ${writeErr.message}`);
                }
              });
            } catch (writeErr) {
              handleWriteFailure(
                `stdin write exception: ${writeErr instanceof Error ? writeErr.message : String(writeErr)}`,
              );
            }
          },
        );
      };

      const first = await runAttempt(true);
      if ("result" in first) {
        return first.result;
      }
      const second = await runAttempt(false);
      if ("result" in second) {
        return {
          ...second.result,
          durationMs: Math.max(second.result.durationMs, Date.now() - outerStartedMs),
        };
      }
      throw new Error("Unexpected fresh worker retry state");
    });
  }

  async runOneShotJson<T>(
    promptText: string,
    jsonSchema: Record<string, unknown>,
    modelOverride?: string,
  ): Promise<T> {
    const cfg = this.configMgr.snapshot.config;
    // 默认优先使用响应速度更快的 primary_model 做后台蒸馏，避免 xhigh 长推理拖过超时线
    const modelId = modelOverride || cfg.models.primary_model || cfg.models.sleep_model;
    if (!modelId.startsWith(cfg.models.allowed_model_prefix)) {
      throw new Error(`One-shot model "${modelId}" violates allowed_model_prefix`);
    }

    const args = [
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--agent",
      "sleep-distiller",
      "--model",
      modelId,
      "--json-schema",
      JSON.stringify(jsonSchema),
      "--disable-slash-commands",
      "--dangerously-skip-permissions",
      "--settings",
      JSON.stringify({ useG1Credits: false }),
    ];

    return new Promise<T>((resolve, reject) => {
      const oneShotProcGen = `sdpg_${crypto.randomBytes(8).toString("hex")}`;
      const oneShotSecret = crypto.randomBytes(32).toString("hex");
      const oneShotEnv = this.buildChildEnv(
        {
          BOT_AGY_PROC_GEN: oneShotProcGen,
          BOT_AGY_ROLE_MODE: "sleep_distill",
        },
        oneShotSecret,
      );
      const launch = this.hasCustomSpawnFn
        ? { command: cfg.models.agy_bin, args, windowsVerbatimArguments: false }
        : buildSafeCliLaunchSpec(cfg.models.agy_bin, args, { pathEnv: oneShotEnv.PATH });
      const child = this.spawnFn(launch.command, launch.args, {
        cwd: this.agentHomeDir,
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        detached: process.platform !== "win32",
        stdio: ["pipe", "pipe", "pipe"],
        env: oneShotEnv,
      });

      let settled = false;
      let stderr = "";
      let activeStepKey = "";
      let currentStepChunks: string[] = [];
      let latestNonEmptyStepText = "";
      let rl!: BoundedJsonlHandle;

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          rl.close();
        } catch {
          /* ignore */
        }
        reject(err);
      };

      const finishOk = (val: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          rl.close();
          child.stdin.end();
        } catch {
          /* ignore */
        }
        setTimeout(() => {
          if (child.exitCode === null) killProcessTreeWindows(child.pid);
        }, 500).unref();
        resolve(val);
      };

      const timer = setTimeout(() => {
        killProcessTreeWindows(child.pid);
        finishErr(new Error("runOneShotJson timed out after 180s"));
      }, 180_000);

      rl = attachBoundedJsonlReader(child.stdout, {
        onLine: (line) => {
          const trimmed = line.trim();
          if (!trimmed.startsWith("{")) return;
          let evt: Record<string, unknown>;
          try {
            evt = JSON.parse(trimmed) as Record<string, unknown>;
          } catch {
            return;
          }
          const et = String(evt.event ?? "");
        if (et === "step_update") {
          const su = (evt.step_update ?? {}) as Record<string, unknown>;
          if (String(su.step_type ?? "") === "agent_response" && typeof su.text_delta === "string") {
            const stepKey = String(su.step_index ?? su.step_id ?? "");
            if (stepKey && stepKey !== activeStepKey) {
              const prevText = currentStepChunks.join("").trim();
              if (prevText) latestNonEmptyStepText = prevText;
              activeStepKey = stepKey;
              currentStepChunks = [];
            }
            currentStepChunks.push(su.text_delta);
          }
          return;
        }
        if (et === "result") {
          const resObj = (evt.result ?? evt) as Record<string, unknown>;
          const status = String(resObj.status ?? "");
          if (status && status !== "SUCCESS") {
            finishErr(new Error(String(resObj.error ?? `agy status=${status}`)));
            return;
          }
          try {
            if (resObj.structured_output !== undefined) {
              finishOk(resObj.structured_output as T);
              return;
            }
            const lastChunkText = currentStepChunks.join("").trim() || latestNonEmptyStepText;
            const rawResp =
              typeof resObj.response === "string" && resObj.response.trim()
                ? resObj.response
                : lastChunkText;
            finishOk(parseStructuredJsonResponse<T>(rawResp));
          } catch (e) {
            finishErr(e instanceof Error ? e : new Error(String(e)));
          }
        }
        },
      });

      child.on("error", (err) => {
        stderr = `${stderr}\n${err.message}`.slice(-800);
        finishErr(new Error(`agy one-shot spawn error: ${err.message}`));
      });
      child.stdin.on("error", () => {});
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.stderr.on("data", (d) => {
        stderr = (stderr + String(d)).slice(-800);
      });
      child.once("close", (code) => {
        if (!settled) {
          finishErr(new Error(`agy one-shot exited code=${code}: ${stderr.trim()}`));
        }
      });

      try {
        child.stdin.write(
          JSON.stringify({ event: "user", message: { content: promptText } }) + "\n",
          "utf8",
        );
      } catch (e) {
        finishErr(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  async invalidateScopeConversation(scopeKey: string, reason: string): Promise<void> {
    // The scope lock is held until the current worker returns. Revoke IPC
    // immediately so a recalled prompt cannot authorize new sends while waiting.
    const auth = this.workers.get(scopeKey)?.pendingTurn?.turnAuth;
    if (auth && (reason === "message_recalled" || reason === "webui_manual_reset")) auth.cancelled = true;
    if (reason === "webui_manual_reset") this.db.clearInactiveConversation(scopeKey);
    await this.withScopeLock(scopeKey, async () => {
      const worker = this.workers.get(scopeKey);
      if (worker) {
        this.destroyWorker(worker, reason);
      }
      this.db.clearScopeConversation(scopeKey);
    });
  }

  async scheduleScopeRotation(
    scopeKey: string,
    reason: string,
    sleepTimestampMs: number,
  ): Promise<"rotated_idle" | "scheduled_after_turn"> {
    const worker = this.workers.get(scopeKey);
    if (worker && worker.busy) {
      worker.recycleAfterTurn = true;
      worker.pendingSleepRotationMs = Math.max(worker.pendingSleepRotationMs, sleepTimestampMs);
      return "scheduled_after_turn";
    }
    if (worker) {
      this.destroyWorker(worker, reason);
    }
    const prev = this.db.getScopeSession(scopeKey);
    this.db.upsertScopeSession({
      scope_key: scopeKey,
      conversation_id: "",
      model_id: this.targetChatModel,
      persona_hash: this.configMgr.snapshot.personaHash,
      last_context_tokens: 0,
      cumulative_input_tokens: 0,
      last_active_ms: prev?.last_active_ms ?? Date.now(),
      last_sleep_ms: sleepTimestampMs,
    });
    return "rotated_idle";
  }

  async pollQuota(): Promise<QuotaStatus | null> {
    const cfg = this.configMgr.snapshot.config;
    return new Promise<QuotaStatus | null>((resolve) => {
      const quotaEnv = this.buildChildEnv({ BOT_AGY_ROLE_MODE: "quota_poll" });
      const launch = this.hasCustomSpawnFn
        ? { command: cfg.models.agy_bin, args: ["usage", "--json"], windowsVerbatimArguments: false }
        : buildSafeCliLaunchSpec(cfg.models.agy_bin, ["usage", "--json"], {
            pathEnv: quotaEnv.PATH,
          });
      const child = this.spawnFn(launch.command, launch.args, {
        cwd: this.agentHomeDir,
        windowsHide: true,
        shell: false,
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"],
        env: quotaEnv,
      });

      let stdout = "";
      let quotaSettled = false;
      const finishQuota = (val: QuotaStatus | null) => {
        if (quotaSettled) return;
        quotaSettled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        killProcessTreeWindows(child.pid);
        finishQuota(this.quotaStatus);
      }, 20_000);

      child.on("error", () => {
        finishQuota(this.quotaStatus);
      });
      child.stdout.on("error", () => {});
      child.stderr.on("error", () => {});
      child.stdout.on("data", (d) => {
        stdout += String(d);
      });
      child.once("close", (code) => {
        if (quotaSettled) return;
        clearTimeout(timer);
        if (code !== 0) {
          finishQuota(this.quotaStatus);
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as {
            command?: {
              data?: {
                groups?: Array<{
                  name?: string;
                  buckets?: Array<{
                    id?: string;
                    window?: string;
                    remaining_fraction?: number;
                    reset_time?: string;
                  }>;
                }>;
              };
            };
          };
          let gemini5h = 1;
          let geminiWeekly = 1;
          let gemini5hResetTime = "";
          let geminiWeeklyResetTime = "";
          let claude5h = 1;
          let claudeWeekly = 1;

          for (const g of parsed.command?.data?.groups ?? []) {
            for (const b of g.buckets ?? []) {
              const frac = typeof b.remaining_fraction === "number" ? b.remaining_fraction : 1;
              if (b.id === "gemini-5h") {
                gemini5h = frac;
                gemini5hResetTime = String(b.reset_time ?? "");
              } else if (b.id === "gemini-weekly") {
                geminiWeekly = frac;
                geminiWeeklyResetTime = String(b.reset_time ?? "");
              } else if (b.id === "3p-5h") {
                claude5h = frac;
              } else if (b.id === "3p-weekly") {
                claudeWeekly = frac;
              }
            }
          }

          const effectiveGemini = Math.min(gemini5h, geminiWeekly);
          let nextMode = this.activeModelMode;
          if (effectiveGemini < cfg.models.emergency_5h_threshold) {
            nextMode = "emergency";
          } else if (effectiveGemini < cfg.models.stepdown_5h_threshold) {
            nextMode = "stepdown";
          } else if (
            (this.activeModelMode === "stepdown" || this.activeModelMode === "emergency") &&
            effectiveGemini >= cfg.models.recover_5h_threshold
          ) {
            nextMode = "normal";
          } else if (this.activeModelMode === "normal") {
            nextMode = "normal";
          }

          // 检测满血重置回血跳变（去重记录在 quota_state.json + .last-good.json 双快照）
          const resetAlerts: string[] = [];
          const prevSaved = readResilientJsonStateSync<{
            geminiWeekly?: number;
            gemini5h?: number;
            claudeWeekly?: number;
          }>(this.quotaStatePath, {
            fallback: () => ({}),
          });
          if (typeof prevSaved.geminiWeekly === "number" && prevSaved.geminiWeekly <= 0.75 && geminiWeekly >= 0.98) {
            resetAlerts.push(`Gemini 周配额已满血重置回 100%（之前 ${(prevSaved.geminiWeekly * 100).toFixed(0)}%）`);
          }
          if (typeof prevSaved.gemini5h === "number" && prevSaved.gemini5h <= 0.40 && gemini5h >= 0.98) {
            resetAlerts.push(`Gemini 5小时配额已刷新回 100%（之前 ${(prevSaved.gemini5h * 100).toFixed(0)}%）`);
          }
          if (typeof prevSaved.claudeWeekly === "number" && prevSaved.claudeWeekly <= 0.75 && claudeWeekly >= 0.98) {
            resetAlerts.push(`Claude/GPT 周配额已满血重置回 100%`);
          }

          const prevModel = this.targetChatModel;
          this.activeModelMode = nextMode;
          const newModel = this.targetChatModel;
          if (newModel !== prevModel) {
            for (const w of this.workers.values()) {
              if (!w.busy) this.destroyWorker(w, "quota_model_switch");
              else w.recycleAfterTurn = true;
            }
          }

          const status: QuotaStatus = {
            fetchedAtMs: Date.now(),
            gemini5h,
            geminiWeekly,
            gemini5hResetTime,
            geminiWeeklyResetTime,
            claude5h,
            claudeWeekly,
            mode: nextMode,
            activeChatModel: newModel,
            resetAlerts,
          };
          this.quotaStatus = status;

          writeResilientJsonStateSync(this.quotaStatePath, {
            fetchedAtMs: status.fetchedAtMs,
            gemini5h,
            geminiWeekly,
            claude5h,
            claudeWeekly,
            mode: nextMode,
          });
          resolve(status);
        } catch {
          resolve(this.quotaStatus);
        }
      });
    });
  }

  getCurrentQuota(): QuotaStatus | null {
    return this.quotaStatus;
  }

  onConfigOrPersonaUpdated(personaHash: string): void {
    for (const w of this.workers.values()) {
      if (w.personaHash !== personaHash || w.modelId !== this.targetChatModel) {
        if (!w.busy) {
          this.destroyWorker(w, "config_hot_reload");
        } else {
          w.recycleAfterTurn = true;
        }
      }
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.idleReaperTimer);
    for (const turn of this.activeTurnsByProcGen.values()) {
      turn.cancelled = true;
    }
    this.activeTurnsByProcGen.clear();
    for (const w of [...this.workers.values()]) {
      this.destroyWorker(w, "shutdown");
    }
  }
}
