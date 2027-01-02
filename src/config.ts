import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { z } from "zod";
import { ToolPolicySchema } from "./guard/tool-policy.ts";

export const CODEX_CHAT_EFFORTS = ["low", "medium", "high", "xhigh"] as const;
export const CodexModelId = z.string().trim().max(100).regex(/^[\w.-]*$/);
const CodexOptionalEffort = z.enum(["", ...CODEX_CHAT_EFFORTS]).default("");

// Keep executable selection local. Never accept a custom command, credentials or endpoint here.
export const CodexConfigSchema = z.object({
  bin: z.enum(["codex", "codex.exe"]).default("codex"),
  model: CodexModelId.default(""),
  reasoning_effort: z.enum(CODEX_CHAT_EFFORTS).default("medium"),
  sleep_model: CodexModelId.default(""),
  sleep_reasoning_effort: CodexOptionalEffort,
  followup_model: CodexModelId.default(""),
  followup_reasoning_effort: CodexOptionalEffort,
}).strict();

// Resolve each field at the start of its own task, without storing inherited values.
export function codexTaskSettings(codex: z.infer<typeof CodexConfigSchema>, task: "sleep" | "followup") {
  return {
    model: codex[`${task}_model`] || codex.model,
    reasoning_effort: codex[`${task}_reasoning_effort`] || codex.reasoning_effort,
  };
}

export const ConfigSchema = z.object({
  bot: z.object({
    self_qq: z.string().min(5),
    owner_qq: z.string().min(5),
    primary_name: z.string().min(1),
    aliases: z.array(z.string().min(1)).min(1),
  }),
  network: z.object({
    proxy_url: z.string(),
    no_proxy: z.string(),
    snowluma_ws: z.string().url(),
    snowluma_http: z.string().url(),
    snowluma_config_path: z.string(),
    ntqq_data_dir: z.string(),
    daemon_ipc_host: z
      .string()
      .default("127.0.0.1")
      .refine(
        (h) => {
          const clean = h.trim().toLowerCase();
          return clean === "127.0.0.1" || clean === "::1" || clean === "localhost";
        },
        { message: "daemon_ipc_host must bind to loopback only (127.0.0.1, ::1, or localhost)" },
      ),
    daemon_ipc_port: z.number().int().min(1024).max(65535),
    outbound_enabled: z.boolean().default(true),
    webui_password: z.string().default(""),
    reconnect_catchup_sec: z.number().int().min(0).max(300).default(60),
  }),
  models: z.object({
    backend: z.enum(["agy", "codex"]).default("agy"),
    agy_bin: z.string().min(1),
    agent_name: z.string().min(1),
    allowed_model_prefix: z.string().default("gemini-4-"),
    primary_model: z.string().min(1),
    stepdown_model: z.string().min(1),
    sleep_model: z.string().min(1),
    stepdown_5h_threshold: z.number().min(0).max(1),
    recover_5h_threshold: z.number().min(0).max(1),
    emergency_5h_threshold: z.number().min(0).max(1),
    session_pool_max_warm: z.number().int().min(1).max(8),
    warm_worker_idle_ttl_sec: z.number().int().min(0).max(3600).default(240),
    warm_reuse_first_step_timeout_ms: z.number().int().min(0).max(120000).default(25000),
    turn_timeout_ms: z.number().int().min(10000),
    browser_turn_timeout_ms: z.number().int().min(15000),
    quota_poll_interval_sec: z.number().int().min(60),
  }),
  codex: CodexConfigSchema.default({}),
  gate: z.object({
    llama_url: z.string().url(),
    timeout_ms: z.number().int().min(500),
    default_threshold: z.number().min(0).max(1),
    ignore_confidence: z.number().min(0.4).max(0.98).default(0.78),
    stepdown_threshold_delta: z.number().min(0).max(0.5),
    p1_merge_ms: z.number().int().min(200).max(10000).default(1200),
    hot_window_sec: z.number().int().min(15).max(1800).default(240),
    hot_debounce_ms: z.number().int().min(500).max(30000).default(4500),
    hot_extend_ms: z.number().int().min(300).max(15000).default(2500),
    hot_max_wait_ms: z.number().int().min(1000).max(60000).default(10000),
    defer_hold_ms: z.number().int().min(1000).max(20000).default(3500),
    hot_max_passive_streak: z.number().int().min(1).max(10).default(3),
    cold_group_enabled: z.boolean().default(true),
    cold_aggregate_ms: z.number().int().min(1000).max(300000).default(15000),
    cold_cooldown_sec: z.number().int().min(0).max(7200).default(600),
    cold_logprobs_prefilter: z.boolean().default(true),
    ignore_idle_lone_sticker: z.boolean().default(true),
    use_base_persona_in_gate: z.boolean().default(true),
    at_only_groups: z.array(z.string()),
    silent_groups: z.array(z.string()),
    blocked_groups: z.array(z.string()),
    nsfw_sticker_blocked_groups: z.array(z.string()),
    peer_bots: z.array(z.string()),
    peer_bot_cooldown_sec: z.number().int().min(10),
    icebreaker_window_sec: z.number().int().min(30),
    icebreaker_min_msgs: z.number().int().min(3),
    icebreaker_skip_batches: z.number().int().min(3),
    icebreaker_threshold_delta: z.number().min(-0.4).max(0),
    group_thresholds: z.record(z.string(), z.number().min(0).max(1)),
  }),
  limits: z.object({
    private_debounce_ms: z.number().int().min(100),
    group_debounce_ms: z.number().int().min(200),
    max_batch_wait_ms: z.number().int().min(1000),
    max_pending_queue: z.number().int().min(4),
    user_burst_window_sec: z.number().int().min(10),
    user_burst_max_direct: z.number().int().min(3),
    user_burst_mute_sec: z.number().int().min(30),
    group_max_chars: z.number().int().min(40),
    group_max_bubbles: z.number().int().min(1).max(6),
    group_max_web_search_per_turn: z.number().int().min(0).max(5),
    group_heavy_tool_cooldown_sec: z.number().int().min(30),
    max_media_bytes: z.number().int().min(1048576),
  }),
  sleep: z.object({
    context_token_threshold: z.number().int().min(20000),
    night_start_hour: z.number().int().min(0).max(23),
    night_end_hour: z.number().int().min(0).max(23),
    night_idle_minutes: z.number().int().min(10),
    min_interval_minutes: z.number().int().min(15),
    media_cache_ttl_days: z.number().int().min(1),
  }),
  grok_sync: z.object({
    enabled: z.boolean(),
    feed_json_path: z.string(),
    tunnel_log_path: z.string(),
    bridge_health_url: z.union([z.literal(""), z.string().url()]).default(""),
    primary_news_group: z.string(),
    fallback_news_group: z.string(),
    auto_brief_groups: z.array(z.string()).default([]),
    poll_interval_sec: z.number().int().min(10),
    local_brief_fallback_enabled: z.boolean().default(true),
    local_brief_fallback_time: z
      .string()
      .regex(/^([01]\d|2[0-3]):([0-5]\d)$/)
      .default("08:15"),
    quota_reset_watch_enabled: z.boolean().default(true),
    quota_reset_watch_interval_min: z.number().int().min(2).max(360).default(10),
    quota_reset_peak_enabled: z.boolean().default(true),
    quota_reset_peak_window: z
      .string()
      .regex(/^([01]\d|2[0-3]):([0-5]\d)-([01]\d|2[0-3]):([0-5]\d)$/)
      .default("05:00-10:30"),
    quota_reset_peak_interval_min: z.number().int().min(2).max(180).default(3),
    quota_reset_dm_owner: z.boolean().default(true),
    quota_reset_broadcast_groups: z.array(z.string()).default([]),
    tunnel_stale_alert_min: z.number().int().min(5).max(1440).default(15),
  }),
  drawing: z
    .object({
      enabled: z.boolean().default(true),
      provider: z
        .enum(["grok_first", "agy_builtin", "local_sdwebui", "local_openai", "local_comfyui"])
        .default("grok_first"),
      smart_escalate_to_builtin: z.boolean().default(true),
      auto_draft_on_complex_draw: z.boolean().default(true),
      group_cooldown_sec: z.number().int().min(0).default(240),
      pause_group_on_stepdown: z.boolean().default(true),
      disabled_groups: z.array(z.string()).default([]),
      strict_sfw_groups: z.array(z.string()).default([]),
      local_api_url: z.string().default("http://127.0.0.1:7860"),
      local_model_name: z.string().default(""),
      local_width: z.number().int().min(256).max(2048).default(1024),
      local_height: z.number().int().min(256).max(2048).default(1024),
      local_steps: z.number().int().min(1).max(100).default(24),
    })
    .default({}),
  music: z
    .object({
      enabled: z.boolean().default(true),
      group_cooldown_sec: z.number().int().min(0).max(3600).default(15),
      itunes_preview_fallback: z.boolean().default(true),
    })
    .default({}),
  video_card: z
    .object({
      enabled: z.boolean().default(true),
      max_watch_duration_sec: z.number().int().min(30).max(1800).default(480),
      max_watch_mb: z.number().min(2).max(24).default(20),
    })
    .default({}),
  script_sandbox: z
    .object({
      enabled: z.boolean().default(true),
      access_mode: z.enum(["all", "owner_only"]).default("owner_only"),
      timeout_ms: z.number().int().min(1000).max(60000).default(15000),
      group_cooldown_sec: z.number().int().min(0).max(3600).default(15),
      max_calls_per_turn: z.number().int().min(1).max(8).default(3),
      python_bin: z.string().default("python"),
      disabled_groups: z.array(z.string()).default([]),
    })
    .default({}),
  tools_policy: ToolPolicySchema.default({}),
  storage: z
    .object({
      message_retention_days: z.number().int().min(0).max(3650).default(0),
      webui_preserve_recalled_messages: z.boolean().default(false),
    })
    .default({}),
  search: z
    .object({
      provider: z.enum(["default", "searxng_first", "searxng"]).default("default"),
      searxng_port: z.number().int().min(1).max(65535).default(18794),
      max_results: z.number().int().min(1).max(8).default(6),
    })
    .default({}),
  tts: z
    .object({
      enabled: z.boolean().default(false),
      provider: z.enum(["openai_compatible", "qwen3_tts"]).default("openai_compatible"),
      api_url: z.string().default("http://127.0.0.1:18793/v1/audio/speech"),
      api_key_env: z
        .string()
        .max(80)
        .regex(/^[A-Za-z0-9_]*$/)
        .default(""),
      model: z.string().max(120).default("qwen3-tts"),
      voice: z
        .string()
        .max(80)
        .regex(/^[a-zA-Z0-9_.:-]*$/)
        .default("default"),
      response_format: z.enum(["wav", "mp3", "opus", "ogg"]).default("wav"),
      timeout_ms: z.number().int().min(2000).max(180000).default(45000),
      max_chars: z.number().int().min(20).max(300).default(120),
      group_cooldown_sec: z.number().int().min(0).max(3600).default(15),
    })
    .default({}),
  whaletown: z
    .object({
      enabled: z.boolean().default(false),
      base_url: z
        .string()
        .default("https://whaletown.gerdor.top")
        .refine((u) => {
          try {
            const parsed = new URL(u);
            return parsed.protocol === "https:" && parsed.hostname === "whaletown.gerdor.top";
          } catch {
            return false;
          }
        }, "whaletown.base_url 仅允许官方 HTTPS 域名 https://whaletown.gerdor.top"),
      data_dir: z.string().max(160).default("data/whaletown"),
      autopilot_enabled: z.boolean().default(false),
      autopilot_interval_min: z.number().int().min(5).max(360).default(20),
    })
    .default({}),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export interface ConfigSnapshot {
  version: number;
  config: AppConfig;
  personaText: string;
  personaHash: string;
  attentionRulesText: string;
}

function resolveConfigFile(candidates: string[]): string {
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0]!;
}

export class ConfigManager extends EventEmitter {
  readonly rootDir: string;
  configPath: string;
  personaPath: string;
  attentionRulesPath: string;
  private readonly preferExample: boolean;
  private readonly syncMirrorEnabled: boolean;
  private current: ConfigSnapshot;
  private watchers: fs.FSWatcher[] = [];
  private reloadTimer: NodeJS.Timeout | null = null;

  constructor(rootDir: string, opts?: { preferExample?: boolean; skipAgentMirrorSync?: boolean }) {
    super();
    this.rootDir = path.resolve(rootDir);
    this.preferExample = Boolean(opts?.preferExample);
    this.syncMirrorEnabled = !Boolean(opts?.skipAgentMirrorSync);

    const initialPaths = this.resolveActivePaths();
    this.configPath = initialPaths.configPath;
    this.personaPath = initialPaths.personaPath;
    this.attentionRulesPath = initialPaths.attentionRulesPath;

    this.current = this.loadValidated(1, initialPaths);
    if (this.syncMirrorEnabled) {
      this.syncAgentMirror(this.current.personaText);
    }
  }

  private resolveActivePaths(): {
    configPath: string;
    personaPath: string;
    attentionRulesPath: string;
  } {
    const configPath = this.preferExample
      ? resolveConfigFile([
          path.join(this.rootDir, "config", "config.example.toml"),
          path.join(this.rootDir, "config", "config.toml"),
        ])
      : resolveConfigFile([
          path.join(this.rootDir, "config", "config.toml"),
          path.join(this.rootDir, "config", "config.example.toml"),
        ]);

    const personaPath = this.preferExample
      ? resolveConfigFile([
          path.join(this.rootDir, "config", "persona", "agent.example.md"),
          path.join(this.rootDir, "config", "persona", "agent.md"),
          path.join(this.rootDir, "config", "persona", "furry_dragon_agent.md"),
        ])
      : resolveConfigFile([
          path.join(this.rootDir, "config", "persona", "agent.md"),
          path.join(this.rootDir, "config", "persona", "furry_dragon_agent.md"),
          path.join(this.rootDir, "config", "persona", "agent.example.md"),
        ]);

    const attentionRulesPath = this.preferExample
      ? resolveConfigFile([
          path.join(this.rootDir, "config", "persona", "attention_rules.example.md"),
          path.join(this.rootDir, "config", "persona", "attention_rules.md"),
        ])
      : resolveConfigFile([
          path.join(this.rootDir, "config", "persona", "attention_rules.md"),
          path.join(this.rootDir, "config", "persona", "attention_rules.example.md"),
        ]);

    return { configPath, personaPath, attentionRulesPath };
  }

  /**
   * 返回允许被 WebUI 持久化落盘的本地配置文件路径：
   * 若当前回退读取的是版本库跟踪的 `*.example.*` 模板，自动重定向到受 `.gitignore` 保护的本地文件，
   * 绝不直接改写仓库模板。
   */
  get writableConfigPath(): string {
    if (path.basename(this.configPath).toLowerCase().endsWith(".example.toml")) {
      return path.join(this.rootDir, "config", "config.toml");
    }
    return this.configPath;
  }

  get writablePersonaPath(): string {
    if (path.basename(this.personaPath).toLowerCase().endsWith(".example.md")) {
      return path.join(this.rootDir, "config", "persona", "agent.md");
    }
    return this.personaPath;
  }

  get writableAttentionRulesPath(): string {
    if (path.basename(this.attentionRulesPath).toLowerCase().endsWith(".example.md")) {
      return path.join(this.rootDir, "config", "persona", "attention_rules.md");
    }
    return this.attentionRulesPath;
  }

  get agentMirrorPath(): string {
    const safeAgentName =
      String(this.current?.config?.models?.agent_name ?? "qq-assistant").replace(
        /[^a-zA-Z0-9_-]/g,
        "-",
      ) || "qq-assistant";
    return path.join(this.rootDir, "agent-home", ".agents", "agents", safeAgentName, "agent.md");
  }

  get snapshot(): ConfigSnapshot {
    return this.current;
  }

  private loadValidated(
    nextVersion: number,
    paths = this.resolveActivePaths(),
  ): ConfigSnapshot {
    const rawToml = fs.readFileSync(paths.configPath, "utf8");
    const parsed = ConfigSchema.parse(parseToml(rawToml));
    if (parsed.script_sandbox.python_bin === "python") {
      const envPy = (process.env.QQ_CORTEX_PYTHON_BIN ?? "").trim();
      if (envPy) {
        parsed.script_sandbox.python_bin = envPy;
      } else {
        const repoLocalCfg = path.resolve(import.meta.dirname, "..", "config", "config.toml");
        if (path.resolve(paths.configPath) !== repoLocalCfg && fs.existsSync(repoLocalCfg)) {
          try {
            const localParsed = parseToml(fs.readFileSync(repoLocalCfg, "utf8")) as {
              script_sandbox?: { python_bin?: unknown };
            };
            const localPy = String(localParsed?.script_sandbox?.python_bin ?? "").trim();
            if (localPy && localPy !== "python" && fs.existsSync(localPy)) {
              parsed.script_sandbox.python_bin = localPy;
            }
          } catch {
            // ignore local config fallback error
          }
        }
      }
    }

    // 硬锁模型池：禁止一切非 allowed_model_prefix（默认 gemini-4-）模型配置生效
    for (const m of [parsed.models.primary_model, parsed.models.stepdown_model, parsed.models.sleep_model]) {
      if (!m.startsWith(parsed.models.allowed_model_prefix)) {
        throw new Error(
          `Model "${m}" violates allowed_model_prefix "${parsed.models.allowed_model_prefix}" (3p Claude pool is strictly locked out).`,
        );
      }
    }

    const personaText = fs.readFileSync(paths.personaPath, "utf8").trim();
    if (personaText.length < 50) {
      throw new Error("Persona file is unexpectedly empty or truncated.");
    }
    const attentionRulesText = fs.readFileSync(paths.attentionRulesPath, "utf8").trim();
    if (attentionRulesText.length < 20) {
      throw new Error("Attention rules file is unexpectedly empty or truncated.");
    }
    const personaHash = crypto.createHash("sha256").update(personaText, "utf8").digest("hex").slice(0, 16);

    return {
      version: nextVersion,
      config: parsed,
      personaText,
      personaHash,
      attentionRulesText,
    };
  }

  private syncAgentMirror(personaText: string): void {
    const nextContent = personaText + "\n";
    try {
      if (fs.existsSync(this.agentMirrorPath) && fs.readFileSync(this.agentMirrorPath, "utf8") === nextContent) {
        return;
      }
    } catch {
      /* proceed to write */
    }
    fs.mkdirSync(path.dirname(this.agentMirrorPath), { recursive: true });
    const tmp = `${this.agentMirrorPath}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`;
    fs.writeFileSync(tmp, nextContent, "utf8");
    try {
      fs.renameSync(tmp, this.agentMirrorPath);
    } catch {
      try {
        fs.writeFileSync(this.agentMirrorPath, nextContent, "utf8");
      } finally {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }

  reloadNow(): { ok: boolean; version: number; personaChanged: boolean; error?: string } {
    try {
      const prevHash = this.current.personaHash;
      const nextPaths = this.resolveActivePaths();
      const next = this.loadValidated(this.current.version + 1, nextPaths);
      this.configPath = nextPaths.configPath;
      this.personaPath = nextPaths.personaPath;
      this.attentionRulesPath = nextPaths.attentionRulesPath;
      const personaChanged = next.personaHash !== prevHash;
      this.current = next;
      if (personaChanged && this.syncMirrorEnabled) {
        this.syncAgentMirror(next.personaText);
      }
      this.emit("updated", { snapshot: next, personaChanged });
      return { ok: true, version: next.version, personaChanged };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.emit("reloadError", msg);
      return { ok: false, version: this.current.version, personaChanged: false, error: msg };
    }
  }

  startWatch(): void {
    this.stopWatch();
    const dirs = [path.dirname(this.configPath), path.dirname(this.personaPath)];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      const watcher = fs.watch(dir, () => {
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          this.reloadNow();
        }, 450);
      });
      this.watchers.push(watcher);
    }
  }

  stopWatch(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    for (const w of this.watchers) {
      w.close();
    }
    this.watchers = [];
  }

  /** 动态读取现网 SnowLuma 访问令牌（绝不落盘到新工程配置或日志） */
  resolveSnowLumaToken(): string {
    if (process.env.SNOWLUMA_TOKEN && process.env.SNOWLUMA_TOKEN.trim()) {
      return process.env.SNOWLUMA_TOKEN.trim();
    }
    const cfgPath = this.current.config.network.snowluma_config_path;
    if (cfgPath && fs.existsSync(cfgPath)) {
      const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
        networks?: {
          httpServers?: Array<{ accessToken?: string }>;
          wsServers?: Array<{ accessToken?: string }>;
        };
      };
      const tok =
        raw.networks?.wsServers?.[0]?.accessToken ||
        raw.networks?.httpServers?.[0]?.accessToken ||
        "";
      return tok.trim();
    }
    return "";
  }
}

export function scopeToSafeDir(scopeKey: string): string {
  return scopeKey.replace(/[^a-zA-Z0-9_-]/g, "_");
}
