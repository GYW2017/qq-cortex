import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stringify as stringifyToml } from "smol-toml";
import { CodexConfigSchema, codexTaskSettings, type AppConfig, type ConfigManager } from "../config.ts";
import type { RuntimeDB, ScopeSessionRow, StickerRow } from "../db.ts";
import type { DrawingManager } from "../drawing/image-provider.ts";
import type { AgentDriver } from "../drivers/types.ts";
import type { ExtensionRegistry } from "../extensions/registry.ts";
import { GroupAttentionRuleStore } from "../gate/group-attention-rules.ts";
import type { Local4BGate } from "../gate/local-4b-gate.ts";
import type { QqMcpService } from "../mcp/qq-mcp.ts";
import {
  cleanMemoryOperationalNoise,
  scanMemoryOperationalNoise,
  type MemoryNoiseCleanRequestItem,
} from "../memory/memory-hygiene.ts";
import { bumpMemoryFileRevision } from "../memory/person-doc.ts";
import type { MediaResolver } from "../qq/media-resolver.ts";
import type { OneBotClient } from "../qq/onebot-client.ts";
import { QqMusicService } from "../qq/qq-music.ts";
import type { GrokFeedSync } from "../scheduler/grok-feed-sync.ts";
import type { SleepRunner } from "../scheduler/sleep-runner.ts";
import type { TurnQueue } from "../scheduler/turn-queue.ts";
import type { ActivityBus, ActivityEvent } from "./activity-bus.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_STATIC_DIR = path.join(__dirname, "ui");
const CONFIG_HEADER =
  "# qq-cortex 核心运行配置\n# 切换对话后端或修改 Codex 启动命令后需重启守护进程\n\n";

const VERIFIED_GEMINI4_MODELS = [
  "gemini-4-neon-low",
  "gemini-4-neon-medium",
  "gemini-4-neon-high",
  "gemini-4-neon-xhigh",
  "gemini-4-hydrogen-low",
  "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-high",
  "gemini-4-hydrogen-xhigh",
  "gemini-4-carbon-low",
  "gemini-4-carbon-medium",
  "gemini-4-carbon-high",
];

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(JSON.stringify(payload));
}

async function readBodyJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const b = Buffer.isBuffer(c) ? c : Buffer.from(String(c));
    total += b.length;
    if (total > 2 * 1024 * 1024) {
      throw new Error("Request body exceeds 2MB limit");
    }
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function readFirstMarkdownHeading(filePath: string): string {
  if (!fs.existsSync(filePath)) return "";
  try {
    const head = fs.readFileSync(filePath, "utf8").slice(0, 300);
    const line = head.split(/\r?\n/).find((l) => l.trim().startsWith("#"));
    return line ? line.replace(/^#+\s*/, "").trim() : "";
  } catch {
    return "";
  }
}

function guessImageMime(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".bmp":
      return "image/bmp";
    case ".svg":
      return "image/svg+xml";
    case ".mp3":
      return "audio/mpeg";
    case ".wav":
      return "audio/wav";
    case ".ogg":
      return "audio/ogg";
    case ".m4a":
      return "audio/mp4";
    case ".mp4":
      return "video/mp4";
    case ".webm":
      return "video/webm";
    default:
      return "application/octet-stream";
  }
}

export interface InFlightWorkSummary {
  pendingScopes: number;
  activeScopes: number;
  pendingCallbacks: number;
  heavyTasks: number;
  browserGameActive: boolean;
  codexTasks: number;
}

export class WebUiController {
  private readonly rootDir: string;
  private readonly memoryRoot: string;
  private readonly stickersDir: string;
  private readonly configMgr: ConfigManager;
  private readonly db: RuntimeDB;
  private readonly driver: AgentDriver;
  private readonly onebot: OneBotClient;
  private readonly mediaResolver?: MediaResolver;
  private readonly qqMcp?: QqMcpService;
  private readonly extensionRegistry?: ExtensionRegistry;
  private readonly gate4b: Local4BGate;
  private readonly turnQueue: TurnQueue;
  private readonly grokSync: GrokFeedSync;
  private readonly sleepRunner: SleepRunner;
  private readonly drawingMgr?: DrawingManager;
  private readonly qqMusic: QqMusicService;
  private readonly activityBus: ActivityBus;
  private readonly startedAtMs: number;
  readonly instanceId: string;
  private readonly getInFlightExtra?: () => { heavyTasks: number; browserGameActive: boolean };
  private readonly restartHandler?: () => Promise<void> | void;
  private restartRequested = false;
  readonly csrfToken: string;
  readonly accessKey: string;
  private readonly pendingLoginTickets = new Map<string, number>();
  private readonly failedLoginTimestamps: number[] = [];
  private readonly sseClients = new Set<http.ServerResponse>();

  constructor(opts: {
    rootDir: string;
    memoryRoot: string;
    stickersDir: string;
    configMgr: ConfigManager;
    db: RuntimeDB;
    driver: AgentDriver;
    onebot: OneBotClient;
    mediaResolver?: MediaResolver;
    qqMcp?: QqMcpService;
    extensionRegistry?: ExtensionRegistry;
    gate4b: Local4BGate;
    turnQueue: TurnQueue;
    grokSync: GrokFeedSync;
    sleepRunner: SleepRunner;
    drawingMgr?: DrawingManager;
    qqMusic?: QqMusicService;
    activityBus: ActivityBus;
    startedAtMs: number;
    instanceId?: string;
    getInFlightExtra?: () => { heavyTasks: number; browserGameActive: boolean };
    restartHandler?: () => Promise<void> | void;
  }) {
    this.rootDir = path.resolve(opts.rootDir);
    this.memoryRoot = path.resolve(opts.memoryRoot);
    this.stickersDir = path.resolve(opts.stickersDir);
    this.configMgr = opts.configMgr;
    this.db = opts.db;
    this.driver = opts.driver;
    this.onebot = opts.onebot;
    this.mediaResolver = opts.mediaResolver;
    this.qqMcp = opts.qqMcp;
    this.extensionRegistry = opts.extensionRegistry;
    this.gate4b = opts.gate4b;
    this.turnQueue = opts.turnQueue;
    this.grokSync = opts.grokSync;
    this.sleepRunner = opts.sleepRunner;
    this.drawingMgr = opts.drawingMgr;
    this.qqMusic = opts.qqMusic ?? new QqMusicService(path.join(this.rootDir, "data", "state"));
    this.activityBus = opts.activityBus;
    this.startedAtMs = opts.startedAtMs;
    this.instanceId = opts.instanceId ?? crypto.randomUUID();
    this.getInFlightExtra = opts.getInFlightExtra;
    this.restartHandler = opts.restartHandler;
    this.csrfToken = this.loadOrCreatePersistentCsrfToken();
    this.accessKey = this.loadOrCreatePersistentAccessKey();

    this.activityBus.on("activity", (evt: ActivityEvent) => {
      const frame = `data: ${JSON.stringify(evt)}\n\n`;
      for (const client of this.sseClients) {
        try {
          client.write(frame);
        } catch {
          this.sseClients.delete(client);
        }
      }
    });
  }

  private loadOrCreatePersistentCsrfToken(): string {
    const tokenFile = path.join(this.rootDir, "data", "state", "webui_csrf.token");
    try {
      if (fs.existsSync(tokenFile)) {
        const saved = fs.readFileSync(tokenFile, "utf8").trim();
        if (/^[a-f0-9]{48}$/.test(saved)) {
          return saved;
        }
      }
      fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
      const fresh = crypto.randomBytes(24).toString("hex");
      fs.writeFileSync(tokenFile, fresh, { encoding: "utf8", mode: 0o600 });
      return fresh;
    } catch {
      return crypto.randomBytes(24).toString("hex");
    }
  }

  private loadOrCreatePersistentAccessKey(): string {
    const keyFile = path.join(this.rootDir, "data", "state", "webui_access.key");
    try {
      if (fs.existsSync(keyFile)) {
        const saved = fs.readFileSync(keyFile, "utf8").trim();
        if (saved.length >= 16 && saved.length <= 128) {
          return saved;
        }
      }
      fs.mkdirSync(path.dirname(keyFile), { recursive: true });
      const fresh = crypto.randomBytes(16).toString("hex");
      fs.writeFileSync(keyFile, fresh, { encoding: "utf8", mode: 0o600 });
      return fresh;
    } catch {
      return crypto.randomBytes(16).toString("hex");
    }
  }

  public getEffectiveAccessPasscode(): string {
    const configured = String(
      this.configMgr.snapshot?.config?.network?.webui_password ?? "",
    ).trim();
    return configured || this.accessKey;
  }

  private constantTimeEquals(a: string, b: string): boolean {
    if (!a || !b) return false;
    const ba = Buffer.from(a, "utf8");
    const bb = Buffer.from(b, "utf8");
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
  }

  private computeExpectedSessionCookie(): string {
    return crypto
      .createHmac("sha256", `${this.csrfToken}:${this.getEffectiveAccessPasscode()}`)
      .update("botagy-webui-session-v1")
      .digest("hex");
  }

  private hasValidSessionCookie(req: http.IncomingMessage): boolean {
    const rawCookie = String(req.headers.cookie ?? "");
    if (!rawCookie) return false;
    for (const part of rawCookie.split(";")) {
      const idx = part.indexOf("=");
      if (idx <= 0) continue;
      const name = part.slice(0, idx).trim();
      if (name !== "botagy_ui_sess") continue;
      const val = part.slice(idx + 1).trim();
      if (this.constantTimeEquals(val, this.computeExpectedSessionCookie())) {
        return true;
      }
    }
    return false;
  }

  public verifyHostBoundary(req: http.IncomingMessage): { ok: boolean; reason?: string } {
    const urlObj = new URL(req.url ?? "/", "http://127.0.0.1");
    return this.verifyLocalSecurity(req, urlObj, false);
  }

  public isRequestAuthenticated(req: http.IncomingMessage): boolean {
    if (this.hasValidSessionCookie(req)) return true;
    const hdrTok = String(req.headers["x-botagy-token"] ?? "").trim();
    if (hdrTok && this.constantTimeEquals(hdrTok, this.csrfToken)) return true;
    const hdrKey = String(req.headers["x-botagy-access-key"] ?? "").trim();
    if (hdrKey && this.constantTimeEquals(hdrKey, this.getEffectiveAccessPasscode())) return true;
    return false;
  }

  public mintOneTimeLoginTicket(): string {
    const now = Date.now();
    for (const [k, exp] of this.pendingLoginTickets.entries()) {
      if (exp <= now) this.pendingLoginTickets.delete(k);
    }
    while (this.pendingLoginTickets.size >= 16) {
      const oldest = this.pendingLoginTickets.keys().next().value;
      if (!oldest) break;
      this.pendingLoginTickets.delete(oldest);
    }
    const ticket = crypto.randomBytes(24).toString("hex");
    this.pendingLoginTickets.set(ticket, now + 20_000);
    return ticket;
  }

  private consumeOneTimeLoginTicket(ticket: string): boolean {
    const clean = String(ticket ?? "").trim();
    if (!/^[a-f0-9]{48}$/.test(clean)) return false;
    const exp = this.pendingLoginTickets.get(clean);
    this.pendingLoginTickets.delete(clean);
    return typeof exp === "number" && exp > Date.now();
  }

  /** 防 DNS 重绑定与防跨站请求伪造 (CSRF) 校验 */
  private verifyLocalSecurity(
    req: http.IncomingMessage,
    urlObj: URL,
    requireCsrf: boolean,
  ): { ok: boolean; reason?: string } {
    const port = this.configMgr.snapshot.config.network.daemon_ipc_port;
    const allowedHosts = new Set([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      "127.0.0.1",
      "localhost",
    ]);
    const host = String(req.headers.host ?? "").toLowerCase();
    if (!allowedHosts.has(host)) {
      return { ok: false, reason: `Forbidden Host header: ${host}` };
    }

    const origin = String(req.headers.origin ?? "").toLowerCase();
    if (
      origin &&
      origin !== `http://127.0.0.1:${port}` &&
      origin !== `http://localhost:${port}`
    ) {
      return { ok: false, reason: `Cross-origin request blocked: ${origin}` };
    }

    const secSite = String(req.headers["sec-fetch-site"] ?? "").toLowerCase();
    if (secSite === "cross-site") {
      return { ok: false, reason: "Cross-site fetch blocked" };
    }

    if (requireCsrf) {
      const hdrTok = String(req.headers["x-botagy-token"] ?? "");
      const queryTok =
        req.method === "GET" ? String(urlObj.searchParams.get("csrf") ?? "") : "";
      const provided = hdrTok || queryTok;
      if (!provided || !this.constantTimeEquals(provided, this.csrfToken)) {
        return { ok: false, reason: "Invalid or missing WebUI CSRF token" };
      }
      if (req.headers.cookie && !this.hasValidSessionCookie(req)) {
        return { ok: false, reason: "WebUI session expired or logged out" };
      }
    }

    return { ok: true };
  }

  async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const rawUrl = req.url ?? "/";
    const urlObj = new URL(rawUrl, "http://127.0.0.1");
    const pathname = urlObj.pathname;

    const isAuthRoute =
      pathname === "/auth/webui-login" ||
      pathname === "/auth/webui-logout" ||
      pathname === "/auth/webui-ticket";
    const isStaticUi =
      pathname === "/" ||
      pathname === "/dashboard" ||
      pathname === "/favicon.ico" ||
      pathname.startsWith("/ui/");
    const isApi = pathname.startsWith("/api/webui/");

    if (!isStaticUi && !isApi && !isAuthRoute) {
      return false;
    }

    const sec = this.verifyLocalSecurity(req, urlObj, isApi);
    if (!sec.ok) {
      sendJson(res, 403, { ok: false, error: sec.reason });
      return true;
    }

    if (isAuthRoute) {
      await this.handleAuthRoute(req, res, pathname);
      return true;
    }

    if (isStaticUi) {
      this.serveStaticUi(req, urlObj, pathname, res);
      return true;
    }

    try {
      await this.routeApi(req, res, pathname, urlObj);
    } catch (err) {
      sendJson(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    return true;
  }

  private async handleAuthRoute(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
  ): Promise<void> {
    if (pathname === "/auth/webui-logout" && req.method === "POST") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": "botagy_ui_sess=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0",
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    if (pathname === "/auth/webui-ticket" && req.method === "POST") {
      if (!this.isRequestAuthenticated(req)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized ticket mint request" });
        return;
      }
      const ticket = this.mintOneTimeLoginTicket();
      sendJson(res, 200, { ok: true, ticket });
      return;
    }

    if (pathname === "/auth/webui-login" && req.method === "POST") {
      const now = Date.now();
      while (
        this.failedLoginTimestamps.length > 0 &&
        now - this.failedLoginTimestamps[0]! > 60_000
      ) {
        this.failedLoginTimestamps.shift();
      }
      if (this.failedLoginTimestamps.length >= 8) {
        sendJson(res, 429, {
          ok: false,
          error: "口令尝试过于频繁，请等待 1 分钟后再试（或运行 scripts/open-webui.ps1 一键打开）",
        });
        return;
      }

      let body: Record<string, unknown> = {};
      try {
        const chunks: Buffer[] = [];
        for await (const c of req) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(String(c)));
          if (chunks.reduce((n, b) => n + b.length, 0) > 8192) break;
        }
        const raw = Buffer.concat(chunks).toString("utf8").trim();
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        sendJson(res, 400, { ok: false, error: "无效的登录请求格式" });
        return;
      }

      const provided = String(body.password ?? body.passcode ?? "").trim();
      if (!provided || !this.constantTimeEquals(provided, this.getEffectiveAccessPasscode())) {
        this.failedLoginTimestamps.push(now);
        sendJson(res, 401, {
          ok: false,
          error:
            "访问口令不正确（口令保存在本机 data/state/webui_access.key，也可直接运行 scripts/open-webui.ps1 免输登录）",
        });
        return;
      }

      this.failedLoginTimestamps.length = 0;
      const sessVal = this.computeExpectedSessionCookie();
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Set-Cookie": `botagy_ui_sess=${sessVal}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
      });
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    sendJson(res, 405, { ok: false, error: "Method not allowed" });
  }

  private renderLoginGateHtml(): string {
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>qq-cortex 本地控制台登录</title>
  <style>
    :root { color-scheme: dark light; }
    body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background: #0f141c; color: #e6edf3; }
    .card { width: min(400px, 90vw); background: #161d27; border: 1px solid #2a3545; border-radius: 14px; padding: 28px 26px; box-shadow: 0 16px 40px rgba(0,0,0,0.35); }
    h1 { margin: 0 0 8px; font-size: 19px; font-weight: 600; }
    p { margin: 0 0 18px; font-size: 13px; line-height: 1.55; color: #94a3b8; }
    code { background: #0d1219; padding: 2px 6px; border-radius: 5px; font-size: 12px; color: #7dd3fc; }
    input { box-sizing: border-box; width: 100%; padding: 10px 12px; border-radius: 8px; border: 1px solid #334155; background: #0d1219; color: #f8fafc; font-size: 14px; outline: none; }
    input:focus { border-color: #38bdf8; }
    button { margin-top: 14px; width: 100%; padding: 10px 14px; border: 0; border-radius: 8px; background: #0284c7; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
    button:hover { background: #0369a1; }
    button:disabled { opacity: 0.6; cursor: default; }
    .err { margin-top: 12px; min-height: 18px; font-size: 12.5px; color: #f87171; line-height: 1.45; }
  </style>
</head>
<body>
  <div class="card">
    <h1>qq-cortex 本地管理台</h1>
    <p>请输入本机访问口令（默认保存在 <code>data/state/webui_access.key</code>，或直接运行 <code>scripts\\open-webui.ps1</code> 一键免输进入）。</p>
    <form id="loginForm">
      <input id="pwdInput" type="password" autocomplete="current-password" placeholder="输入 WebUI 访问口令" autofocus />
      <button id="btnSubmit" type="submit">进入控制台</button>
      <div id="errMsg" class="err"></div>
    </form>
  </div>
  <script src="/ui/login.js"></script>
</body>
</html>`;
  }

  private serveStaticUi(
    req: http.IncomingMessage,
    urlObj: URL,
    pathname: string,
    res: http.ServerResponse,
  ): void {
    if (pathname === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (pathname === "/" || pathname === "/dashboard") {
      const ticket = String(urlObj.searchParams.get("ticket") ?? "").trim();
      if (ticket && this.consumeOneTimeLoginTicket(ticket)) {
        const sessVal = this.computeExpectedSessionCookie();
        res.writeHead(302, {
          Location: pathname,
          "Cache-Control": "no-store",
          "Set-Cookie": `botagy_ui_sess=${sessVal}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
        });
        res.end();
        return;
      }

      if (!this.isRequestAuthenticated(req)) {
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Frame-Options": "DENY",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy":
            "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
        });
        res.end(this.renderLoginGateHtml());
        return;
      }

      const htmlPath = path.join(UI_STATIC_DIR, "index.html");
      const rawHtml = fs.readFileSync(htmlPath, "utf8");
      const injected = rawHtml.replace("__BOTAGY_CSRF_TOKEN__", this.csrfToken);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Frame-Options": "DENY",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; img-src 'self' data: https://q1.qlogo.cn https://p.qlogo.cn https://y.gtimg.cn; media-src 'self' https://*.qqmusic.qq.com https://*.stream.qqmusic.qq.com; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'",
      });
      res.end(injected);
      return;
    }

    const rel = pathname.slice("/ui/".length);
    if (rel !== "app.css" && rel !== "app.js" && rel !== "login.js") {
      sendJson(res, 404, { ok: false, error: "Asset not found" });
      return;
    }

    const assetPath = path.join(UI_STATIC_DIR, rel);
    if (!fs.existsSync(assetPath)) {
      sendJson(res, 404, { ok: false, error: "Missing UI asset" });
      return;
    }
    const contentType =
      rel === "app.css"
        ? "text/css; charset=utf-8"
        : "application/javascript; charset=utf-8";
    res.writeHead(200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(fs.readFileSync(assetPath));
  }

  private async checkExternalHealth(url: string): Promise<{ ok: boolean; detail?: Record<string, unknown> }> {
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (!resp.ok) return { ok: false };
      const data = (await resp.json()) as Record<string, unknown>;
      return { ok: true, detail: data };
    } catch {
      return { ok: false };
    }
  }

  private countMemoryFiles(): Record<string, number> {
    const counts: Record<string, number> = {
      groups: 0,
      jargons: 0,
      people: 0,
      private: 0,
      review_pending: 0,
      surfing: 0,
      diary: 0,
    };
    const safeCount = (sub: string, filterFn?: (name: string) => boolean): number => {
      const dir = path.join(this.memoryRoot, sub);
      if (!fs.existsSync(dir)) return 0;
      let total = 0;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isFile() && ent.name.endsWith(".md")) {
          if (!filterFn || filterFn(ent.name)) total += 1;
        } else if (ent.isDirectory()) {
          total += safeCount(`${sub}/${ent.name}`, filterFn);
        }
      }
      return total;
    };
    counts.groups = safeCount("public/groups", (n) => !n.startsWith("jargons_"));
    counts.jargons = safeCount("public/groups", (n) => n.startsWith("jargons_"));
    counts.people = safeCount("public/people");
    counts.surfing = safeCount("public/surfing");
    counts.diary = safeCount("public/diary");
    counts.private = safeCount("private");
    counts.review_pending = safeCount("review_pending");
    return counts;
  }

  private canTriggerRestart(): boolean {
    if (typeof this.restartHandler !== "function") return false;
    const perm = (process as unknown as { permission?: { has?: (scope: string) => boolean } }).permission;
    if (typeof perm?.has === "function" && !perm.has("child")) {
      return false;
    }
    return true;
  }

  private collectInFlightWork(): InFlightWorkSummary {
    const extra = this.getInFlightExtra?.() ?? { heavyTasks: 0, browserGameActive: false };
    const codexStats = this.driver.tasks?.pool.stats();
    const codexTasks = codexStats
      ? Number(codexStats.pending ?? 0) +
        Number(codexStats.running ?? 0) +
        Number(codexStats.delivering ?? 0)
      : 0;
    return {
      pendingScopes: this.turnQueue?.pendingScopeCount ?? 0,
      activeScopes: this.turnQueue?.activeScopeCount ?? 0,
      pendingCallbacks: this.turnQueue?.pendingCallbackCount ?? 0,
      heavyTasks: extra.heavyTasks,
      browserGameActive: extra.browserGameActive,
      codexTasks,
    };
  }

  // 运行中的驱动在启动时确定。保存设置后，配置与实际运行的后端可能暂时不同。
  private backendInfo(cfg: AppConfig) {
    const backend = this.driver.backend ?? "agy";
    const configuredBackend = cfg.models.backend;
    const codexBin = backend === "codex" ? this.driver.codexBin : undefined;
    return {
      backend,
      configuredBackend,
      codexBin,
      restartRequired: backend !== configuredBackend || (codexBin != null && codexBin !== cfg.codex.bin),
    };
  }

  private modelStatus(cfg: AppConfig, quota = this.driver.getCurrentQuota()) {
    const info = this.backendInfo(cfg);
    const isCodex = info.backend === "codex";
    return {
      ...info,
      activeChatModel: this.driver.targetChatModel || (isCodex
        ? cfg.codex.model || "CLI 默认模型"
        : quota?.activeChatModel || cfg.models.primary_model),
      quota: isCodex ? null : quota,
      codexStatus: isCodex ? this.driver.getCodexStatus?.() ?? null : null,
    };
  }

  saveConfigAtomically(nextToml: string): { ok: boolean; version: number; error?: string } {
    const cfgPath = this.configMgr.writableConfigPath;
    const existedBefore = fs.existsSync(cfgPath);
    const prevRaw = existedBefore ? fs.readFileSync(cfgPath, "utf8") : null;
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    const tmpPath = `${cfgPath}.webui.tmp`;
    fs.writeFileSync(tmpPath, nextToml, "utf8");
    fs.renameSync(tmpPath, cfgPath);

    const res = this.configMgr.reloadNow();
    if (!res.ok) {
      // 校验未通过立即原子回滚磁盘文件（若原本只有 *.example.toml，则清理新建失败的本地文件）
      if (existedBefore && prevRaw !== null) {
        const rbTmp = `${cfgPath}.rollback.tmp`;
        fs.writeFileSync(rbTmp, prevRaw, "utf8");
        fs.renameSync(rbTmp, cfgPath);
      } else {
        fs.rmSync(cfgPath, { force: true });
      }
      return { ok: false, version: res.version, error: res.error };
    }
    if (!this.configMgr.snapshot.config.storage?.webui_preserve_recalled_messages) {
      this.db.purgePreservedWebUiRecalledPayloads();
    }
    const { restartRequired } = this.backendInfo(this.configMgr.snapshot.config);
    this.activityBus.push({
      kind: "config",
      summary: `WebUI 已保存配置 (v${res.version})${restartRequired ? "，后端变更待重启生效" : ""}`,
    });
    return { ok: true, version: res.version };
  }

  private enrichChatMessageRow(
    scopeKey: string,
    row: Record<string, unknown>,
    byPlatformId: Map<string, Record<string, unknown>>,
    preserveRecalled = false,
  ): Record<string, unknown> {
    const isRecalled = Number(row.is_recalled) !== 0;
    const webuiRendered = preserveRecalled ? String(row.webui_rendered_text ?? "") : "";
    const webuiMediaJson = preserveRecalled ? String(row.webui_media_json ?? "") : "";
    const hasPreservedRecall = Boolean(
      preserveRecalled &&
        isRecalled &&
        (webuiRendered || (webuiMediaJson && webuiMediaJson !== "[]")),
    );
    let cleanText = webuiRendered || String(row.rendered_text ?? "");
    const effectiveMediaJson =
      isRecalled && webuiMediaJson && webuiMediaJson !== "[]"
        ? webuiMediaJson
        : String(row.media_json ?? "[]");
    let quote: { msgId: string; senderName: string; snippet: string } | undefined;
    let musicCard:
      | {
          title: string;
          content: string;
          image: string;
          url: string;
          audio?: string;
          mid?: string;
        }
      | undefined;
    let shareCard: { title: string; url: string } | undefined;
    const media: Array<{
      kind: "image" | "sticker" | "drawing" | "voice" | "video";
      id: string;
      url: string;
      label?: string;
      tags?: string;
      provider?: string;
      prompt?: string;
    }> = [];

    let rawTokens: string[] = [];
    try {
      const parsed = JSON.parse(effectiveMediaJson);
      if (Array.isArray(parsed)) {
        rawTokens = parsed.map((x) => String(x ?? "").trim()).filter(Boolean);
      }
    } catch {
      rawTokens = [];
    }

    for (const tok of rawTokens) {
      if (tok.startsWith("reply:")) {
        const quoteId = tok.slice("reply:".length).trim();
        if (quoteId) {
          const target =
            byPlatformId.get(quoteId) ??
            (this.db.getMessageByPlatformId(scopeKey, quoteId, {
              includeRecalledForWebUi: preserveRecalled,
            }) as unknown as Record<string, unknown> | undefined);
          const targetRecalled = Number(target?.is_recalled) !== 0;
          const targetText =
            preserveRecalled && target?.webui_rendered_text
              ? String(target.webui_rendered_text)
              : String(target?.rendered_text ?? "");
          const rawSnippet = targetText
            .replace(/^\[(?:引用|回复)[^\]]+\]\s*/, "")
            .replace(/\s+/g, " ")
            .slice(0, 90);
          quote = {
            msgId: quoteId,
            senderName: String(target?.sender_name ?? target?.sender_id ?? "引用消息"),
            snippet:
              preserveRecalled && targetRecalled && rawSnippet && rawSnippet !== "[消息已撤回]"
                ? `[已撤回] ${rawSnippet}`
                : rawSnippet,
          };
        }
        continue;
      }

      if (tok.startsWith("music:")) {
        try {
          const jsonStr = Buffer.from(tok.slice("music:".length), "base64url").toString("utf8");
          const obj = JSON.parse(jsonStr) as Record<string, unknown>;
          const url = String(obj.url ?? "").trim();
          if (/^https?:\/\//i.test(url)) {
            const rawImg = String(obj.image ?? "").trim();
            const rawAudio = String(obj.audio ?? "").trim();
            musicCard = {
              title: String(obj.title ?? "QQ音乐"),
              content: String(obj.content ?? ""),
              image: /^https?:\/\//i.test(rawImg) ? rawImg : "",
              url,
              audio: /^https?:\/\//i.test(rawAudio) ? rawAudio : "",
              mid: String(obj.mid ?? ""),
            };
          }
        } catch {
          /* ignore malformed music token */
        }
        continue;
      }

      if (/^[a-f0-9]{32}$/i.test(tok)) {
        const md5 = tok.toLowerCase();
        const stk = this.db.getStickerByMd5(md5);
        media.push({
          kind: "sticker",
          id: md5,
          url: `/api/webui/stickers/image/${md5}`,
          tags: [stk?.emotion_tags, stk?.content_tags].filter(Boolean).join(" · "),
        });
        continue;
      }

      if (tok.startsWith("gen_")) {
        const gen = this.db.getGeneratedImageById(tok);
        const isScript = gen?.provider === "script_sandbox";
        const isBrowserGame = gen?.provider === "browser_game";
        media.push({
          kind: "drawing",
          id: tok,
          url: `/api/webui/drawings/image/${encodeURIComponent(tok)}`,
          provider: gen?.provider ?? "",
          prompt: gen?.prompt ?? "",
          label: isBrowserGame ? "🎮 网页实况图" : isScript ? "📊 脚本生成图" : "🎨 AI 绘画",
        });
        continue;
      }

      if (/^(?:img|stk|voc|vid|avt)_[a-zA-Z0-9_-]+$/.test(tok)) {
        const item = this.db.getMediaItem(tok, scopeKey, {
          includeRecalledForWebUi: preserveRecalled,
        });
        const itemKind = item?.kind;
        const kind: "image" | "sticker" | "voice" | "video" =
          itemKind && itemKind !== "file"
            ? itemKind
            : tok.startsWith("stk_")
              ? "sticker"
              : tok.startsWith("voc_")
                ? "voice"
                : tok.startsWith("vid_")
                  ? "video"
                  : "image";
        const escapedTok = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const tagMatch = cleanText.match(
          new RegExp(`\\[(?:图片|表情包|动画表情|商城表情|语音|短视频)\\(id=${escapedTok}(?:[，,]\\s*([^\\])]*)?)?\\)\\]`),
        );
        media.push({
          kind,
          id: tok,
          url: `/api/webui/chats/media?scope=${encodeURIComponent(scopeKey)}&id=${encodeURIComponent(tok)}`,
          tags: tagMatch?.[1]?.trim() || "",
        });
        cleanText = cleanText.replace(
          new RegExp(`\\[(?:图片|表情包|动画表情|商城表情|语音|短视频)\\(id=${escapedTok}[^\\]]*\\)\\]`, "g"),
          "",
        );
      }
    }

    // 解析入站消息头部的引用前缀：[引用 昵称 (msg_id=xxx): "..."] 或 [回复机器人 (msg_id=xxx): "..."]
    if (!quote) {
      const qMatch = cleanText.match(
        /^\[(?:引用\s+([^\](]+?)|回复([^\](]+?))\s*\(msg_id=([^)]+)\)(?::\s*"([\s\S]*?)")?\]\s*/,
      );
      if (qMatch) {
        quote = {
          msgId: (qMatch[3] ?? "").trim(),
          senderName: (qMatch[1] ?? qMatch[2] ?? "引用消息").trim(),
          snippet: (qMatch[4] ?? "").trim(),
        };
        cleanText = cleanText.slice(qMatch[0].length);
      } else {
        const qSimple = cleanText.match(/^\[引用消息\s*\(msg_id=([^)]+)\)\]\s*/);
        if (qSimple) {
          quote = {
            msgId: (qSimple[1] ?? "").trim(),
            senderName: "引用消息",
            snippet: "",
          };
          cleanText = cleanText.slice(qSimple[0].length);
        }
      }
    }

    // 清理已可视化渲染的出站占位标签（保留附带配文）
    if (media.some((m) => m.kind === "sticker") && Number(row.is_self) === 1) {
      cleanText = cleanText.replace(/^\[发出表情包\([\s\S]*\)\]$/, "");
    }
    if (media.some((m) => m.kind === "drawing")) {
      cleanText = cleanText.replace(/\s*\[发出(?:AI绘画|脚本生成图|网页实况图)\([^)]+\):[\s\S]*\]$/, "");
    }
    cleanText = cleanText
      .replace(
        /\[私聊文件\(id=fil_[a-zA-Z0-9_-]+,\s*文件名="([^"]+)",\s*大小=([^，\]]+)(?:，[^\]]*)?\)\]/g,
        '[📁 私聊文件: "$1" ($2)]',
      )
      .replace(
        /^\[发出私聊文件:\s*"([^"]+)"\s*\(([^)]+)\)\]$/,
        '[📤 发出私聊文件: "$1" ($2)]',
      );

    // 兼容历史与新版出站 QQ 音乐卡片
    if (!musicCard) {
      const mCard = cleanText.match(
        /^\[发出QQ音乐卡片:\s*《([^》]+)》(?:\s*-\s*([^\n(]+?))?\s*\((https?:\/\/[^)\s]+)\)\]$/,
      );
      if (mCard && /^https?:\/\//i.test(mCard[3] ?? "")) {
        musicCard = {
          title: (mCard[1] ?? "").trim(),
          content: (mCard[2] ?? "").trim(),
          image: "",
          url: (mCard[3] ?? "").trim(),
        };
      }
    }
    if (musicCard) {
      cleanText = cleanText.replace(/^\[发出QQ音乐卡片:[\s\S]*\]$/, "");
    }

    // 解析入站分享卡片：[分享卡片: 标题 - 描述 (https://...)]
    const sCard = cleanText.match(/\[分享卡片:\s*([\s\S]+?)\s*\((https?:\/\/[^)\s]+)\)\]/);
    if (sCard && /^https?:\/\//i.test(sCard[2] ?? "")) {
      shareCard = {
        title: (sCard[1] ?? "").trim(),
        url: (sCard[2] ?? "").trim(),
      };
      cleanText = cleanText.replace(sCard[0], "").trim();
    }

    cleanText = cleanText
      .replace(/(?:data:[\w.+/-]+(?:;[\w=-]+)*;base64,|base64:\/\/)[^\s]+/gi, "[内联媒体数据已折叠]")
      .replace(/(?:https?:)?\/\/[^\s<>"')\]]+/gi, (u) =>
        /[?&](?:rkey|auth_token|access_token|skey)=/i.test(u) ? "[临时签名媒体链接已脱敏]" : u,
      )
      .trim();
    if (cleanText === "[空消息]" && (media.length > 0 || musicCard || shareCard)) {
      cleanText = "";
    }

    return {
      ...row,
      rendered_text: isRecalled && webuiRendered ? webuiRendered : row.rendered_text,
      webui_preserved_recall: hasPreservedRecall,
      ui: {
        cleanText,
        ...(quote ? { quote } : {}),
        media,
        ...(musicCard ? { musicCard } : {}),
        ...(shareCard ? { shareCard } : {}),
      },
    };
  }

  private async routeApi(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    pathname: string,
    urlObj: URL,
  ): Promise<void> {
    const method = req.method ?? "GET";
    const snap = this.configMgr.snapshot;
    const cfg = snap.config;

    if (method === "GET" && pathname === "/api/webui/codex/models") {
      if (this.driver.backend !== "codex" || !this.driver.listCodexModels) {
        sendJson(res, 503, {ok:false, error:"请先切换到 Codex 后端并重启守护进程，再刷新列表。"});
        return;
      }
      try {
        const models = await this.driver.listCodexModels(urlObj.searchParams.get("refresh") === "1");
        sendJson(res, 200, {ok:true, models});
      } catch {
        sendJson(res, 503, {ok:false, error:"请检查机器人专用的 ChatGPT 登录和 Codex 连接后重试。"});
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 0. 实时 SSE 日志与推理思考流
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/webui/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      });
      const initEvents = this.activityBus.getRecent(100);
      res.write(`event: history\ndata: ${JSON.stringify(initEvents)}\n\n`);
      this.sseClients.add(res);
      const hb = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          clearInterval(hb);
          this.sseClients.delete(res);
        }
      }, 20_000);
      req.on("close", () => {
        clearInterval(hb);
        this.sseClients.delete(res);
      });
      return;
    }

    // -----------------------------------------------------------------------
    // 1. 总览大盘 & 快捷开关
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/webui/overview") {
      const bridgeUrl = cfg.grok_sync.bridge_health_url.trim();
      const grokMode = !cfg.grok_sync.enabled
        ? "disabled"
        : bridgeUrl
          ? "bridge"
          : cfg.grok_sync.local_brief_fallback_enabled
            ? "local_cli"
            : "disabled";
      const [gateHealth, grokHealth] = await Promise.all([
        this.checkExternalHealth(`${cfg.gate.llama_url}/health`),
        cfg.grok_sync.enabled && bridgeUrl
          ? this.checkExternalHealth(bridgeUrl)
          : Promise.resolve({ ok: false, detail: undefined }),
      ]);

      const now = Date.now();
      const totalMsgs = Number(
        (this.db.db.prepare(`SELECT COUNT(*) AS c FROM messages`).get() as { c: number })?.c ?? 0,
      );
      const msgs24h = Number(
        (
          this.db.db
            .prepare(`SELECT COUNT(*) AS c FROM messages WHERE ts_ms >= ?`)
            .get(now - 86_400_000) as { c: number }
        )?.c ?? 0,
      );
      const selfSent24h = Number(
        (
          this.db.db
            .prepare(`SELECT COUNT(*) AS c FROM messages WHERE is_self = 1 AND ts_ms >= ?`)
            .get(now - 86_400_000) as { c: number }
        )?.c ?? 0,
      );
      const stickerTotal = Number(
        (this.db.db.prepare(`SELECT COUNT(*) AS c FROM stickers`).get() as { c: number })?.c ?? 0,
      );
      const stickerNsfw = Number(
        (
          this.db.db.prepare(`SELECT COUNT(*) AS c FROM stickers WHERE is_nsfw != 0`).get() as {
            c: number;
          }
        )?.c ?? 0,
      );
      const sessions = this.db.listAllScopeSessions();
      const alarms = this.db.listPendingAlarms();
      const inFlightWork = this.collectInFlightWork();

      sendJson(res, 200, {
        ok: true,
        instanceId: this.instanceId,
        canRestart: this.canTriggerRestart(),
        restarting: this.restartRequested,
        inFlightWork,
        bot: cfg.bot,
        uptimeSec: Math.floor((now - this.startedAtMs) / 1000),
        configVersion: snap.version,
        personaHash: snap.personaHash,
        outboundEnabled: cfg.network.outbound_enabled,
        quotaResetWatchEnabled: cfg.grok_sync.quota_reset_watch_enabled,
        quotaResetWatchIntervalMin: cfg.grok_sync.quota_reset_watch_interval_min,
        services: {
          daemon: true,
          snowlumaWs: this.onebot.isConnected,
          gate4b: gateHealth.ok,
          grokMode,
          grokBriefTime: cfg.grok_sync.local_brief_fallback_time,
          grokBridge: grokMode === "local_cli" ? true : grokHealth.ok,
          grokPublicUrl: grokHealth.detail?.public_url
            ? `${String(grokHealth.detail.public_url)}/mcp`
            : "",
          quotaWatch: this.grokSync.getQuotaWatchStatus(),
        },
        ...this.modelStatus(cfg),
        stats: {
          totalMsgs,
          msgs24h,
          selfSent24h,
          activeSessions: sessions.filter((s) => Boolean(s.conversation_id)).length,
          stickerTotal,
          stickerSafe: stickerTotal - stickerNsfw,
          stickerNsfw,
          pendingAlarms: alarms.length,
          memoryCounts: this.countMemoryFiles(),
        },
        queue: {
          pendingScopes: this.turnQueue.pendingScopeCount,
          activeScopes: this.turnQueue.activeScopeCount,
          pendingCallbacks: this.turnQueue.pendingCallbackCount,
          tasks: this.driver.tasks?.pool.stats(),
        },
        attention: this.turnQueue.getAttentionSnapshot(now),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/actions/poll-quota") {
      const q = await this.driver.pollQuota();
      sendJson(res, 200, { ok: true, ...this.modelStatus(this.configMgr.snapshot.config, q) });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/actions/toggle-outbound") {
      const body = await readBodyJson(req);
      const enabled = Boolean(body.enabled);
      const nextCfg: AppConfig = structuredClone(cfg);
      nextCfg.network.outbound_enabled = enabled;
      const tomlStr = CONFIG_HEADER + stringifyToml(nextCfg);
      const saved = this.saveConfigAtomically(tomlStr);
      if (!saved.ok) {
        sendJson(res, 400, { ok: false, error: saved.error });
        return;
      }
      sendJson(res, 200, { ok: true, outboundEnabled: enabled, version: saved.version });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/actions/toggle-quota-reset-watch") {
      const body = await readBodyJson(req);
      const nextCfg: AppConfig = structuredClone(cfg);
      if (typeof body.enabled === "boolean") {
        nextCfg.grok_sync.quota_reset_watch_enabled = body.enabled;
      }
      if (typeof body.dmOwner === "boolean") {
        nextCfg.grok_sync.quota_reset_dm_owner = body.dmOwner;
      }
      if (typeof body.groupId === "string") {
        const gid = body.groupId.trim();
        if (!/^[1-9]\d{4,19}$/.test(gid)) {
          sendJson(res, 400, { ok: false, error: "无效的群号参数 groupId" });
          return;
        }
        const cur = new Set(nextCfg.grok_sync.quota_reset_broadcast_groups ?? []);
        if (body.groupEnabled) cur.add(gid);
        else cur.delete(gid);
        nextCfg.grok_sync.quota_reset_broadcast_groups = [...cur].sort();
      }
      const tomlStr = CONFIG_HEADER + stringifyToml(nextCfg);
      const saved = this.saveConfigAtomically(tomlStr);
      if (!saved.ok) {
        sendJson(res, 400, { ok: false, error: saved.error });
        return;
      }
      this.grokSync.ensureTimersRunning();
      const summaryMsg =
        typeof body.groupId === "string"
          ? `WebUI 已${body.groupEnabled ? "开启" : "关闭"}群 ${body.groupId.trim()} 的额度重置播报`
          : typeof body.dmOwner === "boolean" && body.enabled === undefined
            ? `WebUI 已${body.dmOwner ? "开启" : "关闭"}额度重置私聊通知主人`
            : nextCfg.grok_sync.quota_reset_watch_enabled
              ? `WebUI 已开启反重力 / GPT 额度重置后台盯梢（每 ${nextCfg.grok_sync.quota_reset_watch_interval_min} 分钟巡检）`
              : "WebUI 已暂停反重力 / GPT 额度重置后台盯梢";
      this.activityBus.push({
        kind: "config",
        summary: summaryMsg,
      });
      sendJson(res, 200, {
        ok: true,
        quotaResetWatchEnabled: nextCfg.grok_sync.quota_reset_watch_enabled,
        quotaWatch: this.grokSync.getQuotaWatchStatus(),
        version: saved.version,
      });
      return;
    }

    // -----------------------------------------------------------------------
    // 2. 聊天会话、上下文与思考过程
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/webui/chats") {
      const forceRefresh = urlObj.searchParams.get("refresh") === "1";
      const liveGroupMap = await this.onebot.getGroupNameMap(forceRefresh);

      const msgStats = this.db.db
        .prepare(
          `SELECT scope_key, COUNT(*) AS msg_count, SUM(CASE WHEN is_self = 1 THEN 1 ELSE 0 END) AS self_count, MAX(ts_ms) AS last_ts FROM messages GROUP BY scope_key`,
        )
        .all() as Array<{ scope_key: string; msg_count: number; self_count: number; last_ts: number }>;

      const sessions = new Map<string, ScopeSessionRow>();
      for (const s of this.db.listAllScopeSessions()) {
        sessions.set(s.scope_key, s);
      }

      const allScopes = new Set<string>();
      for (const r of msgStats) allScopes.add(r.scope_key);
      for (const s of sessions.keys()) allScopes.add(s);
      for (const gid of liveGroupMap.keys()) allScopes.add(`group:${gid}`);
      for (const gid of Object.keys(cfg.gate.group_thresholds)) allScopes.add(`group:${gid}`);
      for (const gid of cfg.gate.at_only_groups) allScopes.add(`group:${gid}`);
      for (const gid of cfg.gate.silent_groups) allScopes.add(`group:${gid}`);
      for (const gid of cfg.gate.blocked_groups) allScopes.add(`group:${gid}`);
      allScopes.add(`private:${cfg.bot.owner_qq}`);

      const preserveRecalled = Boolean(cfg.storage?.webui_preserve_recalled_messages);
      const latestAnyStmt = preserveRecalled
        ? this.db.db.prepare(
            `SELECT sender_name, rendered_text, webui_rendered_text, is_recalled
             FROM messages
             WHERE scope_key = ?
             ORDER BY ts_ms DESC, id DESC
             LIMIT 1`,
          )
        : null;
      const statMap = new Map(msgStats.map((r) => [r.scope_key, r]));
      const items = [...allScopes].map((scopeKey) => {
        const isGroup = scopeKey.startsWith("group:");
        const id = isGroup ? scopeKey.slice(6) : scopeKey.slice(8);
        let title = scopeKey;
        if (isGroup) {
          const liveName = liveGroupMap.get(id);
          if (liveName) {
            title = `${liveName} (群号: ${id})`;
          } else {
            const h = readFirstMarkdownHeading(
              path.join(this.memoryRoot, "public", "groups", `${id}.md`),
            );
            title = h ? h.replace(/^群聊近期记忆：?/, "").trim() : `QQ群 ${id}`;
          }
        } else {
          const h = readFirstMarkdownHeading(
            path.join(this.memoryRoot, "public", "people", `${id}.md`),
          );
          title =
            id === cfg.bot.owner_qq
              ? `主人私聊 (${id})`
              : h
                ? `私聊 ${h}`
                : `私聊 ${id}`;
        }

        const st = statMap.get(scopeKey);
        const sess = sessions.get(scopeKey);
        let lastPreview = "暂无聊天记录";
        if (latestAnyStmt) {
          const latestRow = latestAnyStmt.get(scopeKey) as
            | {
                sender_name?: string;
                rendered_text?: string;
                webui_rendered_text?: string;
                is_recalled?: number;
              }
            | undefined;
          if (latestRow) {
            const isRec = Number(latestRow.is_recalled) !== 0;
            const body = isRec
              ? String(latestRow.webui_rendered_text || latestRow.rendered_text || "")
              : String(latestRow.rendered_text || "");
            lastPreview = `${latestRow.sender_name || ""}: ${isRec ? "[已撤回] " : ""}${body.slice(0, isRec ? 44 : 50)}`;
          }
        } else {
          const lastMsg = this.db.getRecentMessages(scopeKey, 1)[0];
          if (lastMsg) {
            lastPreview = `${lastMsg.sender_name}: ${lastMsg.rendered_text.slice(0, 50)}`;
          }
        }

        let groupPolicy = "private";
        let threshold = 0;
        let nsfwBlocked = false;
        if (isGroup) {
          threshold = cfg.gate.group_thresholds[id] ?? cfg.gate.default_threshold;
          nsfwBlocked = cfg.gate.nsfw_sticker_blocked_groups.includes(id);
          if (cfg.gate.blocked_groups.includes(id)) groupPolicy = "blocked";
          else if (cfg.gate.silent_groups.includes(id)) groupPolicy = "silent";
          else if (cfg.gate.at_only_groups.includes(id)) groupPolicy = "at_only";
          else groupPolicy = "active";
        }

        const hotStatus = isGroup ? this.turnQueue.getScopeHotStatus(scopeKey) : null;

        return {
          scopeKey,
          isGroup,
          targetId: id,
          title,
          msgCount: Number(st?.msg_count ?? 0),
          selfMsgCount: Number(st?.self_count ?? 0),
          lastTsMs: Number(st?.last_ts ?? sess?.last_active_ms ?? 0),
          lastPreview,
          groupPolicy,
          threshold,
          nsfwBlocked,
          hotStatus,
          session: sess ?? null,
        };
      });

      items.sort((a, b) => b.lastTsMs - a.lastTsMs || b.msgCount - a.msgCount);
      sendJson(res, 200, {
        ok: true,
        contextTokenThreshold: cfg.sleep.context_token_threshold,
        chats: items,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/webui/reviews") {
      const param = (key: string) => urlObj.searchParams.get(key)?.trim() || undefined;
      const result = this.db.reviews.list({
        scope: param("scope"), status: param("status"), q: param("q"),
        msgId: param("msgId"), turnId: param("turnId"),
        tier: param("tier") ? Number(param("tier")) : undefined,
        limit: Number(param("limit") ?? 20), offset: Number(param("offset") ?? 0),
        preserveRecalledForWebUi: Boolean(cfg.storage?.webui_preserve_recalled_messages),
      });
      sendJson(res, 200, { ok: true, ...result });
      return;
    }

    if (method === "GET" && pathname === "/api/webui/chats/media") {
      const scopeKey = String(urlObj.searchParams.get("scope") ?? "").trim();
      const mediaId = String(urlObj.searchParams.get("id") ?? "").trim();
      if (
        (!scopeKey.startsWith("group:") && !scopeKey.startsWith("private:")) ||
        !/^[a-zA-Z0-9_-]{3,80}$/.test(mediaId)
      ) {
        res.writeHead(400);
        res.end();
        return;
      }

      const preserveRecalled = Boolean(cfg.storage?.webui_preserve_recalled_messages);
      const item = this.db.getMediaItem(mediaId, scopeKey, {
        includeRecalledForWebUi: preserveRecalled,
      });
      if (!item) {
        res.writeHead(404);
        res.end();
        return;
      }

      const mediaCacheRoot = path.join(this.rootDir, "agent-home", "media_cache");
      const allowedRoots = [mediaCacheRoot, this.stickersDir];
      const verifyInsideAllowed = (candidatePath: string): string | null => {
        if (!candidatePath || !fs.existsSync(candidatePath)) return null;
        try {
          const realTarget = fs.realpathSync(candidatePath);
          const st = fs.statSync(realTarget);
          if (!st.isFile() || st.size <= 0) return null;
          for (const root of allowedRoots) {
            const realRoot = fs.existsSync(root) ? fs.realpathSync(root) : path.resolve(root);
            const rel = path.relative(realRoot, realTarget);
            if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
              return realTarget;
            }
          }
        } catch {
          return null;
        }
        return null;
      };

      let resolvedFile = verifyInsideAllowed(item.local_path);
      if (!resolvedFile && item.md5) {
        const stk = this.db.getStickerByMd5(item.md5);
        if (stk) {
          resolvedFile = verifyInsideAllowed(stk.file_path);
        }
      }
      if (!resolvedFile && this.mediaResolver) {
        const mat = await this.mediaResolver.materializeMedia(mediaId, scopeKey, {
          includeRecalledForWebUi: preserveRecalled,
        });
        if (mat.ok && mat.localPath) {
          resolvedFile = verifyInsideAllowed(mat.localPath);
        }
      }

      if (!resolvedFile) {
        res.writeHead(404);
        res.end();
        return;
      }

      const ext = path.extname(resolvedFile);
      res.writeHead(200, {
        "Content-Type": guessImageMime(ext),
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(fs.readFileSync(resolvedFile));
      return;
    }

    if (method === "GET" && pathname === "/api/webui/chats/messages") {
      const scopeKey = String(urlObj.searchParams.get("scope") ?? "").trim();
      const limit = Math.min(300, Math.max(10, Number(urlObj.searchParams.get("limit") ?? 120)));
      const beforeId = Number(urlObj.searchParams.get("beforeId") ?? 0);
      const selfOnly = urlObj.searchParams.get("selfOnly") === "1";
      const searchQuery = String(urlObj.searchParams.get("q") ?? "").trim().slice(0, 120);
      if (!scopeKey) {
        sendJson(res, 400, { ok: false, error: "缺少 scope 参数" });
        return;
      }

      this.db.maybePruneExpiredMessages(cfg.storage?.message_retention_days ?? 0);
      const preserveRecalled = Boolean(cfg.storage?.webui_preserve_recalled_messages);

      let rows: Array<Record<string, unknown>>;
      let hasMore = false;
      let oldestId = 0;

      if (searchQuery) {
        const searched = this.db.searchScopeMessagesBounded({
          scopeKey,
          query: searchQuery,
          beforeId: Number.isInteger(beforeId) && beforeId > 0 ? beforeId : 0,
          selfOnly,
          limit,
          includeWebUiRecalled: preserveRecalled,
        });
        rows = searched.rows;
        hasMore = searched.hasMore;
        oldestId =
          searched.nextBeforeId ||
          (rows.length > 0 ? Number(rows[0]!.id ?? 0) : 0);
      } else {
        const clauses = ["scope_key = ?"];
        const params: Array<string | number> = [scopeKey];
        if (selfOnly) {
          clauses.push("is_self = 1");
        }
        if (Number.isInteger(beforeId) && beforeId > 0) {
          clauses.push("id < ?");
          params.push(beforeId);
        }
        params.push(limit + 1);

        const fetched = this.db.db
          .prepare(
            `SELECT * FROM messages WHERE ${clauses.join(" AND ")} ORDER BY id DESC LIMIT ?`,
          )
          .all(...params) as Array<Record<string, unknown>>;
        hasMore = fetched.length > limit;
        rows = (hasMore ? fetched.slice(0, limit) : fetched).reverse();
        oldestId = rows.length > 0 ? Number(rows[0]!.id ?? 0) : 0;
      }

      const byPlatformId = new Map<string, Record<string, unknown>>();
      for (const r of rows) {
        const pid = String(r.platform_msg_id ?? "");
        if (pid) byPlatformId.set(pid, r);
      }

      const enrichedMessages = rows.map((r) =>
        this.enrichChatMessageRow(scopeKey, r, byPlatformId, preserveRecalled),
      );

      const scopeActivities = this.activityBus
        .getRecent(200)
        .filter((e) => e.scopeKey === scopeKey);

      sendJson(res, 200, {
        ok: true,
        scopeKey,
        ...(searchQuery ? { searchQuery } : {}),
        hasMore,
        oldestId,
        session: this.db.getScopeSession(scopeKey) ?? null,
        messages: enrichedMessages,
        activities: scopeActivities,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/chats/reset-session") {
      const body = await readBodyJson(req);
      const scopeKey = String(body.scopeKey ?? "").trim();
      if (!scopeKey) {
        sendJson(res, 400, { ok: false, error: "缺少 scopeKey" });
        return;
      }
      await this.driver.invalidateScopeConversation(scopeKey, "webui_manual_reset");
      if (scopeKey.startsWith("group:")) this.gate4b.clearGroupTopic?.(scopeKey.slice("group:".length));
      this.activityBus.push({
        kind: "system",
        scopeKey,
        summary: `已通过控制台手动重置 ${scopeKey} 的会话上下文`,
      });
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/chats/distill-now") {
      const body = await readBodyJson(req);
      const scopeKey = String(body.scopeKey ?? "").trim();
      if (!scopeKey) {
        sendJson(res, 400, { ok: false, error: "缺少 scopeKey" });
        return;
      }
      const sess = this.db.getScopeSession(scopeKey) ?? {
        scope_key: scopeKey,
        conversation_id: "",
        model_id: this.modelStatus(cfg).activeChatModel,
        persona_hash: snap.personaHash,
        last_context_tokens: cfg.sleep.context_token_threshold,
        cumulative_input_tokens: 0,
        last_active_ms: Date.now(),
        last_sleep_ms: 0,
      };
      const ok = await this.sleepRunner.distillSingleScope(sess);
      this.activityBus.push({
        kind: "sleep",
        scopeKey,
        summary: ok ? `手动记忆蒸馏完成 (${scopeKey})` : `手动蒸馏跳过或无可归档新消息 (${scopeKey})`,
      });
      sendJson(res, 200, { ok });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/chats/send") {
      const body = await readBodyJson(req);
      const scopeKey = String(body.scopeKey ?? "").trim();
      const text = String(body.text ?? "").trim();
      if (!scopeKey || !text) {
        sendJson(res, 400, { ok: false, error: "scopeKey 与消息内容不能为空" });
        return;
      }
      const isGroup = scopeKey.startsWith("group:");
      const targetId = isGroup ? scopeKey.slice(6) : scopeKey.slice(8);
      const segs = [{ type: "text", data: { text } }];
      const sendRes = isGroup
        ? await this.onebot.sendGroupSegments(targetId, segs)
        : await this.onebot.sendPrivateSegments(targetId, segs);

      if (!sendRes.ok) {
        sendJson(res, 400, { ok: false, error: sendRes.error ?? "发送失败" });
        return;
      }
      this.db.insertMessage({
        scope_key: scopeKey,
        platform_msg_id: sendRes.messageId || `webui_${Date.now()}`,
        sender_id: cfg.bot.self_qq,
        sender_name: cfg.bot.primary_name,
        is_bot: 1,
        is_self: 1,
        raw_text: text,
        rendered_text: text,
        media_json: "[]",
        ts_ms: Date.now(),
      });
      this.activityBus.push({
        kind: "system",
        scopeKey,
        summary: `[控制台代发] -> ${scopeKey}: ${text.slice(0, 60)}`,
      });
      sendJson(res, 200, { ok: true, messageId: sendRes.messageId });
      return;
    }

    // -----------------------------------------------------------------------
    // 3. 参数与群聊策略配置（可视化 + TOML 源码双模式）
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/webui/config") {
      const forceRefresh = urlObj.searchParams.get("refresh") === "1";
      const liveGroupMap = await this.onebot.getGroupNameMap(forceRefresh);
      const rawToml = fs.readFileSync(this.configMgr.configPath, "utf8");
      const groupNames: Record<string, string> = {};
      const grpDir = path.join(this.memoryRoot, "public", "groups");
      if (fs.existsSync(grpDir)) {
        for (const f of fs.readdirSync(grpDir)) {
          if (f.endsWith(".md") && !f.startsWith("jargons_")) {
            const gid = f.slice(0, -3);
            groupNames[gid] = readFirstMarkdownHeading(path.join(grpDir, f))
              .replace(/^群聊近期记忆：?/, "")
              .trim();
          }
        }
      }
      for (const [gid, gname] of liveGroupMap.entries()) {
        groupNames[gid] = gname;
      }
      sendJson(res, 200, {
        ok: true,
        version: snap.version,
        config: cfg,
        ...this.backendInfo(cfg),
        rawToml,
        availableModels: VERIFIED_GEMINI4_MODELS,
        groupNames,
      });
      return;
    }

    if (method === "PUT" && pathname === "/api/webui/config/visual") {
      const body = await readBodyJson(req);
      const nextConfig = body.config as AppConfig | undefined;
      if (!nextConfig || typeof nextConfig !== "object") {
        sendJson(res, 400, { ok: false, error: "无效的配置对象" });
        return;
      }
      // 旧页面缺少的设置沿用当前值，只有显式提交空字符串才恢复跟随。
      if (nextConfig.models && typeof nextConfig.models === "object" && nextConfig.models.backend === undefined) {
        nextConfig.models.backend = cfg.models.backend;
      }
      if (nextConfig.codex === undefined) nextConfig.codex = cfg.codex;
      else if (nextConfig.codex && typeof nextConfig.codex === "object" && !Array.isArray(nextConfig.codex)) {
        nextConfig.codex = { ...cfg.codex, ...nextConfig.codex };
      }
      if (nextConfig.grok_sync === undefined) nextConfig.grok_sync = cfg.grok_sync;
      else if (nextConfig.grok_sync && typeof nextConfig.grok_sync === "object" && !Array.isArray(nextConfig.grok_sync)) {
        nextConfig.grok_sync = { ...cfg.grok_sync, ...nextConfig.grok_sync };
      }
      if (nextConfig.tools_policy === undefined) nextConfig.tools_policy = cfg.tools_policy;
      if (nextConfig.storage === undefined) nextConfig.storage = cfg.storage;
      if (nextConfig.search === undefined) nextConfig.search = cfg.search;
      if (nextConfig.tts === undefined) nextConfig.tts = cfg.tts;
      const parsed = CodexConfigSchema.safeParse(nextConfig.codex);
      if (!parsed.success) {
        sendJson(res, 400, { ok:false, error:"Codex 配置无效，请检查模型和推理力度。" });
        return;
      }
      const next = parsed.data;
      nextConfig.codex = next;
      // Validate each effective pair against the same catalog snapshot. Keep unlisted legacy IDs.
      const choices = [
        { label: "主对话", modelKey: "model", effortKey: "reasoning_effort", settings: next },
        { label: "记忆蒸馏", modelKey: "sleep_model", effortKey: "sleep_reasoning_effort", settings: codexTaskSettings(next, "sleep") },
        { label: "分身回传", modelKey: "followup_model", effortKey: "followup_reasoning_effort", settings: codexTaskSettings(next, "followup") },
      ] as const;
      const changed = choices.some(({ modelKey, effortKey }) =>
        next[modelKey] !== cfg.codex[modelKey] || next[effortKey] !== cfg.codex[effortKey]);
      if (this.driver.backend === "codex" && changed) {
        const models = await this.driver.listCodexModels?.().catch(() => undefined);
        for (const { label, modelKey, settings } of choices) {
          const model = models?.find(m => settings.model ? m.id === settings.model : m.isDefault);
          if (!model && next[modelKey] && next[modelKey] !== cfg.codex[modelKey]) {
            sendJson(res, 400, { ok: false, error: `请刷新 Codex 模型列表并选择可用的${label}模型。` });
            return;
          }
          if (model && !model.efforts.includes(settings.reasoning_effort)) {
            sendJson(res, 400, { ok: false, error: `${label}模型不支持当前推理力度，请为${label}选择其他档位。` });
            return;
          }
        }
      }
      const nextToml = CONFIG_HEADER + stringifyToml(nextConfig as unknown as Record<string, unknown>);
      const saved = this.saveConfigAtomically(nextToml);
      if (!saved.ok) {
        sendJson(res, 400, { ok: false, error: saved.error });
        return;
      }
      this.grokSync.ensureTimersRunning();
      sendJson(res, 200, {
        ok: true,
        version: saved.version,
        config: this.configMgr.snapshot.config,
        ...this.backendInfo(this.configMgr.snapshot.config),
      });
      return;
    }

    if (method === "PUT" && pathname === "/api/webui/config/raw") {
      const body = await readBodyJson(req);
      const rawToml = String(body.rawToml ?? "");
      if (rawToml.trim().length < 50) {
        sendJson(res, 400, { ok: false, error: "TOML 内容为空或过短" });
        return;
      }
      const saved = this.saveConfigAtomically(rawToml.trim() + "\n");
      if (!saved.ok) {
        sendJson(res, 400, { ok: false, error: saved.error });
        return;
      }
      this.grokSync.ensureTimersRunning();
      sendJson(res, 200, {
        ok: true,
        version: saved.version,
        config: this.configMgr.snapshot.config,
        ...this.backendInfo(this.configMgr.snapshot.config),
      });
      return;
    }

    if (pathname === "/api/webui/music/cookie") {
      if (method === "GET") {
        sendJson(res, 200, { ok: true, status: this.qqMusic.getCookieStatus() });
        return;
      }
      if (method === "POST") {
        const body = await readBodyJson(req);
        const saved = this.qqMusic.saveCookie(String(body.cookie ?? ""));
        if (!saved.ok) {
          sendJson(res, 400, { ok: false, error: saved.error });
          return;
        }
        this.activityBus.push({
          kind: "config",
          summary: `已更新 QQ 音乐可选 Cookie 凭证 (${saved.status?.maskedUin || "已保存"})`,
        });
        sendJson(res, 200, { ok: true, status: saved.status });
        return;
      }
      if (method === "DELETE") {
        this.qqMusic.clearCookie();
        this.activityBus.push({
          kind: "config",
          summary: "已清除 QQ 音乐可选 Cookie（恢复免登录模式）",
        });
        sendJson(res, 200, { ok: true, status: this.qqMusic.getCookieStatus() });
        return;
      }
    }

    // -----------------------------------------------------------------------
    // 4. 人设卡、4B 注意力门控规则与动态关注词
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/webui/persona") {
      sendJson(res, 200, {
        ok: true,
        personaHash: snap.personaHash,
        personaText: fs.readFileSync(this.configMgr.personaPath, "utf8"),
        attentionRulesText: fs.readFileSync(this.configMgr.attentionRulesPath, "utf8"),
        dynamicInterests: this.gate4b.getDynamicInterests(),
      });
      return;
    }

    if (method === "PUT" && pathname === "/api/webui/persona") {
      const body = await readBodyJson(req);
      const personaText = String(body.personaText ?? "").trim();
      const attentionRulesText = String(body.attentionRulesText ?? "").trim();
      if (personaText.length < 50) {
        sendJson(res, 400, { ok: false, error: "人设卡内容过短（至少 50 字）" });
        return;
      }
      if (attentionRulesText.length < 20) {
        sendJson(res, 400, { ok: false, error: "4B 注意力门控规则过短（至少 20 字）" });
        return;
      }

      const personaTarget = this.configMgr.writablePersonaPath;
      const rulesTarget = this.configMgr.writableAttentionRulesPath;
      const personaExisted = fs.existsSync(personaTarget);
      const rulesExisted = fs.existsSync(rulesTarget);
      const prevPersona = personaExisted ? fs.readFileSync(personaTarget, "utf8") : null;
      const prevRules = rulesExisted ? fs.readFileSync(rulesTarget, "utf8") : null;

      fs.mkdirSync(path.dirname(personaTarget), { recursive: true });
      const pTmp = `${personaTarget}.webui.tmp`;
      fs.writeFileSync(pTmp, personaText + "\n", "utf8");
      fs.renameSync(pTmp, personaTarget);

      fs.mkdirSync(path.dirname(rulesTarget), { recursive: true });
      const rTmp = `${rulesTarget}.webui.tmp`;
      fs.writeFileSync(rTmp, attentionRulesText + "\n", "utf8");
      fs.renameSync(rTmp, rulesTarget);

      const reload = this.configMgr.reloadNow();
      if (!reload.ok) {
        if (personaExisted && prevPersona !== null) {
          fs.writeFileSync(personaTarget, prevPersona, "utf8");
        } else {
          fs.rmSync(personaTarget, { force: true });
        }
        if (rulesExisted && prevRules !== null) {
          fs.writeFileSync(rulesTarget, prevRules, "utf8");
        } else {
          fs.rmSync(rulesTarget, { force: true });
        }
        sendJson(res, 400, { ok: false, error: reload.error });
        return;
      }

      let savedInterests = this.gate4b.getDynamicInterests();
      if (Array.isArray(body.dynamicInterests)) {
        savedInterests = this.gate4b.setDynamicInterests(body.dynamicInterests.map(String));
      }

      this.activityBus.push({
        kind: "config",
        summary: `WebUI 更新人设与门控规则成功 (hash=${this.configMgr.snapshot.personaHash})`,
      });
      sendJson(res, 200, {
        ok: true,
        version: reload.version,
        personaHash: this.configMgr.snapshot.personaHash,
        dynamicInterests: savedInterests,
      });
      return;
    }

    if (pathname === "/api/webui/groups/attention") {
      const fallbackStore = new GroupAttentionRuleStore(this.memoryRoot);
      if (method === "GET") {
        const gid = String(urlObj.searchParams.get("groupId") ?? "").trim();
        if (gid) {
          if (!/^[1-9]\d{4,19}$/.test(gid)) {
            sendJson(res, 400, { ok: false, error: "无效的群号参数 groupId" });
            return;
          }
          const entry =
            typeof this.gate4b.getGroupAttentionRule === "function"
              ? this.gate4b.getGroupAttentionRule(gid)
              : fallbackStore.get(gid);
          sendJson(res, 200, { ok: true, entry });
          return;
        }
        const items =
          typeof this.gate4b.listAllGroupAttentionRules === "function"
            ? this.gate4b.listAllGroupAttentionRules()
            : fallbackStore.listAll();
        sendJson(res, 200, { ok: true, items });
        return;
      }

      if (method === "PUT") {
        const body = await readBodyJson(req);
        const gid = String(body.groupId ?? "").trim();
        if (!/^[1-9]\d{4,19}$/.test(gid)) {
          sendJson(res, 400, { ok: false, error: "请提供有效的纯数字 QQ 群号 groupId" });
          return;
        }
        const rawCodewords = Array.isArray(body.codewords)
          ? body.codewords
          : typeof body.codewords === "string"
            ? body.codewords
                .split(/[,，、;；\r\n]+/)
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        const rawRules = String(body.rules ?? "");
        const result =
          typeof this.gate4b.setGroupAttentionRule === "function"
            ? this.gate4b.setGroupAttentionRule(gid, { codewords: rawCodewords, rules: rawRules })
            : fallbackStore.set(gid, { codewords: rawCodewords, rules: rawRules });
        if (!result.ok) {
          sendJson(res, 400, { ok: false, error: result.error });
          return;
        }
        this.activityBus.push({
          kind: "config",
          scopeKey: `group:${gid}`,
          summary:
            result.entry.codewords.length === 0 && !result.entry.rules
              ? `WebUI 清空群 ${gid} 专属注意力规则（回退全局默认）`
              : `WebUI 热更新群 ${gid} 专属注意力规则 (暗号=${result.entry.codewords.length}个, 规则=${[...result.entry.rules].length}字)`,
        });
        sendJson(res, 200, { ok: true, entry: result.entry });
        return;
      }
    }

    // -----------------------------------------------------------------------
    // 5. 记忆抽屉中心 & 群黑话词典
    // -----------------------------------------------------------------------
    if (pathname === "/api/webui/memory/hygiene") {
      if (method === "GET") {
        const report = scanMemoryOperationalNoise(this.memoryRoot);
        sendJson(res, 200, { ok: true, ...report });
        return;
      }
      if (method === "POST") {
        const body = await readBodyJson(req);
        const rawItems = Array.isArray(body.items) ? body.items : [];
        if (rawItems.length === 0) {
          sendJson(res, 400, { ok: false, error: "未选择任何待清理条目" });
          return;
        }
        const items: MemoryNoiseCleanRequestItem[] = rawItems.map((it) => {
          const obj = (it && typeof it === "object" ? it : {}) as Record<string, unknown>;
          return {
            relPath: String(obj.relPath ?? ""),
            revision: String(obj.revision ?? ""),
            lineNumbers: Array.isArray(obj.lineNumbers)
              ? obj.lineNumbers.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0)
              : undefined,
          };
        });
        try {
          const backupRootDir = path.join(this.configMgr.rootDir, "data", "memory_backups");
          const out = await cleanMemoryOperationalNoise({
            memoryRoot: this.memoryRoot,
            backupRootDir,
            items,
          });
          this.activityBus.push({
            kind: "system",
            summary: `[记忆巡检] 已备份并清理 ${out.cleanedFiles} 个记忆抽屉中的 ${out.removedLines} 行施工流水噪音`,
          });
          sendJson(res, 200, { ok: true, ...out });
        } catch (err) {
          sendJson(res, 409, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }
    }

    if (method === "GET" && pathname === "/api/webui/memory/list") {
      const q = String(urlObj.searchParams.get("q") ?? "").trim().toLowerCase();
      const categoryFilter = String(urlObj.searchParams.get("category") ?? "all");

      const entries: Array<{
        relPath: string;
        category: string;
        title: string;
        sizeBytes: number;
        mtimeMs: number;
        preview: string;
      }> = [];

      const classify = (rel: string): string => {
        if (rel.startsWith("public/groups/jargons_")) return "jargons";
        if (rel.startsWith("public/groups/")) return "groups";
        if (rel.startsWith("public/people/")) return "people";
        if (rel.startsWith("public/surfing/")) return "surfing";
        if (rel.startsWith("public/diary/")) return "diary";
        if (rel.startsWith("private/")) return "private";
        if (rel.startsWith("review_pending/")) return "review_pending";
        return "other";
      };

      const walk = (subRel: string) => {
        const absDir = path.join(this.memoryRoot, subRel);
        if (!fs.existsSync(absDir)) return;
        for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
          const childRel = subRel ? `${subRel}/${ent.name}` : ent.name;
          if (ent.isDirectory()) {
            walk(childRel);
          } else if (ent.isFile() && ent.name.endsWith(".md")) {
            const cat = classify(childRel);
            if (categoryFilter !== "all" && cat !== categoryFilter) continue;
            const absFile = path.join(this.memoryRoot, childRel);
            const st = fs.statSync(absFile);
            const raw = fs.readFileSync(absFile, "utf8");
            if (q && !childRel.toLowerCase().includes(q) && !raw.toLowerCase().includes(q)) {
              continue;
            }
            const lines = raw.split(/\r?\n/).filter((l) => l.trim());
            const heading = (lines[0] ?? childRel).replace(/^#+\s*/, "").trim();
            const preview = lines
              .slice(1, 4)
              .join(" ")
              .replace(/^>\s*/, "")
              .slice(0, 120);
            entries.push({
              relPath: childRel,
              category: cat,
              title: heading,
              sizeBytes: st.size,
              mtimeMs: st.mtimeMs,
              preview,
            });
          }
        }
      };
      walk("");
      entries.sort((a, b) => b.mtimeMs - a.mtimeMs);
      sendJson(res, 200, {
        ok: true,
        counts: this.countMemoryFiles(),
        files: entries.slice(0, 400),
      });
      return;
    }

    if (pathname === "/api/webui/memory/file") {
      const resolveSafeMemPath = (rawRel: string): { abs: string; rel: string } => {
        const cleaned = rawRel.replace(/\\/g, "/").replace(/^\/+/, "").trim();
        if (!cleaned || !cleaned.endsWith(".md") || cleaned.includes("\0")) {
          throw new Error("仅允许操作 memory/ 下的 .md 文件");
        }
        const abs = path.resolve(this.memoryRoot, cleaned);
        const rel = path.relative(this.memoryRoot, abs).replace(/\\/g, "/");
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error("非法路径越界");
        }
        return { abs, rel };
      };

      if (method === "GET") {
        const { abs, rel } = resolveSafeMemPath(String(urlObj.searchParams.get("path") ?? ""));
        if (!fs.existsSync(abs)) {
          sendJson(res, 404, { ok: false, error: "文件不存在" });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          path: rel,
          content: fs.readFileSync(abs, "utf8"),
        });
        return;
      }

      if (method === "PUT") {
        const body = await readBodyJson(req);
        const { abs, rel } = resolveSafeMemPath(String(body.path ?? ""));
        const content = String(body.content ?? "").trim();
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        const tmp = `${abs}.webui.tmp`;
        fs.writeFileSync(tmp, content + "\n", "utf8");
        fs.renameSync(tmp, abs);
        bumpMemoryFileRevision(abs);
        sendJson(res, 200, { ok: true, path: rel });
        return;
      }

      if (method === "DELETE") {
        const { abs, rel } = resolveSafeMemPath(String(urlObj.searchParams.get("path") ?? ""));
        if (fs.existsSync(abs)) {
          fs.rmSync(abs, { force: true });
          bumpMemoryFileRevision(abs);
        }
        sendJson(res, 200, { ok: true, deleted: rel });
        return;
      }
    }

    if (method === "POST" && pathname === "/api/webui/memory/promote-pending") {
      const body = await readBodyJson(req);
      const qq = String(body.qq ?? "").replace(/\D/g, "");
      const target = body.target === "public" ? "public" : "private";
      if (!qq) {
        sendJson(res, 400, { ok: false, error: "无效的 QQ 号" });
        return;
      }
      const src = path.join(this.memoryRoot, "review_pending", `${qq}.md`);
      if (!fs.existsSync(src)) {
        sendJson(res, 404, { ok: false, error: "待审画像文件不存在" });
        return;
      }
      const raw = fs.readFileSync(src, "utf8").trim();
      const dest =
        target === "public"
          ? path.join(this.memoryRoot, "public", "people", `${qq}.md`)
          : path.join(this.memoryRoot, "private", qq, "notes.md");
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      const existing = fs.existsSync(dest) ? fs.readFileSync(dest, "utf8").trimEnd() + "\n\n" : "";
      const tmp = `${dest}.webui.tmp`;
      fs.writeFileSync(tmp, `${existing}${raw}\n`, "utf8");
      fs.renameSync(tmp, dest);
      fs.rmSync(src, { force: true });
      sendJson(res, 200, { ok: true, promotedTo: path.relative(this.memoryRoot, dest) });
      return;
    }

    // -----------------------------------------------------------------------
    // 6. 表情包可视化图库 (1501 张)
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname.startsWith("/api/webui/stickers/image/")) {
      const md5 = pathname.slice("/api/webui/stickers/image/".length).trim().toLowerCase();
      const row = this.db.getStickerByMd5(md5);
      if (!row || !fs.existsSync(row.file_path)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const ext = path.extname(row.file_path);
      res.writeHead(200, {
        "Content-Type": guessImageMime(ext),
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(fs.readFileSync(row.file_path));
      return;
    }

    if (method === "GET" && pathname === "/api/webui/stickers") {
      const q = String(urlObj.searchParams.get("q") ?? "").trim().toLowerCase();
      const filter = String(urlObj.searchParams.get("filter") ?? "all");
      const sort = String(urlObj.searchParams.get("sort") ?? "popular");
      const page = Math.max(1, Number(urlObj.searchParams.get("page") ?? 1));
      const pageSize = Math.min(96, Math.max(12, Number(urlObj.searchParams.get("pageSize") ?? 48)));

      let all = this.db.db.prepare(`SELECT * FROM stickers`).all() as unknown as StickerRow[];
      const totalAll = all.length;
      const totalNsfw = all.filter((s) => s.is_nsfw !== 0).length;
      const totalScoped = all.filter((s) => (s.source_scope || "global") !== "global").length;
      const totalFavorite = all.filter((s) => (s.is_favorite ?? 0) !== 0).length;

      if (filter === "safe") {
        all = all.filter((s) => s.is_nsfw === 0);
      } else if (filter === "nsfw") {
        all = all.filter((s) => s.is_nsfw !== 0);
      } else if (filter === "fav") {
        all = all.filter((s) => (s.is_favorite ?? 0) !== 0);
      } else if (filter === "scoped") {
        all = all.filter((s) => (s.source_scope || "global") !== "global");
      } else if (filter === "disabled") {
        all = all.filter((s) => s.enabled === 0);
      }

      if (q) {
        const terms = q.split(/[\s,，、/]+/).filter(Boolean);
        all = all.filter((s) => {
          const hay = `${s.md5} ${s.emotion_tags} ${s.content_tags} ${s.source_scope || "global"}`.toLowerCase();
          return terms.every((t) => hay.includes(t));
        });
      }

      if (sort === "recent") {
        all.sort((a, b) => b.added_ms - a.added_ms || a.md5.localeCompare(b.md5));
      } else {
        all.sort(
          (a, b) =>
            (b.is_favorite ?? 0) - (a.is_favorite ?? 0) ||
            b.use_count - a.use_count ||
            a.md5.localeCompare(b.md5),
        );
      }

      const filteredTotal = all.length;
      const start = (page - 1) * pageSize;
      const slice = all.slice(start, start + pageSize).map((s) => ({
        md5: s.md5,
        emotion_tags: s.emotion_tags,
        content_tags: s.content_tags,
        is_nsfw: s.is_nsfw,
        use_count: s.use_count,
        added_ms: s.added_ms,
        source_scope: s.source_scope || "global",
        is_favorite: s.is_favorite ?? 0,
        enabled: s.enabled ?? 1,
      }));

      sendJson(res, 200, {
        ok: true,
        summary: {
          totalAll,
          totalSafe: totalAll - totalNsfw,
          totalNsfw,
          totalScoped,
          totalFavorite,
        },
        filteredTotal,
        page,
        pageSize,
        items: slice,
      });
      return;
    }

    if (pathname.startsWith("/api/webui/stickers/") && !pathname.includes("/image/")) {
      const md5 = pathname.slice("/api/webui/stickers/".length).trim().toLowerCase();
      const existing = this.db.getStickerByMd5(md5);
      if (!existing) {
        sendJson(res, 404, { ok: false, error: "表情包不存在" });
        return;
      }

      if (method === "PUT") {
        const body = await readBodyJson(req);
        let nextScope = existing.source_scope || "global";
        if (typeof body.is_global === "boolean") {
          if (body.is_global) {
            nextScope = "global";
          } else if (typeof body.source_scope === "string" && body.source_scope.startsWith("group:")) {
            nextScope = body.source_scope.trim();
          }
        } else if (typeof body.source_scope === "string" && body.source_scope.trim()) {
          nextScope = body.source_scope.trim();
        }
        this.db.upsertSticker({
          ...existing,
          emotion_tags: String(body.emotion_tags ?? existing.emotion_tags).trim().slice(0, 160),
          content_tags: String(body.content_tags ?? existing.content_tags).trim().slice(0, 260),
          is_nsfw: body.is_nsfw !== undefined ? (body.is_nsfw ? 1 : 0) : existing.is_nsfw,
          source_scope: nextScope,
          source_msg_id: nextScope === "global" ? "" : (existing.source_msg_id ?? ""),
          is_favorite:
            body.is_favorite !== undefined ? (body.is_favorite ? 1 : 0) : (existing.is_favorite ?? 0),
          enabled: body.enabled !== undefined ? (body.enabled ? 1 : 0) : (existing.enabled ?? 1),
        });
        sendJson(res, 200, { ok: true, sticker: this.db.getStickerByMd5(md5) });
        return;
      }

      if (method === "DELETE") {
        this.db.deleteSticker(md5);
        const fp = path.resolve(existing.file_path);
        const rel = path.relative(this.stickersDir, fp);
        if (!rel.startsWith("..") && !path.isAbsolute(rel) && fs.existsSync(fp)) {
          fs.rmSync(fp, { force: true });
        }
        sendJson(res, 200, { ok: true, deleted: md5 });
        return;
      }
    }

    // -----------------------------------------------------------------------
    // 6B. AI 绘画作品画廊与双引擎状态
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname.startsWith("/api/webui/drawings/image/")) {
      const genId = pathname.slice("/api/webui/drawings/image/".length).trim();
      const row = this.db.getGeneratedImageById(genId);
      if (!row || !fs.existsSync(row.file_path)) {
        res.writeHead(404);
        res.end();
        return;
      }
      const ext = path.extname(row.file_path);
      res.writeHead(200, {
        "Content-Type": guessImageMime(ext),
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(fs.readFileSync(row.file_path));
      return;
    }

    if (method === "GET" && pathname === "/api/webui/drawings") {
      const backendHealth = this.drawingMgr
        ? await this.drawingMgr.checkLocalBackendHealth(cfg)
        : { provider: cfg.drawing.provider, isLocal: false, healthy: true };
      const fallbacks = this.drawingMgr ? this.drawingMgr.getPublicFallbacks() : [];
      const items = this.db.listGeneratedImages(60).map((g) => ({
        gen_id: g.gen_id,
        scope_key: g.scope_key,
        sender_id: g.sender_id,
        provider: g.provider,
        prompt: g.prompt,
        created_ms: g.created_ms,
      }));
      sendJson(res, 200, {
        ok: true,
        backend: this.driver.backend ?? "agy",
        drawingConfig: cfg.drawing,
        backendStatus: backendHealth,
        fallbacks,
        items,
      });
      return;
    }

    if (method === "GET" && pathname === "/api/webui/drawings/fallbacks") {
      sendJson(res, 200, {
        ok: true,
        fallbacks: this.drawingMgr ? this.drawingMgr.getPublicFallbacks() : [],
      });
      return;
    }

    if (method === "PUT" && pathname === "/api/webui/drawings/fallbacks") {
      if (!this.drawingMgr) {
        sendJson(res, 500, { ok: false, error: "绘画管理器未初始化" });
        return;
      }
      const body = await readBodyJson(req);
      if (!Array.isArray(body.entries)) {
        sendJson(res, 400, { ok: false, error: "参数错误：entries 必须为数组" });
        return;
      }
      const saved = this.drawingMgr.saveFallbacksFromWebUi(
        body.entries as Parameters<typeof this.drawingMgr.saveFallbacksFromWebUi>[0],
      );
      sendJson(res, 200, { ok: true, fallbacks: saved });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/drawings/fallbacks/test") {
      if (!this.drawingMgr) {
        sendJson(res, 500, { ok: false, error: "绘画管理器未初始化" });
        return;
      }
      const body = await readBodyJson(req);
      const id = String(body.id ?? "").trim();
      if (!id) {
        sendJson(res, 400, { ok: false, error: "缺少通道 id" });
        return;
      }
      const testRes = await this.drawingMgr.testFallbackConnectivity(id);
      sendJson(res, 200, testRes);
      return;
    }

    // -----------------------------------------------------------------------
    // 7. Grok 隧道热讯、定时闹钟与系统日志
    // -----------------------------------------------------------------------
    if (method === "GET" && pathname === "/api/webui/ops") {
      const bridgeUrl = cfg.grok_sync.bridge_health_url.trim();
      const grokMode = !cfg.grok_sync.enabled
        ? "disabled"
        : bridgeUrl
          ? "bridge"
          : cfg.grok_sync.local_brief_fallback_enabled
            ? "local_cli"
            : "disabled";
      const grokHealth =
        cfg.grok_sync.enabled && bridgeUrl
          ? await this.checkExternalHealth(bridgeUrl)
          : { ok: false, detail: undefined };

      const todayStr = new Date().toLocaleDateString("sv-SE");
      const todayNewsPath = path.join(this.memoryRoot, "public", "surfing", `${todayStr}.md`);
      const indexPath = path.join(this.memoryRoot, "public", "surfing", "today_index.md");

      const daemonLogPath = path.join(this.rootDir, "logs", "daemon.log");
      let logTail = "";
      if (fs.existsSync(daemonLogPath)) {
        const raw = fs.readFileSync(daemonLogPath, "utf8");
        logTail = raw.split(/\r?\n/).slice(-80).join("\n");
      }

      const liveGroupMap = await this.onebot.getGroupNameMap(false);
      const groupNames: Record<string, string> = {};
      const grpDir = path.join(this.memoryRoot, "public", "groups");
      if (fs.existsSync(grpDir)) {
        for (const f of fs.readdirSync(grpDir)) {
          if (f.endsWith(".md") && !f.startsWith("jargons_")) {
            const gid = f.slice(0, -3);
            groupNames[gid] = readFirstMarkdownHeading(path.join(grpDir, f))
              .replace(/^群聊近期记忆：?/, "")
              .trim();
          }
        }
      }
      for (const [gid, gname] of liveGroupMap.entries()) {
        groupNames[gid] = gname;
      }
      const allGroupIds = [
        ...new Set([
          ...Object.keys(cfg.gate.group_thresholds || {}),
          ...(cfg.gate.at_only_groups || []),
          ...(cfg.gate.silent_groups || []),
          ...(cfg.grok_sync.auto_brief_groups || []),
          ...(cfg.grok_sync.quota_reset_broadcast_groups || []),
          ...Object.keys(groupNames),
        ]),
      ]
        .filter((g) => /^\d{4,20}$/.test(g) && !cfg.gate.blocked_groups.includes(g))
        .sort();

      sendJson(res, 200, {
        ok: true,
        grok: {
          enabled: cfg.grok_sync.enabled,
          mode: grokMode,
          localBriefTime: cfg.grok_sync.local_brief_fallback_time,
          healthy: grokMode === "local_cli" ? true : grokHealth.ok,
          detail: grokHealth.detail ?? null,
          mcpUrl: grokHealth.detail?.public_url
            ? `${String(grokHealth.detail.public_url)}/mcp`
            : "",
          dashboardEditUrl: "https://grok.com/dashboard/plugins",
          todayIndex: fs.existsSync(indexPath) ? fs.readFileSync(indexPath, "utf8") : "",
          todayDigest: fs.existsSync(todayNewsPath) ? fs.readFileSync(todayNewsPath, "utf8") : "",
          quotaWatch: this.grokSync.getQuotaWatchStatus(),
          groups: allGroupIds.map((gid) => ({
            groupId: gid,
            name: groupNames[gid] || "",
            silent: cfg.gate.silent_groups.includes(gid),
            enabled: (cfg.grok_sync.quota_reset_broadcast_groups ?? []).includes(gid),
          })),
        },
        alarms: this.db.listPendingAlarms(),
        socialRequests: this.db.listSocialRequests("pending", 30),
        extensions: this.extensionRegistry ? this.extensionRegistry.listExtensions() : [],
        logTail,
      });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/ops/social-requests/handle") {
      if (!this.qqMcp) {
        sendJson(res, 500, { ok: false, error: "QQ MCP 服务未挂载" });
        return;
      }
      const body = await readBodyJson(req);
      const reqId = String(body.reqId ?? "").trim();
      if (!reqId || typeof body.approve !== "boolean") {
        sendJson(res, 400, { ok: false, error: "缺少 reqId 或布尔值 approve" });
        return;
      }
      const result = await this.qqMcp.executeSocialRequestDecision({
        reqId,
        approve: body.approve,
        reason: typeof body.reason === "string" ? body.reason : undefined,
      });
      sendJson(res, result.ok ? 200 : 400, {
        ok: result.ok,
        message: result.text,
        ...(result.ok ? {} : { error: result.text }),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/ops/extensions/reload") {
      const list = this.extensionRegistry ? this.extensionRegistry.reload() : [];
      this.activityBus.push({
        kind: "config",
        summary: `已热重载 extensions/ 扩展目录（共 ${list.length} 个扩展）`,
      });
      sendJson(res, 200, { ok: true, extensions: list });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/ops/sync-grok") {
      await this.grokSync.forceSyncNow();
      sendJson(res, 200, { ok: true });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/ops/check-quota-reset") {
      const result = await this.grokSync.checkQuotaResetsNow({ manual: true });
      sendJson(res, 200, {
        ok: true,
        ...result,
        quotaWatch: this.grokSync.getQuotaWatchStatus(),
      });
      return;
    }

    if (method === "POST" && pathname === "/api/webui/ops/restart") {
      if (!this.canTriggerRestart() || !this.restartHandler) {
        sendJson(res, 400, {
          ok: false,
          error: "当前运行环境不支持从管理台自重启，请在宿主终端执行重启脚本。",
        });
        return;
      }
      const inFlightWork = this.collectInFlightWork();
      if (!this.restartRequested) {
        this.restartRequested = true;
        this.activityBus.push({
          kind: "system",
          summary: `[控制台热重启] 已收到守护进程平滑重启请求 (instance=${this.instanceId.slice(0, 8)})`,
        });
        setTimeout(() => {
          void Promise.resolve(this.restartHandler?.()).catch((err) => {
            this.restartRequested = false;
            console.error(
              "[WebUI] Restart handler failed:",
              err instanceof Error ? err.message : String(err),
            );
          });
        }, 120);
      }
      sendJson(res, 202, {
        ok: true,
        restarting: true,
        instanceId: this.instanceId,
        inFlightWork,
      });
      return;
    }

    if (method === "DELETE" && pathname.startsWith("/api/webui/ops/alarms/")) {
      const alarmId = pathname.slice("/api/webui/ops/alarms/".length).trim();
      const resDel = this.db.db
        .prepare(`UPDATE alarms SET status = 'cancelled' WHERE alarm_id = ? AND status = 'pending'`)
        .run(alarmId);
      sendJson(res, 200, { ok: Number(resDel.changes) > 0 });
      return;
    }

    sendJson(res, 404, { ok: false, error: `Unknown WebUI route: ${method} ${pathname}` });
  }
}
