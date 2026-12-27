import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attachBoundedJsonlReader,
  DEFAULT_MAX_JSONL_FRAME_BYTES,
  hasLeadingJsonRpcMethod,
  type BoundedJsonlHandle,
} from "../utils/bounded-jsonl.ts";

type Fields = Record<string, unknown>;
type Launch = (bin: string, args: string[], options: SpawnOptionsWithoutStdio) => ChildProcessWithoutNullStreams;

export interface CodexClientOptions {
  bin: string;
  cwd: string;
  home: string;
  proxyUrl?: string;
  noProxy?: string;
  onNotification?: (method: string, params: Fields) => void;
  onDisconnect?: (error: Error) => void;
}

interface Pending {
  method: string;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

// app-server 0.178.0-alpha.5 exposes these through --disable and config/read.
// Fail closed on incompatible CLI versions instead of silently enabling host tools.
const DISABLED = [
  "apps", "plugins", "remote_plugin", "memories", "hooks", "multi_agent", "multi_agent_v2",
  "shell_tool", "shell_snapshot", "unified_exec", "code_mode", "code_mode_host", "view_image",
  "image_generation", "browser_use", "browser_use_external", "computer_use", "in_app_browser",
  "in_app_local_automation", "goals", "skill_mcp_dependency_install", "mcp_connection_sharing",
  "chatgpt_account_switching", "fast_mode", "remote_control", "enable_mcp_apps", "auth_elicitation",
  "skill_env_var_dependency_prompt", "skill_search", "guardian_approval", "tool_suggest",
];

const SETTINGS = {
  forced_login_method: "chatgpt",
  model_provider: "openai",
  sandbox_mode: "read-only",
  approval_policy: "never",
  web_search: "disabled",
  project_doc_max_bytes: 0,
  include_environment_context: false,
  allow_login_shell: false,
  check_for_update_on_startup: false,
};

function fields(value: unknown): Fields {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function verifyConfig(config: Fields): void {
  const features = fields(config.features);
  if (Object.entries(SETTINGS).some(([k, v]) => config[k] !== v) ||
      features.skip_host_skill_discovery !== true || DISABLED.some(k => features[k] !== false) ||
      ["mcp_servers", "plugins", "model_providers"].some(k => Object.keys(fields(config[k])).length) ||
      config.openai_base_url || config.chatgpt_base_url !== "https://chatgpt.com/backend-api/" ||
      config.notify || config.model_instructions_file || config.experimental_thread_store_endpoint ||
      fields(config.memories).use_memories !== false || fields(config.memories).generate_memories !== false) {
    throw new Error("Codex app-server 未确认隔离配置，已拒绝启动。请检查 CLI 版本与机器人专用 CODEX_HOME。");
  }
}

function childEnv(opts: CodexClientOptions): NodeJS.ProcessEnv {
  // Never inherit API keys, QQ credentials, daemon IPC secrets or the desktop session.
  const profile = path.join(opts.home, "runtime-profile");
  fs.mkdirSync(profile, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    SystemRoot: process.env.SystemRoot,
    CODEX_HOME: opts.home,
    HOME: profile, USERPROFILE: profile, APPDATA: profile, LOCALAPPDATA: profile,
    TMP: profile, TEMP: profile, TMPDIR: profile,
    NO_PROXY: opts.noProxy || "localhost,127.0.0.1,::1",
  };
  if (opts.proxyUrl) env.HTTP_PROXY = env.HTTPS_PROXY = opts.proxyUrl;
  return env;
}

function requestParams(method: string, raw: unknown, cwd: string): unknown {
  const p = fields(raw);
  switch (method) {
    case "thread/start":
    case "thread/resume":
      return {
        cwd, model: p.model, modelProvider: "openai", sandbox: "read-only",
        approvalPolicy: "never", useSearchMcp: false, serviceTier: null,
        baseInstructions: p.baseInstructions, developerInstructions: p.developerInstructions,
        ...(method === "thread/start" ? {
          ephemeral: p.ephemeral, dynamicTools: [], allowProviderModelFallback: false,
          environments: [], selectedCapabilityRoots: [],
        } : { threadId: p.threadId, excludeTurns: true }),
      };
    case "turn/start": {
      // Empty environments explicitly disables host access, including on resumed threads.
      if (!Array.isArray(p.input)) throw new Error("Codex 缺少输入。");
      const input = p.input.map(item => {
        const { type, text, url } = fields(item);
        if (type === "text" && typeof text === "string") return { type, text };
        if (type === "image" && typeof url === "string" && /^data:image\/(png|jpeg|webp|gif);base64,/.test(url)) {
          return { type, url };
        }
        throw new Error("Codex 输入只能是文本或内联图片。");
      });
      return {
        threadId: p.threadId, input, model: p.model, effort: p.effort, outputSchema: p.outputSchema,
        environments: [], approvalPolicy: "never", serviceTier: null,
        sandboxPolicy: { type: "readOnly", networkAccess: false },
      };
    }
    case "account/read":
      return { refreshToken: false };
    case "account/rateLimits/read":
    case "model/list":
    case "thread/unsubscribe":
    case "turn/interrupt":
      return raw;
    default:
      throw new Error("Codex RPC 方法不在允许列表内。");
  }
}

/** One stdio connection per instance. Recreate it after any disconnect. */
export class CodexClient {
  private readonly opts: CodexClientOptions;
  private readonly launch: Launch;
  private child?: ChildProcessWithoutNullStreams;
  private lines?: BoundedJsonlHandle;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private ready = false;
  private starting?: Promise<{ plan?: string }>;
  private closing?: Promise<void>;

  constructor(options: CodexClientOptions, launch: Launch = spawn) {
    if (!options.home || !options.cwd || path.relative(path.join(os.homedir(), ".codex"), options.home) === "") {
      throw new Error("Codex 必须使用机器人专用 CODEX_HOME。");
    }
    this.opts = { ...options, home: path.resolve(options.home), cwd: path.resolve(options.cwd) };
    this.launch = launch;
  }

  get connected(): boolean { return this.ready; }

  start(): Promise<{ plan?: string }> {
    if (this.closing) return Promise.reject(new Error("Codex client closed"));
    return this.starting ??= this.initialize().catch(async error => {
      await this.close();
      throw error;
    });
  }

  private async initialize(): Promise<{ plan?: string }> {
    const opts = this.opts;
    fs.mkdirSync(opts.cwd, { recursive: true, mode: 0o700 });
    const settings = [
      ...Object.entries(SETTINGS).map(([k, v]) => k + "=" + JSON.stringify(v)),
      "mcp_servers={}", "plugins={}", 'shell_environment_policy.inherit="none"',
      "memories.use_memories=false", "memories.generate_memories=false",
    ];
    const child = this.child = this.launch(opts.bin, [
      "app-server", "--stdio", ...settings.flatMap(setting => ["-c", setting]),
      "--enable", "skip_host_skill_discovery", ...DISABLED.flatMap(key => ["--disable", key]),
    ], { cwd: opts.cwd, windowsHide: true, env: childEnv(opts) });
    let startupFlagMismatch = false;
    let startupStderrBytes = 0;
    let startupStderrHead = "";
    const makeDisconnectError = (): Error => {
      if (!this.ready && startupFlagMismatch) {
        return new Error(
          "Codex app-server 启动即退出：当前 Codex CLI 版本不支持所需的隔离参数（如 skip_host_skill_discovery 或 memories 配置），请升级或对齐 Codex CLI 版本。",
        );
      }
      return new Error("Codex app-server stdio 已断开，请检查 CLI 路径与版本。");
    };
    const disconnected = () => this.disconnect(makeDisconnectError());
    child.on("error", disconnected);
    child.once("close", disconnected);
    child.stdin.on("error", disconnected);
    child.stdout.on("error", disconnected);
    child.stderr.on("error", disconnected);
    // Only inspect bounded pre-ready startup stderr for static CLI flag incompatibilities;
    // never log raw stderr (which can contain user prompts or credentials once turns run).
    child.stderr.on("data", (chunk: Buffer | string) => {
      if (this.ready || startupFlagMismatch || startupStderrBytes >= 2048) return;
      const piece = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      startupStderrBytes += piece.length;
      startupStderrHead = (startupStderrHead + piece).slice(0, 2048);
      if (
        /unexpected argument|unrecognized|unknown (?:option|flag|feature)|invalid value for '--(?:enable|disable)'|skip_host_skill_discovery|use_memories/i.test(
          startupStderrHead,
        )
      ) {
        startupFlagMismatch = true;
      }
    });
    this.lines = attachBoundedJsonlReader(child.stdout, {
      maxLineBytes: DEFAULT_MAX_JSONL_FRAME_BYTES,
      onLine: (line) => this.receive(line),
      onOversized: ({ prefix, leadingId }) => {
        if (this.closing) return;
        if (hasLeadingJsonRpcMethod(prefix)) {
          if (typeof leadingId === "number" || typeof leadingId === "string") {
            this.send({ id: leadingId, error: { code: -32600, message: "Request frame exceeded 4 MiB limit" } });
          }
          return;
        }
        if (typeof leadingId === "number") {
          const pending = this.pending.get(leadingId);
          if (pending) {
            this.pending.delete(leadingId);
            clearTimeout(pending.timer);
            pending.reject(new Error(`Codex ${pending.method} response exceeded 4 MiB frame limit`));
          }
        }
      },
      onError: disconnected,
      onClose: disconnected,
    });

    const init = fields(await this.rpc("initialize", {
      clientInfo: { name: "bot_agy", version: "2.0.0" }, capabilities: { experimentalApi: true },
    }));
    if (typeof init.codexHome !== "string" || path.relative(init.codexHome, opts.home) !== "") {
      throw new Error("Codex 未使用预期的独立 CODEX_HOME。");
    }
    this.send({ method: "initialized" });
    const loaded = fields(await this.rpc("config/read", { cwd: opts.cwd }));
    verifyConfig(fields(loaded.config));
    const account = await this.checkAccount();
    if (this.closing) throw new Error("Codex client closed");
    startupStderrHead = "";
    this.ready = true;
    return account;
  }

  private async checkAccount(timeoutMs?: number): Promise<{ plan?: string }> {
    const reply = fields(await this.rpc("account/read", { refreshToken: false }, timeoutMs));
    const account = fields(reply.account);
    if (account.type !== "chatgpt") {
      const error = new Error("机器人专用 Codex 尚未使用 ChatGPT 登录，禁止 API Key 或其他认证。");
      this.disconnect(error);
      throw error;
    }
    return { plan: typeof account.planType === "string" ? account.planType : undefined };
  }

  async request<T = Fields>(method: string, params: unknown = {}, timeoutMs = 20_000): Promise<T> {
    if (!this.ready) throw new Error("Codex app-server is not connected");
    const safe = requestParams(method, params, this.opts.cwd);
    if (method === "turn/start") {
      const deadline = Date.now() + timeoutMs;
      await this.checkAccount(timeoutMs);
      timeoutMs = deadline - Date.now();
    }
    const result = await this.rpc(method, safe, timeoutMs);
    if (method === "thread/start" || method === "thread/resume") {
      const thread = fields(result);
      if (thread.modelProvider !== "openai" || thread.approvalPolicy !== "never" ||
          fields(thread.sandbox).type !== "readOnly" || fields(thread.sandbox).networkAccess === true) {
        const error = new Error("Codex 会话未确认预期的模型供应商与只读权限。");
        this.disconnect(error);
        throw error;
      }
    }
    return result as T;
  }

  private rpc(method: string, params: unknown, timeoutMs = 20_000): Promise<unknown> {
    if (this.closing || !this.child) return Promise.reject(new Error("Codex client closed"));
    if (timeoutMs <= 0) return Promise.reject(new Error("Codex " + method + " timed out"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Codex " + method + " timed out"));
      }, timeoutMs);
      this.pending.set(id, { method, resolve, reject, timer });
      this.send({ id, method, params });
    });
  }

  private send(message: Fields): void {
    if (this.closing || !this.child) return;
    try {
      this.child.stdin.write(JSON.stringify(message) + "\n");
    } catch {
      this.disconnect(new Error("Codex stdio write failed"));
    }
  }

  private receive(line: string): void {
    if (this.closing || !line.trim()) return;
    let message: Fields;
    try {
      message = fields(JSON.parse(line));
    } catch {
      this.disconnect(new Error("Invalid Codex stdio JSON"));
      return;
    }
    const { id, method, result, error } = message;
    if (typeof method === "string") {
      if ("id" in message) {
        // The daemon handles structured actions independently. Never accept
        // tool calls, approval prompts, auth refreshes or other server RPCs.
        this.send({
          id: typeof id === "number" || typeof id === "string" ? id : null,
          error: { code: -32601, message: "Request denied" },
        });
      } else if (this.ready) {
        const params = fields(message.params);
        if (method === "account/updated" && params.authMode !== "chatgpt") {
          this.disconnect(new Error("Codex ChatGPT 登录已变更。"));
          return;
        }
        try {
          this.opts.onNotification?.(method, params);
        } catch {
          this.disconnect(new Error("Codex notification handler failed"));
        }
      }
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (error || !("result" in message)) {
      const code = fields(error).code;
      pending.reject(new Error("Codex " + pending.method + " failed" + (typeof code === "number" ? " (" + code + ")" : "")));
    } else {
      pending.resolve(result);
    }
  }

  private disconnect(error: Error): void {
    if (this.closing) return;
    const notify = this.ready;
    void this.close(notify ? undefined : error);
    if (notify) this.opts.onDisconnect?.(error);
  }

  close(startupError?: Error): Promise<void> {
    if (this.closing) return this.closing;
    this.ready = false;
    this.lines?.close();
    this.lines = undefined;
    const rejectErr = startupError ?? new Error("Codex app-server disconnected");
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(rejectErr);
    }
    this.pending.clear();
    const child = this.child;
    this.closing = Promise.resolve().then(() => new Promise<void>(resolve => {
      if (!child || child.exitCode !== null || child.signalCode !== null || !child.pid) return resolve();
      const timer = setTimeout(() => {
        child.kill();
        resolve();
      }, 1200);
      child.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
      child.stdin.end();
    }));
    return this.closing;
  }
}
