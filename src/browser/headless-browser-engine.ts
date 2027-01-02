import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const BLOCKED_PORTS = new Set(["18790", "18791", "3002", "3003", "8766"]);
const VIEWPORT_WIDTH = 1280;
const VIEWPORT_HEIGHT = 800;

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, "").trim().toLowerCase();
  if (!clean) return true;
  if (
    clean === "::" ||
    clean === "::1" ||
    clean.startsWith("fe80:") ||
    clean.startsWith("fc") ||
    clean.startsWith("fd") ||
    clean.startsWith("ff")
  ) {
    return true;
  }
  const v4 = clean.startsWith("::ffff:") ? clean.slice(7) : clean;
  if (net.isIPv4(v4)) {
    const [a = 0, b = 0] = v4.split(".").map((n) => Number(n));
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    ) {
      return true;
    }
    return false;
  }
  if (net.isIPv6(clean)) {
    return false;
  }
  return true;
}

export function resolveLocalChromiumExecutable(): string | null {
  const envBin = String(process.env.QQ_CORTEX_CHROME_BIN ?? "").trim();
  if (envBin && fs.existsSync(envBin)) {
    return envBin;
  }
  const localAppData = process.env.LOCALAPPDATA || "";
  const programFiles = process.env.PROGRAMFILES || "C:\\Program Files";
  const programFilesX86 = process.env["PROGRAMFILES(X86)"] || "C:\\Program Files (x86)";

  const candidates =
    process.platform === "win32"
      ? [
          path.join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
          path.join(programFilesX86, "Google", "Chrome", "Application", "chrome.exe"),
          ...(localAppData
            ? [path.join(localAppData, "Google", "Chrome", "Application", "chrome.exe")]
            : []),
          path.join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe"),
          path.join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
            "/Applications/Chromium.app/Contents/MacOS/Chromium",
          ]
        : [
            "/usr/bin/google-chrome",
            "/usr/bin/google-chrome-stable",
            "/usr/bin/chromium",
            "/usr/bin/chromium-browser",
            "/usr/bin/microsoft-edge",
          ];

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

export interface BrowserActionStep {
  action:
    | "click"
    | "dblclick"
    | "rightclick"
    | "hover"
    | "drag"
    | "type"
    | "press"
    | "select"
    | "scroll"
    | "wait";
  ref?: string;
  x?: number;
  y?: number;
  to_ref?: string;
  to_x?: number;
  to_y?: number;
  text?: string;
  key?: string;
  value?: string;
  delta_x?: number;
  delta_y?: number;
  wait_ms?: number;
  press_enter?: boolean;
}

export interface InteractiveElementInfo {
  ref: string;
  tag: string;
  role: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  disabled?: boolean;
  draggable?: boolean;
}

export interface HeadlessPageSnapshot {
  url: string;
  title: string;
  viewport: { width: number; height: number };
  antiBotGateDetected: boolean;
  antiBotReason?: string;
  visibleText: string;
  elements: InteractiveElementInfo[];
  recentDialogs: string[];
  recentConsoleErrors: string[];
  screenshotPath?: string;
}

export class HeadlessBrowserSession {
  readonly sessionId: string;
  readonly screenshotDir: string;
  private readonly proxyUrl: string;
  private readonly proxyPort: string;
  private readonly staticFixtures?: Readonly<Record<string, string>>;

  // Typed loosely at field boundary so playwright-core stays 100% lazy-imported
  private browser: { close(): Promise<void> } | null = null;
  private context: {
    close(): Promise<void>;
    newPage(): Promise<unknown>;
    route(url: string, handler: (route: unknown, request: unknown) => Promise<void>): Promise<void>;
  } | null = null;
  private page: Record<string, (...args: unknown[]) => unknown> | null = null;

  private readonly dnsSafeCache = new Map<string, { safe: boolean; expiresMs: number }>();
  private readonly elementCoordsByRef = new Map<string, { x: number; y: number; draggable?: boolean }>();
  private readonly recentDialogs: string[] = [];
  private readonly recentConsoleErrors: string[] = [];
  private screenshotSeq = 0;
  private latestScreenshotPath: string | undefined;
  private closed = false;

  constructor(opts: {
    sessionId: string;
    screenshotDir: string;
    proxyUrl?: string;
    /** 仅用于离线集成单测的内存静态 HTML 桩（仍先经过完整防 SSRF 校验，绝不放行私网/本机地址） */
    staticFixtures?: Readonly<Record<string, string>>;
  }) {
    this.sessionId = opts.sessionId;
    this.screenshotDir = path.resolve(opts.screenshotDir);
    this.proxyUrl = String(opts.proxyUrl ?? "").trim();
    let parsedProxyPort = "";
    if (this.proxyUrl) {
      try {
        parsedProxyPort = new URL(this.proxyUrl).port;
      } catch {
        parsedProxyPort = "";
      }
    }
    this.proxyPort = parsedProxyPort;
    this.staticFixtures = opts.staticFixtures;
    fs.mkdirSync(this.screenshotDir, { recursive: true });
  }

  getLatestScreenshotPath(): string | undefined {
    return this.latestScreenshotPath && fs.existsSync(this.latestScreenshotPath)
      ? this.latestScreenshotPath
      : undefined;
  }

  private async isUrlSafeForBrowserRequest(rawUrl: string): Promise<{ ok: boolean; reason?: string }> {
    const trimmed = String(rawUrl ?? "").trim();
    if (!trimmed) return { ok: false, reason: "empty URL" };
    if (trimmed === "about:blank") return { ok: true };

    if (/^data:/i.test(trimmed)) {
      // 允许网页游戏内联纹理/字体/音频/WASM 数据，禁止顶层 data:text/html 伪造页
      if (/^data:(?:image|font|audio|video|application\/(?:octet-stream|wasm|json)|text\/(?:css|plain))\b/i.test(trimmed)) {
        return { ok: true };
      }
      return { ok: false, reason: "blocked unsafe data: MIME" };
    }

    if (/^blob:/i.test(trimmed)) {
      const inner = trimmed.slice(5);
      if (/^https?:\/\//i.test(inner)) {
        return this.isUrlSafeForBrowserRequest(inner);
      }
      return { ok: false, reason: "blocked non-http blob: origin" };
    }

    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: "malformed URL" };
    }

    const proto = parsed.protocol.toLowerCase();
    if (proto !== "https:" && proto !== "http:" && proto !== "wss:" && proto !== "ws:") {
      return { ok: false, reason: `blocked protocol ${proto}` };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, reason: "URL credentials prohibited" };
    }
    if (parsed.port && (BLOCKED_PORTS.has(parsed.port) || (this.proxyPort && parsed.port === this.proxyPort))) {
      return { ok: false, reason: `protected port ${parsed.port}` };
    }

    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      !host ||
      host === "localhost" ||
      !host.includes(".") ||
      /\.(?:localhost|local|internal|lan|home|arpa|onion|invalid)\.?$/i.test(host) ||
      /^(?:0x[0-9a-f]+|\d+)$/i.test(host)
    ) {
      return { ok: false, reason: `blocked internal host ${host}` };
    }

    if (net.isIP(host)) {
      return isPrivateOrReservedIp(host)
        ? { ok: false, reason: `blocked private IP ${host}` }
        : { ok: true };
    }

    if (this.staticFixtures && Object.prototype.hasOwnProperty.call(this.staticFixtures, trimmed)) {
      return { ok: true };
    }

    const now = Date.now();
    const cached = this.dnsSafeCache.get(host);
    if (cached && cached.expiresMs > now) {
      return cached.safe ? { ok: true } : { ok: false, reason: `DNS resolved to private IP (${host})` };
    }

    try {
      const records = await dns.promises.lookup(host, { all: true, verbatim: true });
      const safe =
        records.length > 0 && records.every((rec) => !isPrivateOrReservedIp(rec.address));
      this.dnsSafeCache.set(host, { safe, expiresMs: now + 60_000 });
      return safe ? { ok: true } : { ok: false, reason: `DNS resolved to private/reserved IP (${host})` };
    } catch {
      // 若本机直连 DNS 无法解析但配置了上游代理，至少已完成严格域名语法与内网后缀拦截；未配代理则失败安全拦截
      if (this.proxyUrl) {
        return { ok: true };
      }
      return { ok: false, reason: `DNS lookup failed for ${host}` };
    }
  }

  private async ensureLaunched(): Promise<any> {
    if (this.closed) {
      throw new Error("当前后台无头浏览器会话已关闭");
    }
    if (this.page) {
      return this.page;
    }

    const exePath = resolveLocalChromiumExecutable();
    if (!exePath) {
      throw new Error("未在宿主机找到可用的 Google Chrome / Microsoft Edge 浏览器可执行文件");
    }

    const pw = await import("playwright-core");
    const launchOpts: Record<string, unknown> = {
      executablePath: exePath,
      headless: true,
      args: [
        "--incognito",
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-extensions",
        "--disable-sync",
        "--disable-background-networking",
        "--disable-client-side-phishing-detection",
        "--disable-component-update",
        "--disable-default-apps",
        "--mute-audio",
      ],
    };
    if (this.proxyUrl) {
      launchOpts.proxy = {
        server: this.proxyUrl,
        bypass: "localhost,127.0.0.1,::1",
      };
    }

    const browser = await pw.chromium.launch(launchOpts as any);
    if (this.closed) {
      await browser.close().catch(() => {});
      throw new Error("浏览器启动期间会话已取消");
    }
    this.browser = browser;

    const context = await browser.newContext({
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      deviceScaleFactor: 1,
      acceptDownloads: false,
      ignoreHTTPSErrors: false,
      permissions: [],
      locale: "zh-CN",
      timezoneId: "Asia/Shanghai",
    });
    this.context = context as any;

    await context.route("**/*", async (route, request) => {
      const reqUrl = request.url();
      const check = await this.isUrlSafeForBrowserRequest(reqUrl);
      if (!check.ok) {
        this.pushConsoleError(`[SSRF_GUARD_BLOCKED] ${reqUrl.slice(0, 120)} (${check.reason})`);
        await route.abort("accessdenied").catch(() => {});
        return;
      }
      if (this.staticFixtures && Object.prototype.hasOwnProperty.call(this.staticFixtures, reqUrl)) {
        await route
          .fulfill({
            status: 200,
            contentType: "text/html; charset=utf-8",
            body: this.staticFixtures[reqUrl]!,
          })
          .catch(() => {});
        return;
      }
      await route.continue().catch(() => {});
    });

    const page = await context.newPage();
    page.setDefaultTimeout(20_000);
    page.setDefaultNavigationTimeout(30_000);

    page.on("dialog", (dialog) => {
      const msg = `[${dialog.type()}] ${dialog.message()}`.replace(/\s+/g, " ").slice(0, 180);
      this.recentDialogs.push(msg);
      if (this.recentDialogs.length > 10) this.recentDialogs.shift();
      void dialog.accept().catch(() => {});
    });

    page.on("console", (msg) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        this.pushConsoleError(`[console.${msg.type()}] ${msg.text()}`);
      }
    });

    page.on("pageerror", (err) => {
      this.pushConsoleError(`[pageerror] ${err.message}`);
    });

    // 禁止网页打开多标签页逃逸：若有 target=_blank 弹窗链接，在有效公网校验通过后在原页面跳转
    context.on("page", async (popup) => {
      if (popup === page) return;
      try {
        const popupUrl = popup.url();
        await popup.close().catch(() => {});
        if (popupUrl && popupUrl !== "about:blank") {
          const safe = await this.isUrlSafeForBrowserRequest(popupUrl);
          if (safe.ok) {
            await page.goto(popupUrl, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
          }
        }
      } catch {
        // ignore popup close error
      }
    });

    this.page = page as any;
    return page;
  }

  private pushConsoleError(raw: string): void {
    const clean = String(raw ?? "").replace(/\s+/g, " ").trim().slice(0, 220);
    if (!clean) return;
    if (this.recentConsoleErrors.at(-1) === clean) return;
    this.recentConsoleErrors.push(clean);
    if (this.recentConsoleErrors.length > 15) {
      this.recentConsoleErrors.shift();
    }
  }

  async openUrl(rawUrl: string, waitMs = 1500): Promise<HeadlessPageSnapshot> {
    const check = await this.isUrlSafeForBrowserRequest(rawUrl);
    if (!check.ok) {
      throw new Error(`安全拦截：目标网址不可访问 (${check.reason})`);
    }
    const page = await this.ensureLaunched();
    await page.goto(rawUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 6_000 }).catch(() => {});
    const settle = Math.min(8_000, Math.max(200, Math.floor(waitMs)));
    await page.waitForTimeout(settle);
    return this.captureSnapshot(true);
  }

  async executeActions(opts: {
    steps: BrowserActionStep[];
    takeScreenshot?: boolean;
  }): Promise<{ actionLogs: string[]; snapshot: HeadlessPageSnapshot }> {
    const page = await this.ensureLaunched();
    const steps = opts.steps.slice(0, 12);
    const logs: string[] = [];

    const resolveTargetPoint = async (
      ref?: string,
      x?: number,
      y?: number,
    ): Promise<{ x: number; y: number; locator?: any; draggable?: boolean }> => {
      if (ref) {
        const cleanRef = ref.trim().replace(/^\[|\]$/g, "");
        const loc = page.locator(`[data-agy-ref="${cleanRef.replace(/"/g, "")}"]`).first();
        try {
          const box = await loc.boundingBox({ timeout: 1800 });
          if (box && box.width > 0 && box.height > 0) {
            return {
              x: Math.round(box.x + box.width / 2),
              y: Math.round(box.y + box.height / 2),
              locator: loc,
              draggable: this.elementCoordsByRef.get(cleanRef)?.draggable,
            };
          }
        } catch {
          // fall back to last snapshot coordinates
        }
        const fallback = this.elementCoordsByRef.get(cleanRef);
        if (fallback) {
          return { x: fallback.x, y: fallback.y, draggable: fallback.draggable };
        }
        throw new Error(`未找到交互元素 ref="${cleanRef}"（页面可能已更新，请参考最新元素列表或传像素坐标 x,y）`);
      }
      if (Number.isFinite(x) && Number.isFinite(y)) {
        const cx = Math.min(VIEWPORT_WIDTH - 1, Math.max(0, Math.round(Number(x))));
        const cy = Math.min(VIEWPORT_HEIGHT - 1, Math.max(0, Math.round(Number(y))));
        return { x: cx, y: cy };
      }
      throw new Error("缺少操作目标：请提供元素编号 ref（如 'e1'）或视口像素坐标 x, y");
    };

    for (const step of steps) {
      const act = String(step.action ?? "").trim().toLowerCase();
      switch (act) {
        case "click":
        case "dblclick":
        case "rightclick": {
          const pt = await resolveTargetPoint(step.ref, step.x, step.y);
          const button = act === "rightclick" ? "right" : "left";
          const clickCount = act === "dblclick" ? 2 : 1;
          if (pt.locator && act === "click") {
            try {
              await pt.locator.click({ timeout: 2500 });
            } catch {
              await page.mouse.click(pt.x, pt.y, { button, clickCount });
            }
          } else {
            await page.mouse.click(pt.x, pt.y, { button, clickCount });
          }
          logs.push(`${act} ${step.ref ? `[${step.ref}] ` : ""}@(${pt.x},${pt.y})`);
          await page.waitForTimeout(250);
          break;
        }
        case "hover": {
          const pt = await resolveTargetPoint(step.ref, step.x, step.y);
          await page.mouse.move(pt.x, pt.y, { steps: 5 });
          logs.push(`hover ${step.ref ? `[${step.ref}] ` : ""}@(${pt.x},${pt.y})`);
          await page.waitForTimeout(180);
          break;
        }
        case "drag": {
          const fromPt = await resolveTargetPoint(step.ref, step.x, step.y);
          const toPt = await resolveTargetPoint(step.to_ref, step.to_x, step.to_y);
          let draggedViaDom = false;
          if (fromPt.locator && toPt.locator && fromPt.draggable) {
            try {
              await fromPt.locator.dragTo(toPt.locator, { timeout: 3000 });
              draggedViaDom = true;
            } catch {
              draggedViaDom = false;
            }
          }
          if (!draggedViaDom) {
            await page.mouse.move(fromPt.x, fromPt.y, { steps: 4 });
            await page.mouse.down();
            await page.waitForTimeout(80);
            await page.mouse.move(toPt.x, toPt.y, { steps: 14 });
            await page.waitForTimeout(80);
            await page.mouse.up();
          }
          logs.push(`drag @(${fromPt.x},${fromPt.y}) -> @(${toPt.x},${toPt.y})`);
          await page.waitForTimeout(280);
          break;
        }
        case "type": {
          const txt = String(step.text ?? "");
          if (step.ref || (Number.isFinite(step.x) && Number.isFinite(step.y))) {
            const pt = await resolveTargetPoint(step.ref, step.x, step.y);
            if (pt.locator) {
              try {
                await pt.locator.fill(txt, { timeout: 2500 });
              } catch {
                await page.mouse.click(pt.x, pt.y);
                await page.keyboard.type(txt, { delay: 20 });
              }
            } else {
              await page.mouse.click(pt.x, pt.y);
              await page.keyboard.type(txt, { delay: 20 });
            }
          } else {
            await page.keyboard.type(txt, { delay: 20 });
          }
          if (step.press_enter) {
            await page.keyboard.press("Enter");
          }
          logs.push(`type "${txt.slice(0, 40)}"${step.press_enter ? " + Enter" : ""}`);
          await page.waitForTimeout(220);
          break;
        }
        case "press": {
          const key = String(step.key ?? "Enter").trim() || "Enter";
          await page.keyboard.press(key);
          logs.push(`press "${key}"`);
          await page.waitForTimeout(220);
          break;
        }
        case "select": {
          if (!step.ref) throw new Error("select 操作需要提供下拉框元素 ref");
          const cleanRef = step.ref.trim().replace(/^\[|\]$/g, "");
          const loc = page.locator(`[data-agy-ref="${cleanRef.replace(/"/g, "")}"]`).first();
          const val = String(step.value ?? step.text ?? "");
          await loc.selectOption(val, { timeout: 2500 });
          logs.push(`select [${cleanRef}] = "${val.slice(0, 40)}"`);
          await page.waitForTimeout(220);
          break;
        }
        case "scroll": {
          if (step.ref || (Number.isFinite(step.x) && Number.isFinite(step.y))) {
            const pt = await resolveTargetPoint(step.ref, step.x, step.y);
            await page.mouse.move(pt.x, pt.y);
          }
          const dx = Number.isFinite(step.delta_x) ? Number(step.delta_x) : 0;
          const dy = Number.isFinite(step.delta_y) ? Number(step.delta_y) : 420;
          await page.mouse.wheel(dx, dy);
          logs.push(`scroll (${dx}, ${dy})`);
          await page.waitForTimeout(250);
          break;
        }
        case "wait": {
          const ms = Math.min(8_000, Math.max(100, Math.floor(Number(step.wait_ms ?? 1000))));
          await page.waitForTimeout(ms);
          logs.push(`wait ${ms}ms`);
          break;
        }
        default:
          throw new Error(`不支持的浏览器动作 "${act}"`);
      }
    }

    const snapshot = await this.captureSnapshot(opts.takeScreenshot !== false);
    return { actionLogs: logs, snapshot };
  }

  async captureSnapshot(takeScreenshot = true): Promise<HeadlessPageSnapshot> {
    const page = await this.ensureLaunched();

    const domData = (await page.evaluate(() => {
      // Clear stale refs first
      document.querySelectorAll("[data-agy-ref]").forEach((el) => el.removeAttribute("data-agy-ref"));

      const title = document.title || "";
      const url = location.href || "";
      const bodyTextRaw = (document.body?.innerText || "").replace(/\r\n/g, "\n");
      const visibleText = bodyTextRaw
        .split("\n")
        .map((l) => l.replace(/\s+/g, " ").trim())
        .filter(Boolean)
        .join("\n")
        .slice(0, 3500);

      // Anti-bot / CAPTCHA gate check (never bypass!)
      const hasCaptchaWidget = Boolean(
        document.querySelector(
          'iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], .cf-turnstile, .g-recaptcha, .h-captcha, #challenge-running, #cf-challenge-running',
        ),
      );
      const captchaTitleOrBody =
        /Just a moment\.\.\.|Attention Required! \| Cloudflare|Verify you are human|请完成人机验证|安全验证/i.test(
          `${title}\n${visibleText.slice(0, 600)}`,
        );

      const selector = [
        "button",
        "a[href]",
        "input",
        "select",
        "textarea",
        "canvas",
        "summary",
        "[role='button']",
        "[role='tab']",
        "[role='menuitem']",
        "[role='checkbox']",
        "[role='radio']",
        "[role='switch']",
        "[role='option']",
        "[draggable='true']",
        "[onclick]",
        "[tabindex]:not([tabindex='-1'])",
      ].join(",");

      const seen = new Set<Element>();
      const candidates: Element[] = [];
      document.querySelectorAll(selector).forEach((el) => {
        if (!seen.has(el)) {
          seen.add(el);
          candidates.push(el);
        }
      });

      // Supplement cursor:pointer div/span game cards/items that don't carry semantic button tags
      if (candidates.length < 75) {
        const extras = document.querySelectorAll("div, span, li, img, svg");
        for (let i = 0; i < extras.length && candidates.length < 95; i++) {
          const el = extras[i]!;
          if (seen.has(el)) continue;
          const st = window.getComputedStyle(el);
          if (st.cursor !== "pointer") continue;
          // Skip huge wrapper containers that just inherit cursor:pointer
          const r = el.getBoundingClientRect();
          if (r.width < 14 || r.height < 14 || (r.width > 900 && r.height > 550)) continue;
          // Skip if an immediate interactive child is already collected
          if (el.querySelector("button, a, input, select, textarea")) continue;
          seen.add(el);
          candidates.push(el);
        }
      }

      const elements: Array<{
        ref: string;
        tag: string;
        role: string;
        label: string;
        x: number;
        y: number;
        width: number;
        height: number;
        disabled?: boolean;
        draggable?: boolean;
      }> = [];

      let seq = 0;
      for (const el of candidates) {
        if (elements.length >= 80) break;
        const st = window.getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) {
          continue;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width < 6 || rect.height < 6) continue;
        if (
          rect.bottom < 0 ||
          rect.right < 0 ||
          rect.top > window.innerHeight ||
          rect.left > window.innerWidth
        ) {
          continue;
        }

        seq += 1;
        const ref = `e${seq}`;
        el.setAttribute("data-agy-ref", ref);

        const tag = el.tagName.toLowerCase();
        const htmlEl = el as HTMLElement;
        const inpEl = el as HTMLInputElement;
        const role =
          el.getAttribute("role") ||
          (tag === "input" ? inpEl.type || "text" : tag);

        const rawLabel =
          el.getAttribute("aria-label") ||
          htmlEl.innerText ||
          inpEl.value ||
          el.getAttribute("placeholder") ||
          el.getAttribute("title") ||
          el.getAttribute("alt") ||
          (tag === "canvas" ? `游戏画布 Canvas (${Math.round(rect.width)}x${Math.round(rect.height)})` : "") ||
          el.id ||
          (typeof htmlEl.className === "string" ? htmlEl.className.split(/\s+/).slice(0, 2).join(".") : "");

        const label = String(rawLabel ?? "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80);

        const disabled =
          el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true";
        const draggable =
          el.getAttribute("draggable") === "true" || htmlEl.draggable === true;

        elements.push({
          ref,
          tag,
          role,
          label,
          x: Math.round(rect.left + rect.width / 2),
          y: Math.round(rect.top + rect.height / 2),
          width: Math.round(rect.width),
          height: Math.round(rect.height),
          ...(disabled ? { disabled: true } : {}),
          ...(draggable ? { draggable: true } : {}),
        });
      }

      return {
        url,
        title,
        antiBotGateDetected: hasCaptchaWidget || captchaTitleOrBody,
        antiBotReason: hasCaptchaWidget
          ? "检测到页面内嵌人机验证码组件 (Cloudflare Turnstile / reCAPTCHA / hCaptcha)"
          : captchaTitleOrBody
            ? "检测到站点人机挑战拦截页"
            : undefined,
        visibleText,
        elements,
      };
    })) as {
      url: string;
      title: string;
      antiBotGateDetected: boolean;
      antiBotReason?: string;
      visibleText: string;
      elements: InteractiveElementInfo[];
    };

    this.elementCoordsByRef.clear();
    for (const item of domData.elements) {
      this.elementCoordsByRef.set(item.ref, {
        x: item.x,
        y: item.y,
        draggable: item.draggable,
      });
    }

    let shotPath: string | undefined;
    if (takeScreenshot) {
      this.screenshotSeq += 1;
      const candidatePath = path.join(
        this.screenshotDir,
        `shot_${String(this.screenshotSeq).padStart(3, "0")}.png`,
      );
      await page.screenshot({
        path: candidatePath,
        type: "png",
        fullPage: false,
      });
      this.latestScreenshotPath = candidatePath;
      shotPath = candidatePath;
    }

    return {
      url: domData.url,
      title: domData.title,
      viewport: { width: VIEWPORT_WIDTH, height: VIEWPORT_HEIGHT },
      antiBotGateDetected: domData.antiBotGateDetected,
      ...(domData.antiBotReason ? { antiBotReason: domData.antiBotReason } : {}),
      visibleText: domData.visibleText,
      elements: domData.elements,
      recentDialogs: [...this.recentDialogs],
      recentConsoleErrors: [...this.recentConsoleErrors],
      ...(shotPath ? { screenshotPath: shotPath } : {}),
    };
  }

  formatSnapshotForAgent(snap: HeadlessPageSnapshot, actionLogs?: string[]): string {
    const lines: string[] = [];
    if (actionLogs && actionLogs.length > 0) {
      lines.push(`【已执行动作】${actionLogs.join(" -> ")}`);
    }
    lines.push(
      `【当前页面】${snap.title || "(无标题)"} | URL: ${snap.url} | 视口: ${snap.viewport.width}x${snap.viewport.height}`,
    );
    if (snap.antiBotGateDetected) {
      lines.push(
        `【安全阻断告警】${snap.antiBotReason ?? "检测到人机验证码挑战"}！严禁尝试点击或绕过验证码，请立即停止操作并在最终回复标注 [GAME_STATUS: BLOCKED] 如实汇报！`,
      );
    }
    if (snap.screenshotPath) {
      lines.push(
        `【最新实况截图路径】${snap.screenshotPath}（可用 read_file 直接查看画面构图、美术细节、Canvas 元素坐标与排版问题；最终回复末尾请附上 [SCREENSHOT_PATH: ${snap.screenshotPath}]）`,
      );
    }
    if (snap.recentDialogs.length > 0) {
      lines.push(`【近期页面弹窗】${snap.recentDialogs.slice(-3).join(" | ")}`);
    }
    if (snap.recentConsoleErrors.length > 0) {
      lines.push(`【近期控制台/网络异常】\n${snap.recentConsoleErrors.slice(-6).map((e) => `  - ${e}`).join("\n")}`);
    }
    if (snap.visibleText) {
      lines.push(`【页面可见文字】\n${snap.visibleText.slice(0, 2200)}`);
    } else {
      lines.push("【页面可见文字】（页面无纯 DOM 文字或纯 Canvas 渲染，请用 read_file 查看上方最新实况截图）");
    }
    if (snap.elements.length > 0) {
      const elemLines = snap.elements.map((el) => {
        const flags = [
          el.disabled ? "disabled" : "",
          el.draggable ? "draggable" : "",
        ]
          .filter(Boolean)
          .join(",");
        return `  [${el.ref}] <${el.tag}${el.role && el.role !== el.tag ? ` role=${el.role}` : ""}> ${el.label ? JSON.stringify(el.label) : "(无文字)"} @(${el.x},${el.y}) ${el.width}x${el.height}${flags ? ` [${flags}]` : ""}`;
      });
      lines.push(`【可交互元素列表（可传 ref 如 "e1"，或直接传视口像素坐标 x, y）】\n${elemLines.join("\n")}`);
    } else {
      lines.push("【可交互元素列表】（未检出标准 DOM 按钮，可看截图后在 browser_act 中直接传视口像素坐标 x, y 点击/拖拽）");
    }
    return lines.join("\n\n");
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const ctx = this.context;
    const br = this.browser;
    this.page = null;
    this.context = null;
    this.browser = null;
    try {
      await ctx?.close();
    } catch {
      // ignore
    }
    try {
      await br?.close();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(this.screenshotDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // ignore screenshot workdir cleanup race
    }
  }
}
