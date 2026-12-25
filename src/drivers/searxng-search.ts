import net from "node:net";
import { z } from "zod";
import { stripTrackingUrlParams } from "../qq/card-inspector.ts";
import { loopbackHttpRequest } from "../security/loopback-http.ts";

const SEARXNG_RESPONSE_SCHEMA = z.object({
  results: z.array(
    z.object({
      title: z.string().default(""),
      url: z.string().default(""),
      content: z.string().optional(),
      publishedDate: z.string().optional(),
    }),
  ),
});

// 与 Codex 搜索共享相同的公网隐私关键词边界：拒绝私密路径、凭据、内网 IP、长串 QQ/群号等进入搜索引擎
const PRIVATE_SEARCH_QUERY_PATTERNS = [
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\\]|:\/\/|%[0-9a-f]{2}/iu,
  /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/i,
  /(?:^|[^\w])(?:[a-z]:|~|\.{1,2})\/[\w.\p{L}]|\/(?:home|users|root|etc|var|tmp|opt|mnt|proc|sys|srv|usr|private)(?:\/|$)|\/[\w.-]+\/[\w.-]+|\b(?:agent-home|media_cache|\.codex|\.agents)\b|(?:^|[\s/\\])\.(?:ssh|env)\b/iu,
  /(?:QQ|Q群|群号|群聊|私聊|group|private|user_id|uin|企鹅|扣扣)\s*[:=#号]?\s*\d(?:[\s_-]*\d){4}|(?<!\d)(?!(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d))\d{8,}/i,
  /\b(?:localhost|intranet|[a-z0-9.-]+\.(?:local|lan|internal|localhost))\b|(?:\d{1,3}\.){3}\d{1,3}|::|(?:[a-f\d]{1,4}:){3}/i,
  /(?:authorization|bearer|cookie|api[-_ ]?key|token|secret|password|passwd|密钥|令牌|密码|口令|验证码)\s*(?:[:=]\s*\S|\s+[\w.+/-]{6,})/i,
  /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}|eyJ[\w-]+\.[\w-]+\.[\w-]+|[\w-]{32,}/i,
];

export function validatePublicSearchQuery(
  rawQuery: string,
  maxChars = 160,
): { ok: true; query: string } | { ok: false; reason: string } {
  const raw = String(rawQuery ?? "");
  if (raw.length > 2 * maxChars) {
    return { ok: false, reason: `搜索关键词过长（上限 ${maxChars} 字）` };
  }
  const query = raw.normalize("NFKC").trim();
  if (!query || [...query].length > maxChars || PRIVATE_SEARCH_QUERY_PATTERNS.some((re) => re.test(query))) {
    return {
      ok: false,
      reason: "仅允许 1–160 字的公开关键词，严禁将隐私、凭据、QQ 号、内网地址或本地路径发往搜索引擎",
    };
  }
  return { ok: true, query };
}

function sanitizePublicResultUrl(rawUrl: string): string | null {
  const clean = String(rawUrl ?? "").trim();
  if (!clean || clean.length > 1024 || !URL.canParse(clean)) return null;
  try {
    const u = new URL(clean);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password || u.port) {
      return null;
    }
    const host = u.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (
      !host.includes(".") ||
      net.isIP(host) !== 0 ||
      /(?:^|\.)(?:localhost|local|internal|lan|home|arpa|onion|invalid|test|qpic\.cn|qlogo\.cn|multimedia\.nt\.qq\.com\.cn)$/i.test(
        host,
      )
    ) {
      return null;
    }
    u.hash = "";
    return stripTrackingUrlParams(u.href);
  } catch {
    return null;
  }
}

export interface SearxngSearchItem {
  title: string;
  url: string;
  snippet: string;
  date?: string;
}

/**
 * 通过纯本机回环隔离请求器调用本机自建 SearXNG (`127.0.0.1:<port>/search?format=json`) 执行零配额公网检索：
 * - 端口仅由管理员本机配置决定，模型参数无法篡改端口或目标主机；
 * - 返回的链接与摘要全部经过公网安全清洗与截断，杜绝内网/鉴权链接混入上下文。
 */
export async function searxngWebSearch(opts: {
  port: number;
  query: string;
  maxResults?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<{ jsonText: string; items: SearxngSearchItem[] }> {
  const qCheck = validatePublicSearchQuery(opts.query);
  if (!qCheck.ok) {
    throw new Error(qCheck.reason);
  }
  const port = Math.floor(Number(opts.port));
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("本机 SearXNG 端口配置无效");
  }
  const maxResults = Math.min(8, Math.max(1, Math.floor(opts.maxResults ?? 6)));
  const timeoutSignal = AbortSignal.timeout(Math.max(2000, opts.timeoutMs ?? 12_000));
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;

  const url = `http://127.0.0.1:${port}/search?${new URLSearchParams({
    format: "json",
    q: qCheck.query,
  }).toString()}`;

  const resp = await loopbackHttpRequest({
    url,
    method: "GET",
    maxBytes: 512 * 1024,
    signal,
  });
  if (resp.status !== 200) {
    throw new Error(`本机 SearXNG 服务不可用 (HTTP ${resp.status})`);
  }

  let parsed: z.infer<typeof SEARXNG_RESPONSE_SCHEMA>;
  try {
    parsed = SEARXNG_RESPONSE_SCHEMA.parse(JSON.parse(resp.body.toString("utf8")));
  } catch {
    throw new Error("本机 SearXNG 返回格式无效（请确认已在 SearXNG settings.yml 中启用 json 格式输出）");
  }

  const seenUrls = new Set<string>();
  const items: SearxngSearchItem[] = [];
  for (const r of parsed.results) {
    const safeUrl = sanitizePublicResultUrl(r.url);
    const title = String(r.title ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, 180);
    if (!safeUrl || !title || seenUrls.has(safeUrl)) continue;
    seenUrls.add(safeUrl);
    const snippet = String(r.content ?? "")
      .replace(/[\r\n\t]+/g, " ")
      .trim()
      .slice(0, 320);
    const date = r.publishedDate ? String(r.publishedDate).trim().slice(0, 32) : undefined;
    items.push({ title, url: safeUrl, snippet, ...(date ? { date } : {}) });
    if (items.length >= maxResults) break;
  }

  if (items.length === 0) {
    throw new Error("本机 SearXNG 未检索到符合安全规范的公开网页结果");
  }

  const summary = items
    .map(
      (it, idx) =>
        `[${idx + 1}] ${it.title}${it.date ? ` (${it.date})` : ""}${it.snippet ? ` — ${it.snippet}` : ""}`,
    )
    .join("\n");
  const sources = items.map((it) => it.url);
  return {
    items,
    jsonText: JSON.stringify({
      provider: "Local SearXNG",
      summary,
      results: items,
      sources,
    }),
  };
}
