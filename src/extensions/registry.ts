import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import type { ConfigManager } from "../config.ts";
import { isAuthorizedForOwnerPrivateOnly, type ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import type { McpToolDefinition } from "../mcp/router.ts";
import {
  ScriptSandboxRunner,
  normalizeSandboxLanguage,
  type SandboxLanguage,
} from "../sandbox/script-runner.ts";

export type ExtensionAccessLevel = "all" | "owner_only";

export interface ExtensionToolSpec {
  mcpName: string;
  rawName: string;
  description: string;
  scriptRelPath: string;
  scriptRealPath: string;
  language: SandboxLanguage;
  timeoutSec: number;
  inputSchema: Record<string, unknown>;
  access: ExtensionAccessLevel;
  extId: string;
  extRealDir: string;
}

export interface LoadedExtensionInfo {
  id: string;
  name: string;
  description: string;
  enabled: boolean;
  access: ExtensionAccessLevel;
  dir: string;
  hasSkill: boolean;
  toolNames: string[];
  error?: string;
}

const VALID_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_TOOL_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

function inferLanguageFromScript(scriptPath: string, rawLang: unknown): SandboxLanguage | null {
  if (rawLang !== undefined && rawLang !== null && String(rawLang).trim() !== "") {
    return normalizeSandboxLanguage(rawLang);
  }
  const ext = path.extname(scriptPath).toLowerCase();
  if (ext === ".ts") return "typescript";
  if (ext === ".py") return "python";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "javascript";
  return null;
}

export class ExtensionRegistry extends EventEmitter {
  readonly extensionsDir: string;
  private readonly configMgr: ConfigManager;
  private readonly scriptRunner: ScriptSandboxRunner;
  private extensions: LoadedExtensionInfo[] = [];
  private toolsByMcpName = new Map<string, ExtensionToolSpec>();
  private watchers: fs.FSWatcher[] = [];
  private reloadTimer: NodeJS.Timeout | null = null;

  constructor(opts: {
    extensionsDir: string;
    configMgr: ConfigManager;
    scriptRunner: ScriptSandboxRunner;
  }) {
    super();
    this.extensionsDir = path.resolve(opts.extensionsDir);
    this.configMgr = opts.configMgr;
    this.scriptRunner = opts.scriptRunner;
    fs.mkdirSync(this.extensionsDir, { recursive: true });
    this.reload();
  }

  listExtensions(): LoadedExtensionInfo[] {
    return this.extensions.map((e) => ({ ...e, toolNames: [...e.toolNames] }));
  }

  getMcpToolDefinitions(): McpToolDefinition[] {
    const out: McpToolDefinition[] = [];
    for (const spec of this.toolsByMcpName.values()) {
      out.push({
        name: spec.mcpName,
        description: spec.description,
        inputSchema: spec.inputSchema,
      });
    }
    return out;
  }

  hasTool(toolName: string): boolean {
    return this.toolsByMcpName.has(toolName);
  }

  isOwnerOnlyTool(subToolName: string): boolean {
    const clean = String(subToolName ?? "").trim();
    if (!clean) return false;
    for (const [mcpName, spec] of this.toolsByMcpName.entries()) {
      if (
        spec.access === "owner_only" &&
        (clean === mcpName || clean.endsWith(`_${mcpName}`) || clean.endsWith(`:${mcpName}`))
      ) {
        return true;
      }
    }
    return false;
  }

  reload(): LoadedExtensionInfo[] {
    const nextList: LoadedExtensionInfo[] = [];
    const nextTools = new Map<string, ExtensionToolSpec>();

    if (!fs.existsSync(this.extensionsDir)) {
      this.extensions = [];
      this.toolsByMcpName = nextTools;
      return [];
    }

    const entries = fs
      .readdirSync(this.extensionsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith(".") && !d.name.startsWith("_"))
      .sort((a, b) => a.name.localeCompare(b.name));

    const realRoot = fs.realpathSync(this.extensionsDir);

    for (const d of entries) {
      const extDir = path.join(this.extensionsDir, d.name);
      const manifestPath = path.join(extDir, "extension.json");
      if (!fs.existsSync(manifestPath)) continue;

      let realExtDir: string;
      try {
        realExtDir = fs.realpathSync(extDir);
        const relRoot = path.relative(realRoot, realExtDir);
        if (!relRoot || relRoot.startsWith("..") || path.isAbsolute(relRoot)) {
          nextList.push({
            id: d.name,
            name: d.name,
            description: "",
            enabled: false,
            access: "all",
            dir: extDir,
            hasSkill: false,
            toolNames: [],
            error: "扩展目录不可越出 extensions/ 根目录",
          });
          continue;
        }
      } catch (err) {
        nextList.push({
          id: d.name,
          name: d.name,
          description: "",
          enabled: false,
          access: "all",
          dir: extDir,
          hasSkill: false,
          toolNames: [],
          error: `无法解析扩展目录: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      let raw: Record<string, unknown>;
      try {
        const txt = fs.readFileSync(manifestPath, "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(txt) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("extension.json 顶层必须为 JSON 对象");
        }
        raw = parsed as Record<string, unknown>;
      } catch (err) {
        nextList.push({
          id: d.name,
          name: d.name,
          description: "",
          enabled: false,
          access: "all",
          dir: realExtDir,
          hasSkill: false,
          toolNames: [],
          error: `解析 extension.json 失败: ${err instanceof Error ? err.message : String(err)}`,
        });
        continue;
      }

      const extId = String(raw.id ?? d.name).trim().toLowerCase();
      if (!VALID_ID_RE.test(extId)) {
        nextList.push({
          id: extId || d.name,
          name: String(raw.name ?? d.name),
          description: "",
          enabled: false,
          access: "all",
          dir: realExtDir,
          hasSkill: false,
          toolNames: [],
          error: `非法扩展 ID "${extId}"（仅允许小写字母、数字、下划线与连字符，上限 32 字符）`,
        });
        continue;
      }

      const name = String(raw.name ?? extId).trim().slice(0, 80) || extId;
      const description = String(raw.description ?? "").trim().slice(0, 300);
      const enabled = raw.enabled !== false;
      const access: ExtensionAccessLevel = raw.access === "owner_only" ? "owner_only" : "all";

      const skillPath = path.join(realExtDir, "SKILL.md");
      let skillHint = "";
      let hasSkill = false;
      if (fs.existsSync(skillPath)) {
        try {
          const realSkill = fs.realpathSync(skillPath);
          const relSkill = path.relative(realExtDir, realSkill);
          if (relSkill && !relSkill.startsWith("..") && !path.isAbsolute(relSkill)) {
            hasSkill = true;
            skillHint = fs.readFileSync(realSkill, "utf8").trim().slice(0, 500);
          }
        } catch {
          /* ignore */
        }
      }

      const rawTools = Array.isArray(raw.tools) ? raw.tools : [];
      const loadedToolNames: string[] = [];
      let toolErr = "";

      if (enabled) {
        for (const item of rawTools) {
          if (!item || typeof item !== "object" || Array.isArray(item)) continue;
          const tObj = item as Record<string, unknown>;
          const rawToolName = String(tObj.name ?? "").trim().toLowerCase();
          if (!VALID_TOOL_RE.test(rawToolName)) {
            toolErr = `非法工具名 "${rawToolName}"`;
            break;
          }
          const scriptRel = String(tObj.script ?? "").trim();
          if (!scriptRel) {
            toolErr = `工具 "${rawToolName}" 缺少 script 字段`;
            break;
          }
          const candidateScript = path.resolve(realExtDir, scriptRel);
          if (!fs.existsSync(candidateScript)) {
            toolErr = `工具 "${rawToolName}" 脚本不存在: ${scriptRel}`;
            break;
          }
          const realScript = fs.realpathSync(candidateScript);
          const relToExt = path.relative(realExtDir, realScript);
          if (!relToExt || relToExt.startsWith("..") || path.isAbsolute(relToExt)) {
            toolErr = `工具 "${rawToolName}" 脚本越界: ${scriptRel}`;
            break;
          }
          const lang = inferLanguageFromScript(realScript, tObj.language);
          if (!lang) {
            toolErr = `工具 "${rawToolName}" 无法识别脚本语言（支持 .js/.ts/.py）`;
            break;
          }

          const mcpName = `ext_${extId}_${rawToolName}`;
          const toolAccess: ExtensionAccessLevel =
            tObj.access === "owner_only" || access === "owner_only" ? "owner_only" : "all";
          const baseDesc = String(tObj.description ?? description ?? name).trim();
          const ownerPrefix =
            toolAccess === "owner_only"
              ? "【受限扩展 · 仅对主人私聊开放】"
              : `【扩展插件:${name}】`;
          const fullDesc = [
            `${ownerPrefix}${baseDesc}`,
            skillHint ? `使用说明: ${skillHint.replace(/\s+/g, " ")}` : "",
          ]
            .filter(Boolean)
            .join(" | ");

          const rawSchema = tObj.inputSchema;
          const inputSchema =
            rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema)
              ? (rawSchema as Record<string, unknown>)
              : { type: "object", properties: {} };

          const timeoutSec = Math.max(
            1,
            Math.min(30, Math.round(Number(tObj.timeout_sec ?? 10) || 10)),
          );

          nextTools.set(mcpName, {
            mcpName,
            rawName: rawToolName,
            description: fullDesc,
            scriptRelPath: scriptRel,
            scriptRealPath: realScript,
            language: lang,
            timeoutSec,
            inputSchema,
            access: toolAccess,
            extId,
            extRealDir: realExtDir,
          });
          loadedToolNames.push(mcpName);
        }
      }

      nextList.push({
        id: extId,
        name,
        description,
        enabled: enabled && !toolErr,
        access,
        dir: realExtDir,
        hasSkill,
        toolNames: toolErr ? [] : loadedToolNames,
        ...(toolErr ? { error: toolErr } : {}),
      });

      if (toolErr) {
        for (const tn of loadedToolNames) {
          nextTools.delete(tn);
        }
      }
    }

    this.extensions = nextList;
    this.toolsByMcpName = nextTools;
    this.emit("reloaded", { extensions: this.listExtensions(), toolCount: nextTools.size });
    return this.listExtensions();
  }

  startWatch(): void {
    this.stopWatch();
    if (!fs.existsSync(this.extensionsDir)) return;

    const triggerReload = () => {
      if (this.reloadTimer) clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => {
        this.reloadTimer = null;
        this.reload();
        this.refreshChildWatchers();
      }, 350);
    };

    try {
      const rootWatcher = fs.watch(this.extensionsDir, triggerReload);
      this.watchers.push(rootWatcher);
    } catch {
      /* ignore watch error */
    }
    this.refreshChildWatchers(triggerReload);
  }

  private refreshChildWatchers(onChange?: () => void): void {
    // Keep root watcher at index 0 if present, rebuild 1-level child watchers
    const rootW = this.watchers[0];
    for (let i = 1; i < this.watchers.length; i++) {
      try {
        this.watchers[i]?.close();
      } catch {
        /* ignore */
      }
    }
    this.watchers = rootW ? [rootW] : [];
    const cb =
      onChange ??
      (() => {
        if (this.reloadTimer) clearTimeout(this.reloadTimer);
        this.reloadTimer = setTimeout(() => {
          this.reloadTimer = null;
          this.reload();
        }, 350);
      });

    try {
      for (const ent of fs.readdirSync(this.extensionsDir, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const sub = path.join(this.extensionsDir, ent.name);
        try {
          this.watchers.push(fs.watch(sub, cb));
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }
  }

  stopWatch(): void {
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = null;
    }
    for (const w of this.watchers) {
      try {
        w.close();
      } catch {
        /* ignore */
      }
    }
    this.watchers = [];
  }

  async executeTool(
    turn: ActiveTurnAuth,
    mcpToolName: string,
    rawArgs: Record<string, unknown>,
  ): Promise<{ ok: boolean; text: string }> {
    if (turn.cancelled || turn.background?.signal.aborted) {
      return { ok: false, text: "当前轮次已结束或被取消" };
    }
    const spec = this.toolsByMcpName.get(mcpToolName);
    if (!spec) {
      return { ok: false, text: `扩展工具 "${mcpToolName}" 不存在或已被卸载` };
    }

    const cfg = this.configMgr.snapshot.config;
    if (spec.access === "owner_only") {
      const auth = isAuthorizedForOwnerPrivateOnly(
        turn,
        cfg,
        `受限扩展工具 (${spec.mcpName})`,
      );
      if (!auth.allowed) {
        return { ok: false, text: auth.reason! };
      }
    }

    let scriptCode: string;
    try {
      scriptCode = fs.readFileSync(spec.scriptRealPath, "utf8");
    } catch (err) {
      return {
        ok: false,
        text: `读取扩展脚本失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    const pyBin = cfg.script_sandbox?.python_bin ?? "python";
    const res = await this.scriptRunner.run({
      scopeKey: turn.scopeKey,
      language: spec.language,
      code: scriptCode,
      timeoutMs: spec.timeoutSec * 1000,
      maxMediaBytes: cfg.limits.max_media_bytes,
      extraReadRoots: [spec.extRealDir],
      extraEnv: {
        EXTENSION_ID: spec.extId,
        EXTENSION_TOOL: spec.rawName,
        EXTENSION_DIR: spec.extRealDir,
        EXTENSION_ARGS_JSON: JSON.stringify(rawArgs ?? {}),
        EXTENSION_IS_GROUP: turn.isGroup ? "1" : "0",
      },
      pythonBin: pyBin,
      signal: turn.background?.signal,
      isCancelled: () => turn.cancelled || Boolean(turn.background?.signal.aborted),
    });

    const lines: string[] = [];
    if (!res.ok) {
      lines.push(
        `【扩展工具 ${spec.mcpName} 执行失败】exitCode=${res.exitCode ?? "null"}` +
          (res.error ? `（${res.error}）` : ""),
      );
    }
    if (res.stdout.trim()) {
      lines.push(res.stdout.trimEnd());
    } else if (res.ok && res.generatedImages.length === 0) {
      lines.push(`扩展工具 ${spec.mcpName} 执行完成（无文本输出）`);
    }
    if (res.stderr.trim()) {
      lines.push(`[stderr]\n${res.stderr.trimEnd()}`);
    }
    if (res.generatedImages.length > 0) {
      lines.push("--- 扩展生成图片（可调 read_file 查看或调 qq_send_image 发送至当前会话）---");
      for (const img of res.generatedImages) {
        lines.push(`- ${img.name} (${img.ext?.toUpperCase()}): ${img.path}`);
      }
    }
    return { ok: res.ok, text: lines.join("\n") };
  }
}
