import http from "node:http";

export interface LoopbackHttpOptions {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: Buffer | string;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface LoopbackHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isStrictLoopbackHttpUrl(rawUrl: string): boolean {
  const clean = String(rawUrl ?? "").trim();
  if (!clean || !URL.canParse(clean)) return false;
  const u = new URL(clean);
  if (u.protocol !== "http:") return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) return false;
  const port = Number(u.port || 80);
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 纯本机回环隔离 HTTP 请求器（对标 Pot `loopback.ts`）：
 * - 强制锁定本机回环网卡（`127.0.0.1` / `::1`），拒绝任何外部域名、重定向（3xx 不跟随）、URL 鉴权信息；
 * - 显式使用 `node:http.request({ agent: false })`，100% 绕过全局 `HTTP_PROXY` / `--use-env-proxy` 代理劫持；
 * - 强制 `maxHeaderSize: 16384` 与流式响应体 `maxBytes` 双重上限熔断。
 */
export function loopbackHttpRequest(opts: LoopbackHttpOptions): Promise<LoopbackHttpResponse> {
  if (!isStrictLoopbackHttpUrl(opts.url)) {
    return Promise.reject(new Error("LOOPBACK_BLOCKED: 目标地址不是合法的本机回环 HTTP 端点"));
  }
  const u = new URL(opts.url);
  const rawHost = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const hostname = rawHost === "::1" ? "::1" : "127.0.0.1";
  const port = Number(u.port || 80);
  const pathWithQuery = `${u.pathname || "/"}${u.search || ""}`;
  const maxBytes = Math.max(1024, opts.maxBytes ?? 512 * 1024);
  const payload =
    opts.body === undefined
      ? undefined
      : Buffer.isBuffer(opts.body)
        ? opts.body
        : Buffer.from(String(opts.body), "utf8");
  const method = opts.method ?? (payload ? "POST" : "GET");
  const headers: Record<string, string | number> = { ...(opts.headers ?? {}) };
  if (payload) {
    headers["Content-Length"] = payload.byteLength;
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }

  return new Promise<LoopbackHttpResponse>((resolve, reject) => {
    opts.signal?.throwIfAborted?.();
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const req = http.request(
      {
        hostname,
        port,
        path: pathWithQuery,
        method,
        headers,
        agent: false,
        maxHeaderSize: 16384,
        signal: opts.signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        // 严禁跟随任何 3xx 重定向跳转出本机回环
        if (status >= 300 && status < 400) {
          res.destroy();
          fail(new Error(`LOOPBACK_REDIRECT_BLOCKED: HTTP ${status}`));
          return;
        }
        const declaredLen = Number(res.headers["content-length"] ?? 0);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          res.destroy();
          fail(new Error(`LOOPBACK_TOO_LARGE: ${declaredLen} > ${maxBytes}`));
          return;
        }

        const chunks: Buffer[] = [];
        let received = 0;
        res.on("error", fail);
        res.on("data", (chunk: Buffer) => {
          received += chunk.length;
          if (received > maxBytes) {
            res.destroy();
            fail(new Error(`LOOPBACK_TOO_LARGE: > ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status,
            headers: res.headers,
            body: Buffer.concat(chunks, received),
          });
        });
      },
    );

    req.on("error", fail);
    req.end(payload);
  });
}
