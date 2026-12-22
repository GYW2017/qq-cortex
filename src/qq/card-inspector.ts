import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { scopeToSafeDir } from "../config.ts";

export interface CardInspectOptions {
  scopeKey: string;
  url: string;
  maxWatchDurationSec: number;
  maxWatchBytes: number;
  metadataOnly?: boolean;
}

export interface CardInspectResult {
  ok: boolean;
  text: string;
  videoLocalPath?: string;
  coverLocalPath?: string;
}

export type HostLookupFn = (hostname: string) => Promise<string[]>;

const DEFAULT_UA = "Mozilla/5.0";
const BILI_ALLOWED_CDN_SUFFIXES = [
  ".bilivideo.com",
  ".bilivideo.cn",
  ".hdslb.com",
  ".akamaized.net",
  ".biliapi.net",
];

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = [parts[0]!, parts[1]!];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15
  if (a >= 224) return true; // multicast & reserved
  return false;
}

export function isBlockedIpAddress(ipRaw: string): boolean {
  const ip = ipRaw.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const fam = net.isIP(ip);
  if (fam === 4) {
    return isBlockedIpv4(ip);
  }
  if (fam === 6) {
    if (ip === "::" || ip === "::1") return true;
    if (ip.startsWith("fc") || ip.startsWith("fd")) return true; // fc00::/7 unique local
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return true; // fe80::/10 link-local
    }
    const v4Mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (v4Mapped) {
      return isBlockedIpv4(v4Mapped[1]!);
    }
    // ::ffff:7f00:1 hex form
    const v4Hex = ip.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
    if (v4Hex) {
      const hi = parseInt(v4Hex[1]!, 16);
      const lo = parseInt(v4Hex[2]!, 16);
      const dotted = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isBlockedIpv4(dotted);
    }
    return false;
  }
  return true;
}

const defaultHostLookup: HostLookupFn = async (hostname: string) => {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => r.address);
};

function isValidMp4Buffer(buf: Buffer): boolean {
  if (buf.length < 16) return false;
  return buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70;
}

function detectImageExt(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return "webp";
  }
  return null;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return `${h}小时${rm}分${r}秒`;
  }
  return m > 0 ? `${m}分${String(r).padStart(2, "0")}秒` : `${r}秒`;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, code) => {
      const n = Number(code);
      return Number.isFinite(n) && n > 0 && n < 0x10ffff ? String.fromCodePoint(n) : "";
    });
}

function extractHtmlReadableSummary(html: string): { title: string; description: string; bodySnippet: string } {
  const titleMatch =
    html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i) ||
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const descMatch =
    html.match(/<meta[^>]+(?:property=["']og:description["']|name=["']description["'])[^>]+content=["']([^"']+)["']/i) ||
    html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+(?:property=["']og:description["']|name=["']description["'])/i);

  const title = decodeHtmlEntities((titleMatch?.[1] ?? "").replace(/\s+/g, " ").trim()).slice(0, 200);
  const description = decodeHtmlEntities((descMatch?.[1] ?? "").replace(/\s+/g, " ").trim()).slice(0, 500);

  const stripped = decodeHtmlEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
      .replace(/<\/(p|div|li|h[1-6]|tr|br|section|article)>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .split(/\r?\n/)
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line.length >= 2)
    .join("\n")
    .slice(0, 3200);

  return { title, description, bodySnippet: stripped };
}

const PURE_TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "spm_id_from",
  "from_spmid",
  "share_source",
  "share_medium",
  "share_plat",
  "share_session_id",
  "share_tag",
  "share_from",
  "share_times",
  "share_id",
  "share_copy_from",
  "bbid",
  "buvid",
  "vd_source",
  "unique_k",
  "is_story_h5",
  "plat_id",
  "xsec_source",
  "seid",
]);

const SHARE_TRACKING_PARAMS = new Set([
  "share_source",
  "share_medium",
  "share_plat",
  "share_session_id",
  "share_tag",
  "share_from",
  "share_times",
  "share_id",
  "share_copy_from",
  "bbid",
  "buvid",
  "vd_source",
  "unique_k",
]);

/** 剥离 B 站/小红书等分享链接附带的设备指纹与追踪参数（保留 p / xsec_token / bvid 等业务必需参数） */
export function stripTrackingUrlParams(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const u = new URL(trimmed);
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.searchParams.size === 0) {
      return trimmed;
    }
    let strippedShare = false;
    for (const k of [...u.searchParams.keys()]) {
      const low = k.toLowerCase();
      if (PURE_TRACKING_PARAMS.has(low)) {
        if (SHARE_TRACKING_PARAMS.has(low)) strippedShare = true;
        u.searchParams.delete(k);
      }
    }
    if (strippedShare) {
      for (const k of [...u.searchParams.keys()]) {
        if (k.toLowerCase() === "ts") u.searchParams.delete(k);
      }
    }
    return u.toString();
  } catch {
    return trimmed;
  }
}

export function normalizeCardTargetUrl(rawInput: string): string {
  const trimmed = rawInput.trim();
  if (!trimmed) return "";

  const bareBv = trimmed.match(/^(BV[0-9A-Za-z]{10})$/);
  if (bareBv) {
    return `https://www.bilibili.com/video/${bareBv[1]}`;
  }
  const bareAv = trimmed.match(/^av(\d+)$/i);
  if (bareAv) {
    return `https://www.bilibili.com/video/av${bareAv[1]}`;
  }

  const urlMatch = trimmed.match(
    /https?:\/\/(?:\[[0-9a-fA-F:.]+\]|[^\s)"'<>\]】/]+)[^\s)"'<>\]】]*/i,
  );
  if (urlMatch) {
    return stripTrackingUrlParams(urlMatch[0]!.replace(/\\\//g, "/"));
  }

  const embeddedBv = trimmed.match(/\b(BV[0-9A-Za-z]{10})\b/);
  if (embeddedBv) {
    return `https://www.bilibili.com/video/${embeddedBv[1]}`;
  }
  return "";
}

export class CardInspector {
  private readonly agentHomeDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly hostLookup: HostLookupFn;

  constructor(opts: {
    agentHomeDir: string;
    fetchImpl?: typeof fetch;
    hostLookup?: HostLookupFn;
  }) {
    this.agentHomeDir = path.resolve(opts.agentHomeDir);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.hostLookup = opts.hostLookup ?? defaultHostLookup;
  }

  private getScopeCacheDir(scopeKey: string): string {
    const dir = path.join(this.agentHomeDir, "media_cache", scopeToSafeDir(scopeKey));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async assertSafePublicUrl(rawUrl: string): Promise<URL> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`无效的卡片链接格式: ${rawUrl.slice(0, 80)}`);
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`安全边界拦截：仅允许 http/https 链接（拒绝 ${parsed.protocol}）`);
    }
    if (parsed.username || parsed.password) {
      throw new Error("安全边界拦截：拒绝包含认证凭据的 URL");
    }

    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (
      !host ||
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal")
    ) {
      throw new Error(`安全边界拦截：禁止访问本地或内网主机 (${host})`);
    }

    if (net.isIP(host)) {
      if (isBlockedIpAddress(host)) {
        throw new Error(`安全边界拦截：禁止访问内网或保留 IP (${host})`);
      }
      return parsed;
    }

    const ips = await this.hostLookup(host);
    if (!ips || ips.length === 0) {
      throw new Error(`无法解析卡片域名 DNS: ${host}`);
    }
    for (const ip of ips) {
      if (isBlockedIpAddress(ip)) {
        throw new Error(`安全边界拦截：域名 ${host} 解析到了内网或保留地址`);
      }
    }
    return parsed;
  }

  /** 手动逐跳校验 SSRF 的安全请求封装 */
  private async safeFetch(
    rawUrl: string,
    init: RequestInit = {},
    maxRedirects = 5,
  ): Promise<{ url: string; response: Response }> {
    let currentUrl = rawUrl;
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const checked = await this.assertSafePublicUrl(currentUrl);
      const resp = await this.fetchImpl(checked.toString(), {
        ...init,
        redirect: "manual",
        headers: {
          "User-Agent": DEFAULT_UA,
          ...(init.headers ?? {}),
        },
        signal: init.signal ?? AbortSignal.timeout(12_000),
      });

      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get("location");
        if (!loc) {
          return { url: checked.toString(), response: resp };
        }
        currentUrl = new URL(loc, checked).toString();
        continue;
      }
      return { url: checked.toString(), response: resp };
    }
    throw new Error("卡片链接重定向次数过多");
  }

  private async downloadBoundedBytes(
    rawUrl: string,
    maxBytes: number,
    headers: Record<string, string> = {},
    timeoutMs = 20_000,
  ): Promise<Buffer | null> {
    const { response } = await this.safeFetch(rawUrl, {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !response.body) return null;

    const lenHeader = Number(response.headers.get("content-length") ?? 0);
    if (lenHeader > maxBytes) {
      return null;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response.body) {
      const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += b.length;
      if (total > maxBytes) {
        return null;
      }
      chunks.push(b);
    }
    return Buffer.concat(chunks);
  }

  private extractBiliId(urlStr: string): { bvid?: string; aid?: number; page: number } | null {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    const isBiliDomain =
      host === "bilibili.com" ||
      host.endsWith(".bilibili.com") ||
      host === "b23.tv" ||
      host === "bili2233.cn";
    if (!isBiliDomain) return null;

    const page = Math.max(1, Number(parsed.searchParams.get("p") ?? 1) || 1);
    const bvMatch = urlStr.match(/\b(BV[0-9A-Za-z]{10})\b/);
    if (bvMatch) {
      return { bvid: bvMatch[1]!, page };
    }
    const avMatch = parsed.pathname.match(/\/video\/av(\d+)/i);
    if (avMatch) {
      return { aid: Number(avMatch[1]!), page };
    }
    const paramAid = parsed.searchParams.get("aid");
    if (paramAid && /^\d+$/.test(paramAid)) {
      return { aid: Number(paramAid), page };
    }
    return null;
  }

  async inspect(opts: CardInspectOptions): Promise<CardInspectResult> {
    const cleanUrl = normalizeCardTargetUrl(opts.url);
    if (!cleanUrl) {
      return { ok: false, text: "未找到有效的卡片 URL 或 BV 号" };
    }

    try {
      // 1. 先检查原链接是否直接含 BV/av，若是 b23.tv / bili2233.cn 短链则安全跟随重定向拿到真实目标 URL
      let resolvedUrl = cleanUrl;
      let biliId = this.extractBiliId(resolvedUrl);

      if (!biliId) {
        const parsedInit = await this.assertSafePublicUrl(cleanUrl);
        const initHost = parsedInit.hostname.toLowerCase();
        if (initHost === "b23.tv" || initHost === "bili2233.cn") {
          const { url: finalUrl } = await this.safeFetch(cleanUrl, {
            method: "GET",
            headers: { Referer: "https://www.bilibili.com/" },
          });
          resolvedUrl = finalUrl;
          biliId = this.extractBiliId(resolvedUrl);
        }
      }

      if (biliId) {
        return await this.inspectBilibiliVideo(biliId, opts);
      }

      // 2. 非 B 站分享卡片（新闻 / 知乎 / 公众号 / GitHub / 普通网页卡片）：安全抓取标题、描述与正文摘要
      const { url: finalWebUrl, response } = await this.safeFetch(cleanUrl, {
        headers: { Accept: "text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5" },
      });
      if (!response.ok) {
        return {
          ok: false,
          text: `打开卡片链接失败（HTTP ${response.status}）：${finalWebUrl}`,
        };
      }
      const ctype = (response.headers.get("content-type") ?? "").toLowerCase();
      if (!ctype.includes("text/") && !ctype.includes("json") && !ctype.includes("xml") && !ctype.includes("html")) {
        return {
          ok: false,
          text: `该卡片链接指向非网页/非 B 站媒体资源 (${ctype || "unknown"})：${finalWebUrl}`,
        };
      }

      const rawBuf = await this.downloadBoundedBytes(finalWebUrl, 512 * 1024);
      if (!rawBuf) {
        return { ok: false, text: `卡片网页体积过大或读取超时：${finalWebUrl}` };
      }
      const html = rawBuf.toString("utf8");
      const summary = extractHtmlReadableSummary(html);

      const lines = [
        `【网页分享卡片解析结果】`,
        `链接：${finalWebUrl}`,
        summary.title ? `标题：${summary.title}` : "",
        summary.description ? `摘要：${summary.description}` : "",
        summary.bodySnippet ? `\n正文内容提取：\n${summary.bodySnippet}` : "（该页面依赖前端脚本渲染，未提取到静态正文，必要时可结合 search_web 查证）",
      ].filter(Boolean);

      return { ok: true, text: lines.join("\n") };
    } catch (err) {
      return {
        ok: false,
        text: `解析分享卡片失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  private async inspectBilibiliVideo(
    target: { bvid?: string; aid?: number; page: number },
    opts: CardInspectOptions,
  ): Promise<CardInspectResult> {
    const biliHeaders = { Referer: "https://www.bilibili.com/" };
    const queryParam = target.bvid ? `bvid=${encodeURIComponent(target.bvid)}` : `aid=${target.aid}`;
    const { response: viewResp } = await this.safeFetch(
      `https://api.bilibili.com/x/web-interface/view?${queryParam}`,
      { headers: biliHeaders },
    );
    if (!viewResp.ok) {
      return { ok: false, text: `B 站视频详情接口请求失败 (HTTP ${viewResp.status})` };
    }
    const viewJson = (await viewResp.json()) as {
      code?: number;
      message?: string;
      data?: Record<string, any>;
    };
    if (viewJson.code !== 0 || !viewJson.data) {
      return {
        ok: false,
        text: `B 站视频不存在或不可见：${viewJson.message ?? `code=${viewJson.code}`}`,
      };
    }

    const d = viewJson.data;
    const bvid = String(d.bvid ?? target.bvid ?? "").trim();
    const aid = Number(d.aid ?? target.aid ?? 0);
    const pages: Array<Record<string, any>> = Array.isArray(d.pages) ? d.pages : [];
    const pageIdx = Math.min(Math.max(0, target.page - 1), Math.max(0, pages.length - 1));
    const chosenPage = pages[pageIdx];
    const cid = Number(chosenPage?.cid ?? d.cid ?? 0);
    const partDurationSec = Number(chosenPage?.duration ?? d.duration ?? 0);
    const totalDurationSec = Number(d.duration ?? partDurationSec);
    const title = String(d.title ?? "").trim();
    const ownerName = String(d.owner?.name ?? "未知UP主").trim();
    const desc = String(d.desc ?? "").trim();
    const picUrl = String(d.pic ?? "").replace(/^http:\/\//i, "https://");
    const stat = (d.stat ?? {}) as Record<string, number>;

    // 并行拉取置顶/高赞热评 + Player v2 (CC 字幕与 BGM)
    const [replySettled, playerSettled] = await Promise.allSettled([
      aid > 0
        ? this.safeFetch(
            `https://api.bilibili.com/x/v2/reply?type=1&oid=${aid}&sort=1&ps=5&nohot=0`,
            { headers: biliHeaders },
          ).then((r) => r.response.json())
        : Promise.resolve(null),
      bvid && cid
        ? this.safeFetch(
            `https://api.bilibili.com/x/player/v2?bvid=${encodeURIComponent(bvid)}&cid=${cid}`,
            { headers: biliHeaders },
          ).then((r) => r.response.json())
        : Promise.resolve(null),
    ]);

    const commentLines: string[] = [];
    if (replySettled.status === "fulfilled" && replySettled.value?.code === 0) {
      const rData = replySettled.value.data;
      const topMsg = String(rData?.upper?.top?.content?.message ?? "").trim();
      if (topMsg) {
        commentLines.push(`[UP主置顶] ${ownerName}: ${topMsg.slice(0, 260)}`);
      }
      const list: Array<Record<string, any>> =
        Array.isArray(rData?.hots) && rData.hots.length > 0
          ? rData.hots
          : Array.isArray(rData?.replies)
            ? rData.replies
            : [];
      for (const item of list.slice(0, 4)) {
        const uname = String(item?.member?.uname ?? "网友").trim();
        const likes = Number(item?.like ?? 0);
        const msg = String(item?.content?.message ?? "").replace(/\s+/g, " ").trim();
        if (msg) {
          commentLines.push(`- ${uname} (${likes}赞): ${msg.slice(0, 200)}`);
        }
      }
    }

    let bgmTitle = "";
    let subtitleSnippet = "";
    if (playerSettled.status === "fulfilled" && playerSettled.value?.code === 0) {
      const pData = playerSettled.value.data;
      bgmTitle = String(pData?.bgm_info?.music_title ?? "").trim();
      const subs: Array<Record<string, any>> = Array.isArray(pData?.subtitle?.subtitles)
        ? pData.subtitle.subtitles
        : [];
      const firstSubUrlRaw = String(subs[0]?.subtitle_url ?? "").trim();
      if (firstSubUrlRaw) {
        const subUrl = firstSubUrlRaw.startsWith("//") ? `https:${firstSubUrlRaw}` : firstSubUrlRaw;
        try {
          const subBuf = await this.downloadBoundedBytes(subUrl, 512 * 1024, biliHeaders, 8_000);
          if (subBuf) {
            const subJson = JSON.parse(subBuf.toString("utf8")) as {
              body?: Array<{ from?: number; content?: string }>;
            };
            if (Array.isArray(subJson.body) && subJson.body.length > 0) {
              subtitleSnippet = subJson.body
                .slice(0, 120)
                .map((line) => {
                  const sec = Math.floor(Number(line.from ?? 0));
                  const mm = String(Math.floor(sec / 60)).padStart(2, "0");
                  const ss = String(sec % 60).padStart(2, "0");
                  return `[${mm}:${ss}] ${String(line.content ?? "").trim()}`;
                })
                .join("\n")
                .slice(0, 3000);
            }
          }
        } catch {
          // ignore optional CC fetch failure
        }
      }
    }

    const cacheDir = this.getScopeCacheDir(opts.scopeKey);
    const safeTag = (bvid || `av${aid}`).replace(/[^a-zA-Z0-9_-]/g, "");
    let videoLocalPath = "";
    let degradeReason = "";

    // 中短视频多模态真看路径：拉取 360p 音画合一 MP4 落盘至当前会话专属 media_cache
    if (opts.metadataOnly) {
      degradeReason = "当前模型未读取视频画面或配音，仅可依据实际取得的文字和封面回答";
    } else if (cid > 0 && partDurationSec > 0 && partDurationSec <= opts.maxWatchDurationSec) {
      const cachedMp4 = path.join(cacheDir, `bili_${safeTag}_${cid}.mp4`);
      if (fs.existsSync(cachedMp4)) {
        const st = fs.statSync(cachedMp4);
        if (st.size > 1024 && st.size <= opts.maxWatchBytes) {
          videoLocalPath = cachedMp4;
        }
      }

      if (!videoLocalPath) {
        try {
          const playApi = `https://api.bilibili.com/x/player/playurl?bvid=${encodeURIComponent(bvid)}&cid=${cid}&qn=16&fnval=1&platform=html5`;
          const { response: playResp } = await this.safeFetch(playApi, { headers: biliHeaders });
          if (playResp.ok) {
            const playJson = (await playResp.json()) as {
              code?: number;
              data?: { durl?: Array<{ url?: string; size?: number }> };
            };
            const durl = playJson.data?.durl?.[0];
            const streamUrl = String(durl?.url ?? "").trim();
            const declaredSize = Number(durl?.size ?? 0);

            if (!streamUrl) {
              degradeReason = "该视频未开放免登录 MP4 直链（可能为付费/番剧/地区限制）";
            } else if (declaredSize > opts.maxWatchBytes) {
              degradeReason = `360p 视频体积 (${(declaredSize / 1048576).toFixed(1)}MB) 超过直看上限 (${(opts.maxWatchBytes / 1048576).toFixed(0)}MB)`;
            } else {
              const streamHost = new URL(streamUrl).hostname.toLowerCase();
              const allowedCdn = BILI_ALLOWED_CDN_SUFFIXES.some((suf) => streamHost.endsWith(suf));
              if (!allowedCdn) {
                degradeReason = `视频流域名不在受信任 B 站 CDN 白名单内 (${streamHost})`;
              } else {
                const mp4Buf = await this.downloadBoundedBytes(
                  streamUrl,
                  opts.maxWatchBytes,
                  biliHeaders,
                  22_000,
                );
                if (mp4Buf && isValidMp4Buffer(mp4Buf)) {
                  const tmpFile = `${cachedMp4}.${crypto.randomBytes(4).toString("hex")}.tmp`;
                  fs.writeFileSync(tmpFile, mp4Buf);
                  fs.renameSync(tmpFile, cachedMp4);
                  videoLocalPath = cachedMp4;
                } else {
                  degradeReason = "视频流下载超时或 MP4 文件头校验未通过";
                }
              }
            }
          }
        } catch (err) {
          degradeReason = `拉取视频流异常 (${err instanceof Error ? err.message : String(err)})`;
        }
      }
    } else if (partDurationSec > opts.maxWatchDurationSec) {
      degradeReason = `视频时长 ${formatDuration(partDurationSec)} 超过 ${formatDuration(opts.maxWatchDurationSec)} 全片直看阈值，已自动切换为省流文本+封面模式保护上下文额度`;
    }

    // 若未能落盘 MP4，顺手把高清封面落盘供需要看封面字时 read_file 查看
    let coverLocalPath = "";
    if (!videoLocalPath && picUrl) {
      try {
        const imgBuf = await this.downloadBoundedBytes(picUrl, 4 * 1024 * 1024, biliHeaders, 8_000);
        const ext = imgBuf ? detectImageExt(imgBuf) : null;
        if (imgBuf && ext) {
          const outCover = path.join(cacheDir, `bili_${safeTag}_cover.${ext}`);
          fs.writeFileSync(outCover, imgBuf);
          coverLocalPath = outCover;
        }
      } catch {
        // optional cover
      }
    }

    const headerLines = [
      `【B站视频卡片详情】`,
      `标题：${title}`,
      `UP主：${ownerName} | BV号：${bvid || `av${aid}`} | 时长：${formatDuration(partDurationSec)}${pages.length > 1 ? ` (当前P${pageIdx + 1}/共${pages.length}P，总长${formatDuration(totalDurationSec)})` : ""}`,
      `数据：${stat.view ?? 0}播放 · ${stat.like ?? 0}点赞 · ${stat.coin ?? 0}投币 · ${stat.favorite ?? 0}收藏 · ${stat.danmaku ?? 0}弹幕`,
      bgmTitle ? `识别BGM：${bgmTitle}` : "",
      desc && desc !== "-" ? `简介：${desc.slice(0, 800)}` : "",
    ].filter(Boolean);

    if (pages.length > 1) {
      const partList = pages
        .slice(0, 12)
        .map((p, i) => `P${i + 1}: ${String(p.part ?? "").trim()} (${formatDuration(Number(p.duration ?? 0))})`)
        .join(" | ");
      headerLines.push(`分P目录：${partList}${pages.length > 12 ? " ..." : ""}`);
    }

    if (subtitleSnippet) {
      headerLines.push(`\n【CC 字幕时间轴摘录】\n${subtitleSnippet}`);
    }

    if (commentLines.length > 0) {
      headerLines.push(`\n【置顶与高赞热评】\n${commentLines.join("\n")}`);
    }

    if (videoLocalPath) {
      headerLines.push(
        `\n【原片视频已就绪（含完整画面与配音）】\n请立即调用 read_file 读取以下本地 MP4 路径，亲自看完视频画面与字幕、听清 UP 主解说后再回答：\n${videoLocalPath}`,
      );
    } else {
      if (degradeReason) {
        headerLines.push(`\n【说明】${degradeReason}。请基于上方简介、字幕与置顶热评实事求是回答（不要假装自己逐帧看过了没下载成功的画面）。`);
      }
      if (coverLocalPath && !opts.metadataOnly) {
        headerLines.push(`如需查看视频封面大图，可调用 read_file 读取：\n${coverLocalPath}`);
      }
    }

    return {
      ok: true,
      text: headerLines.join("\n"),
      videoLocalPath: videoLocalPath || undefined,
      coverLocalPath: coverLocalPath || undefined,
    };
  }
}
