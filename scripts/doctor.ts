/**
 * qq-cortex Zero-Side-Effect Full-Stack Health Doctor (`npm run doctor`)
 *
 * Strictly read-only diagnostic check:
 *   - Never writes or modifies any config, SQLite DB, or memory file;
 *   - Never invokes paid LLM generation turns;
 *   - Automatically masks QQ numbers, tokens, and configured proxy endpoints in output.
 */
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { ConfigManager, type AppConfig } from "../src/config.ts";
import { resolveDefaultGrokCliBin } from "../src/drawing/image-provider.ts";
import { resolveYtDlpCommand } from "../src/qq/card-inspector.ts";
import { resolveFfmpegBinary } from "../src/qq/gif-motion-sheet.ts";
import {
  buildSafeCliLaunchSpec,
  resolveExecutableInPath,
  runBoundedCliCommand,
} from "../src/utils/cli-launch.ts";

export type DoctorStatus = "ok" | "warn" | "fail" | "skip";

export interface DoctorCheckItem {
  id: string;
  label: string;
  status: DoctorStatus;
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  rootDir: string;
  timestamp: string;
  summary: {
    ok: number;
    warn: number;
    fail: number;
    skip: number;
  };
  checks: DoctorCheckItem[];
}

function maskDigits(id: string): string {
  const s = String(id ?? "").trim();
  if (s.length <= 4) return "****";
  return `${s.slice(0, 2)}***${s.slice(-2)}`;
}

async function probeTcpEndpoint(
  host: string,
  port: number,
  timeoutMs = 1800,
): Promise<{ ok: boolean; latencyMs: number; code?: string }> {
  const t0 = performance.now();
  return new Promise((resolve) => {
    let settled = false;
    const sock = net.createConnection({ host, port });
    const done = (ok: boolean, code?: string) => {
      if (settled) return;
      settled = true;
      try {
        sock.destroy();
      } catch {
        /* ignore */
      }
      resolve({ ok, latencyMs: Math.max(1, Math.round(performance.now() - t0)), code });
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => done(true));
    sock.once("timeout", () => done(false, "TIMEOUT"));
    sock.once("error", (err: NodeJS.ErrnoException) => done(false, err?.code || "ERR"));
  });
}

async function probeHttpStatus(
  urlStr: string,
  headers: Record<string, string> = {},
  timeoutMs = 2200,
): Promise<{ ok: boolean; status: number; latencyMs: number; bodyText?: string }> {
  const t0 = performance.now();
  try {
    const resp = await fetch(urlStr, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = (await resp.text()).slice(0, 400);
    return {
      ok: resp.ok,
      status: resp.status,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
      bodyText: text,
    };
  } catch {
    return {
      ok: false,
      status: 0,
      latencyMs: Math.max(1, Math.round(performance.now() - t0)),
    };
  }
}

function parseNodeMajorMinor(ver: string): { major: number; minor: number } {
  const m = /^v?(\d+)\.(\d+)/.exec(ver.trim());
  return { major: Number(m?.[1] ?? 0), minor: Number(m?.[2] ?? 0) };
}

export async function runDoctor(opts?: {
  rootDir?: string;
  skipLiveNetworkProbes?: boolean;
}): Promise<DoctorReport> {
  const defaultRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const rootDir = path.resolve(opts?.rootDir ?? defaultRoot);
  const checks: DoctorCheckItem[] = [];

  // 1. Node.js Runtime
  const { major, minor } = parseNodeMajorMinor(process.version);
  const nodeOk = major > 24 || (major === 24 && minor >= 5);
  const portableNode = path.join(rootDir, "runtime", "node", process.platform === "win32" ? "node.exe" : "node");
  checks.push({
    id: "runtime.node",
    label: "Node.js 运行时 (>=24.5.0 & node:sqlite)",
    status: nodeOk ? "ok" : "fail",
    detail: `当前 ${process.version} (${process.platform}/${process.arch})${fs.existsSync(portableNode) ? " · 已检出便携版 runtime/node" : ""}`,
  });

  // 2. Config & Persona Schema
  let cfgMgr: ConfigManager | null = null;
  let cfg: AppConfig | null = null;
  try {
    cfgMgr = new ConfigManager(rootDir, { skipAgentMirrorSync: true });
    cfg = cfgMgr.snapshot.config;
    const usingExample = path.basename(cfgMgr.configPath).toLowerCase().endsWith(".example.toml");
    checks.push({
      id: "config.schema",
      label: "配置与人设 Schema 校验",
      status: usingExample ? "warn" : "ok",
      detail: usingExample
        ? "当前回退读取 config.example.toml 模板（正式运行前请复制为 config/config.toml）"
        : `config/config.toml 校验通过 (bot=${maskDigits(cfg.bot.self_qq)}, owner=${maskDigits(cfg.bot.owner_qq)}, backend=${cfg.models.backend})`,
    });
  } catch (err) {
    checks.push({
      id: "config.schema",
      label: "配置与人设 Schema 校验",
      status: "fail",
      detail: `配置加载失败: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
    });
  }

  // 3. Read-Only SQLite Integrity Check
  const dbPath = path.join(rootDir, "data", "runtime.sqlite");
  if (fs.existsSync(dbPath)) {
    let roDb: DatabaseSync | null = null;
    try {
      roDb = new DatabaseSync(dbPath, { readOnly: true });
      const qc = roDb.prepare("PRAGMA quick_check(1)").get() as { quick_check?: string } | undefined;
      const msgRow = roDb.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c?: number } | undefined;
      const qcOk = String(qc?.quick_check ?? "").toLowerCase() === "ok";
      checks.push({
        id: "storage.sqlite",
        label: "SQLite 运行库只读完整性",
        status: qcOk ? "ok" : "fail",
        detail: `quick_check=${qc?.quick_check ?? "unknown"} · 已归档消息 ${Number(msgRow?.c ?? 0)} 条`,
      });
    } catch (err) {
      checks.push({
        id: "storage.sqlite",
        label: "SQLite 运行库只读完整性",
        status: "warn",
        detail: `只读打开跳过或失败: ${(err instanceof Error ? err.message : String(err)).slice(0, 140)}`,
      });
    } finally {
      try {
        roDb?.close();
      } catch {
        /* ignore */
      }
    }
  } else {
    checks.push({
      id: "storage.sqlite",
      label: "SQLite 运行库只读完整性",
      status: "skip",
      detail: "data/runtime.sqlite 尚未初始化（首次启动守护进程时自动建库）",
    });
  }

  // 4. Local Services & Proxy Connectivity
  if (cfg && !opts?.skipLiveNetworkProbes) {
    const csrfFile = path.join(rootDir, "data", "state", "webui_csrf.token");
    const csrfTok = fs.existsSync(csrfFile) ? fs.readFileSync(csrfFile, "utf8").trim() : "";
    const daemonUrl = `http://127.0.0.1:${cfg.network.daemon_ipc_port}/health`;
    const [daemonProbe, gateProbe] = await Promise.all([
      probeHttpStatus(daemonUrl, csrfTok ? { "X-BotAgy-Token": csrfTok } : {}),
      probeHttpStatus(`${cfg.gate.llama_url.replace(/\/+$/, "")}/health`),
    ]);

    checks.push({
      id: "service.daemon",
      label: "守护进程 IPC / WebUI (:18790)",
      status: daemonProbe.ok ? "ok" : "warn",
      detail: daemonProbe.ok
        ? `在线 (HTTP ${daemonProbe.status}, ${daemonProbe.latencyMs}ms)`
        : "当前未在运行（可通过 npm start 或 scripts/start-bot-agy.ps1 启动）",
    });

    const wsUrl = new URL(cfg.network.snowluma_ws);
    const httpUrl = new URL(cfg.network.snowluma_http);
    const [wsTcp, obHttp] = await Promise.all([
      probeTcpEndpoint(wsUrl.hostname, Number(wsUrl.port || 3002)),
      probeTcpEndpoint(httpUrl.hostname, Number(httpUrl.port || 3003)),
    ]);
    checks.push({
      id: "service.onebot",
      label: "OneBot v11 协议端 (WS / HTTP)",
      status: wsTcp.ok && obHttp.ok ? "ok" : "warn",
      detail: `WS(${wsUrl.port || 3002})=${wsTcp.ok ? `连通(${wsTcp.latencyMs}ms)` : `未连通(${wsTcp.code})`} · HTTP(${httpUrl.port || 3003})=${obHttp.ok ? `连通(${obHttp.latencyMs}ms)` : `未连通(${obHttp.code})`}`,
    });

    checks.push({
      id: "service.gate4b",
      label: "本地 4B 注意力门控 (llama-server)",
      status: gateProbe.ok ? "ok" : "warn",
      detail: gateProbe.ok
        ? `在线 (HTTP ${gateProbe.status}, ${gateProbe.latencyMs}ms)`
        : "未响应（可选组件：离线时 P1 直呼仍正常，被动冷/热群门控将按降级策略处理）",
    });

    const rawProxy = String(cfg.network.proxy_url ?? "").trim();
    if (rawProxy) {
      try {
        const pu = new URL(rawProxy);
        const pPort = Number(pu.port || (pu.protocol === "https:" ? 443 : 80));
        const pTcp = await probeTcpEndpoint(pu.hostname, pPort);
        checks.push({
          id: "network.proxy",
          label: "已配置出站代理端口连通性",
          status: pTcp.ok ? "ok" : "fail",
          detail: pTcp.ok
            ? `[configured-proxy] TCP 连通 (${pTcp.latencyMs}ms)`
            : `[configured-proxy] 端口未响应 (${pTcp.code ?? "ERR"})，海外模型与 GitHub/X 解析可能受影响`,
        });
      } catch {
        checks.push({
          id: "network.proxy",
          label: "已配置出站代理端口连通性",
          status: "fail",
          detail: "[configured-proxy] URL 格式无效",
        });
      }
    } else {
      checks.push({
        id: "network.proxy",
        label: "已配置出站代理端口连通性",
        status: "skip",
        detail: "未配置代理（当前为纯直连模式）",
      });
    }
  }

  // 5. Active Backend CLI (agy / codex)
  if (cfg) {
    const activeBackend = cfg.models.backend;
    const rawCliBin = activeBackend === "codex" ? cfg.codex.bin : cfg.models.agy_bin;
    const resolvedCli = resolveExecutableInPath(rawCliBin);
    const launchSpec = buildSafeCliLaunchSpec(rawCliBin, ["--version"]);
    const existsOnDisk =
      fs.existsSync(resolvedCli) ||
      (launchSpec.resolvedPath !== rawCliBin && fs.existsSync(launchSpec.resolvedPath));
    if (!existsOnDisk) {
      checks.push({
        id: "cli.backend",
        label: `主对话后端 CLI (${activeBackend})`,
        status: "fail",
        detail: `未在 PATH 或配置路径找到可执行文件: ${path.basename(rawCliBin)}`,
      });
    } else {
      try {
        const verRes = await runBoundedCliCommand({
          bin: resolvedCli,
          args: ["--version"],
          timeoutMs: 6000,
        });
        const firstLine = verRes.stdout.trim().split(/\r?\n/)[0]?.slice(0, 80) || "ok";
        checks.push({
          id: "cli.backend",
          label: `主对话后端 CLI (${activeBackend})`,
          status: "ok",
          detail: `${firstLine} (启动模式: ${verRes.launchMode})`,
        });
      } catch (err) {
        checks.push({
          id: "cli.backend",
          label: `主对话后端 CLI (${activeBackend})`,
          status: "warn",
          detail: `二进制存在但 --version 返回异常 (模式: ${launchSpec.launchMode}): ${(err instanceof Error ? err.message : String(err)).slice(0, 120)}`,
        });
      }
    }

    // 6. Optional Grok CLI
    const grokNeeded =
      cfg.grok_sync.enabled ||
      cfg.grok_sync.quota_reset_watch_enabled ||
      cfg.drawing.provider === "grok_first";
    const grokBin = resolveDefaultGrokCliBin();
    if (!fs.existsSync(grokBin)) {
      checks.push({
        id: "cli.grok",
        label: "本机 Grok CLI (早报 / 搜 X / 套餐生图)",
        status: grokNeeded ? "warn" : "skip",
        detail: grokNeeded
          ? "已启用早报/盯梢或 grok_first 生图，但未检出本机 Grok CLI 可执行文件"
          : "未安装（可选组件）",
      });
    } else {
      const grokHomeDir = path.join(os.homedir(), ".grok");
      const hasGrokDir = fs.existsSync(grokHomeDir);
      try {
        const gVer = await runBoundedCliCommand({
          bin: grokBin,
          args: ["--version"],
          timeoutMs: 6000,
        });
        const vLine = gVer.stdout.trim().split(/\r?\n/)[0]?.slice(0, 60) || "installed";
        checks.push({
          id: "cli.grok",
          label: "本机 Grok CLI (早报 / 搜 X / 套餐生图)",
          status: hasGrokDir ? "ok" : "warn",
          detail: `${vLine} (模式: ${gVer.launchMode}) · ~/.grok 目录${hasGrokDir ? "已就绪" : "未初始化"}`,
        });
      } catch {
        checks.push({
          id: "cli.grok",
          label: "本机 Grok CLI (早报 / 搜 X / 套餐生图)",
          status: "warn",
          detail: "已找到可执行文件但 --version 执行超时或异常",
        });
      }
    }

    // 7. Multimodal & Python Sandbox Toolchains
    const ffmpegBin = resolveFfmpegBinary(null, cfg.script_sandbox.python_bin);
    const ytdlpSpec = resolveYtDlpCommand({
      rootDir,
      pythonBin: cfg.script_sandbox.python_bin,
    });
    const voiceDir = path.join(rootDir, "data", "voice");
    const hasVoiceAsr =
      fs.existsSync(path.join(voiceDir, "tokens.txt")) ||
      fs.existsSync(path.join(voiceDir, "model.int8.onnx"));

    const pyBinRaw = cfg.script_sandbox.python_bin || (process.platform === "win32" ? "python" : "python3");
    const pyResolved = resolveExecutableInPath(pyBinRaw);
    let pyDetail = "Python 未检出";
    let pyOk = false;
    try {
      const pyCheck = await runBoundedCliCommand({
        bin: pyResolved,
        args: [
          "-c",
          "import importlib.util, sys; mods=['PIL','av','pypdf','openpyxl','docx']; ok=[m for m in mods if importlib.util.find_spec(m)]; print(f'Py {sys.version.split()[0]} ({','.join(ok)})')",
        ],
        timeoutMs: 6000,
      });
      pyOk = true;
      pyDetail = pyCheck.stdout.trim();
    } catch {
      pyOk = false;
    }

    checks.push({
      id: "toolchain.multimodal",
      label: "多模态与沙箱工具链 (ffmpeg / Python / 语音 / yt-dlp)",
      status: ffmpegBin && pyOk ? "ok" : "warn",
      detail: [
        `ffmpeg=${ffmpegBin ? "已就绪" : "未找到"}`,
        pyDetail,
        `离线语音ASR=${hasVoiceAsr ? "已安装" : "可选未装"}`,
        `yt-dlp=${ytdlpSpec ? "已安装" : "可选未装"}`,
      ].join(" · "),
    });
  }

  const summary = {
    ok: checks.filter((c) => c.status === "ok").length,
    warn: checks.filter((c) => c.status === "warn").length,
    fail: checks.filter((c) => c.status === "fail").length,
    skip: checks.filter((c) => c.status === "skip").length,
  };

  return {
    ok: summary.fail === 0,
    rootDir,
    timestamp: new Date().toISOString(),
    summary,
    checks,
  };
}

function formatDoctorReportHuman(report: DoctorReport): string {
  const icon = (s: DoctorStatus): string =>
    s === "ok" ? "[OK]  " : s === "warn" ? "[WARN]" : s === "fail" ? "[FAIL]" : "[SKIP]";
  const lines: string[] = [
    `=== qq-cortex Full-Stack Health Doctor (${report.timestamp}) ===`,
    ...report.checks.map((c) => `${icon(c.status)} ${c.label}: ${c.detail}`),
    `-------------------------------------------------------------------`,
    `Summary: ${report.summary.ok} ok, ${report.summary.warn} warn, ${report.summary.fail} fail, ${report.summary.skip} skip`,
  ];
  return lines.join("\n");
}

const isMainModule =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMainModule) {
  const wantJson = process.argv.includes("--json");
  runDoctor()
    .then((report) => {
      if (wantJson) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(formatDoctorReportHuman(report));
      }
      process.exitCode = report.ok ? 0 : 1;
    })
    .catch((err) => {
      console.error("[doctor] Unexpected failure:", err instanceof Error ? err.message : String(err));
      process.exitCode = 2;
    });
}
