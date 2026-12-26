import { execFile } from "node:child_process";
import crypto from "node:crypto";
import dns from "node:dns";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import tls from "node:tls";
import { promisify } from "node:util";
import { detectOutboundCredentialLeak } from "../guard/outbound-guard.ts";
import { isBlockedIpAddress, type HostLookupFn } from "../qq/card-inspector.ts";
import { resolveFfmpegBinary } from "../qq/gif-motion-sheet.ts";
import {
  probeImageBufferDimensions,
  verifyImageStreamCompleteness,
} from "./image-provider.ts";

const execFileAsync = promisify(execFile);

export const MAX_PUBLIC_REF_IMAGE_BYTES = 12 * 1024 * 1024;
export const MAX_PUBLIC_REF_DIMENSION = 16_384;
export const MAX_PUBLIC_REF_PIXELS = 40_000_000;

const extraBlockedSubnets = new net.BlockList();
for (const cidr of [
  "192.0.2.0/24", // TEST-NET-1
  "192.88.99.0/24", // 6to4 relay
  "198.51.100.0/24", // TEST-NET-2
  "203.0.113.0/24", // TEST-NET-3
  "2001::/23",
  "2001:db8::/32",
  "2002::/16",
  "3fff::/20",
]) {
  const [ip, bits] = cidr.split("/");
  if (ip && bits) {
    extraBlockedSubnets.addSubnet(ip, Number(bits), net.isIP(ip) === 6 ? "ipv6" : "ipv4");
  }
}
const globalUnicastV6 = new net.BlockList();
globalUnicastV6.addSubnet("2000::", 3, "ipv6");

function isClashFakeIpv4(ip: string): boolean {
  const parts = ip.split(".").map((x) => Number(x));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  return parts[0] === 198 && (parts[1] === 18 || parts[1] === 19);
}

export function isStrictlyPublicImageIp(
  rawIp: string,
  opts?: { allowTestDocumentationIps?: boolean },
): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const fam = net.isIP(ip);
  if (fam === 4) {
    if (isBlockedIpAddress(ip)) return false;
    if (!opts?.allowTestDocumentationIps && extraBlockedSubnets.check(ip, "ipv4")) return false;
    return true;
  }
  if (fam === 6) {
    if (isBlockedIpAddress(ip)) return false;
    if (!globalUnicastV6.check(ip, "ipv6")) return false;
    if (!opts?.allowTestDocumentationIps && extraBlockedSubnets.check(ip, "ipv6")) return false;
    return true;
  }
  return false;
}

const SENSITIVE_QUERY_KEY_RE =
  /^(?:auth(?:orization)?|(?:access[_-]?)?token|api[_-]?key|rkey|password|passwd|secret|cookie|signature|sig|x-amz-.+|x-goog-.+)$/i;

/**
 * 校验公网参考图直链：
 * - 仅允许标准端口公网 HTTP(S) 链接（禁止非标端口、单段内网主机名、回环/局域网/保留段 IP）；
 * - 严禁携带 URL 账号密码、签名临时鉴权参数 (`token`/`rkey`/`sig`/`x-amz-*`) 或已知宿主密钥，防借出站请求外带凭据。
 */
export function validatePublicReferenceImageUrl(
  rawUrl: string,
  opts?: {
    knownSecrets?: readonly string[];
    allowTestDocumentationIps?: boolean;
  },
): string {
  const trimmed = String(rawUrl ?? "").trim();
  if (!trimmed || trimmed.length > 4096 || !/^https?:\/\//i.test(trimmed) || !URL.canParse(trimmed)) {
    throw new Error("网络参考图须使用合法的公网 HTTP(S) 图片直链");
  }
  const url = new URL(trimmed);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$|\.$/g, "");
  if (!host || url.port) {
    throw new Error("网络参考图须使用默认端口 (80/443) 的公网 HTTP(S) 图片直链");
  }
  if (net.isIP(host)) {
    if (!isStrictlyPublicImageIp(host, { allowTestDocumentationIps: opts?.allowTestDocumentationIps })) {
      throw new Error("安全边界拦截：禁止获取本机、内网或保留地址上的图片");
    }
  } else if (
    !host.includes(".") ||
    /(?:^|\.)(?:local|localhost|internal|lan|home|arpa)$/i.test(host)
  ) {
    throw new Error("安全边界拦截：禁止获取本机或局域网域名上的图片");
  }

  if (url.username || url.password) {
    throw new Error("参考图链接含鉴权凭据，请改用无需登录的公开图片直链");
  }
  for (const key of url.searchParams.keys()) {
    if (SENSITIVE_QUERY_KEY_RE.test(key)) {
      throw new Error(`参考图链接包含临时签名或敏感参数 (${key})，请换用公开图片直链`);
    }
  }

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new Error("网络参考图链接 URL 编码无效");
  }
  const combined = `${trimmed}\n${decoded}`;
  if (detectOutboundCredentialLeak(combined)) {
    throw new Error("参考图链接疑似包含敏感密钥或令牌，已拒绝请求");
  }
  if (opts?.knownSecrets) {
    for (const sec of opts.knownSecrets) {
      const cleanSec = String(sec ?? "").trim();
      if (cleanSec.length >= 6 && combined.includes(cleanSec)) {
        throw new Error("参考图链接包含内部配置凭据，已拒绝请求");
      }
    }
  }

  url.hash = "";
  return url.href;
}

const defaultLookup: HostLookupFn = async (hostname: string) => {
  const rows = await dns.promises.lookup(hostname, { all: true, verbatim: false });
  return rows.map((r) => r.address);
};

export type PinnedImageFetchFn = (
  url: URL,
  pinnedAddress: string,
  signal: AbortSignal,
  proxyUrl?: string,
) => Promise<Response>;

function openPinnedPublicImage(
  url: URL,
  pinnedAddress: string,
  signal: AbortSignal,
  proxyUrl?: string,
): Promise<Response> {
  // 若本机启用了 Clash/Mihomo TUN Fake-IP (198.18.0.0/15) 且显式配置了本机 HTTP 代理，则经本机 HTTP 代理隧道请求外网域名
  if (pinnedAddress.startsWith("proxy://") && proxyUrl) {
    const pUrl = new URL(proxyUrl);
    return new Promise((resolve, reject) => {
      if (url.protocol === "http:") {
        const req = http.request(
          {
            host: pUrl.hostname,
            port: Number(pUrl.port || 80),
            method: "GET",
            path: url.href,
            agent: false,
            signal,
            headers: {
              Host: url.host,
              Accept: "image/png,image/jpeg,image/webp,image/gif",
              "Accept-Encoding": "identity",
              "User-Agent": "qq-cortex-ref-fetcher/2.13",
            },
          },
          (res) => settleIncoming(res, resolve),
        );
        req.once("error", reject);
        req.end();
        return;
      }

      const connectReq = http.request({
        host: pUrl.hostname,
        port: Number(pUrl.port || 80),
        method: "CONNECT",
        path: `${url.hostname}:443`,
        agent: false,
        signal,
      });
      connectReq.once("error", reject);
      connectReq.once("connect", (connectRes, socket) => {
        if (connectRes.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`代理 CONNECT 失败 HTTP ${connectRes.statusCode ?? 502}`));
          return;
        }
        const tlsSocket = tls.connect({
          socket,
          servername: url.hostname,
        });
        const req = https.request(
          {
            host: url.hostname,
            path: `${url.pathname}${url.search}`,
            method: "GET",
            createConnection: () => tlsSocket,
            agent: false,
            signal,
            headers: {
              Host: url.host,
              Accept: "image/png,image/jpeg,image/webp,image/gif",
              "Accept-Encoding": "identity",
              "User-Agent": "qq-cortex-ref-fetcher/2.13",
            },
          },
          (res) => settleIncoming(res, resolve),
        );
        req.once("error", reject);
        req.end();
      });
      connectReq.end();
    });
  }

  return new Promise((resolve, reject) => {
    const client = url.protocol === "https:" ? https : http;
    const rawHost = url.hostname.replace(/^\[|\]$/g, "");
    const req = client.get(
      url,
      {
        agent: false,
        signal,
        hostname: pinnedAddress,
        servername: net.isIP(rawHost) ? undefined : rawHost,
        headers: {
          host: url.host,
          accept: "image/png,image/jpeg,image/webp,image/gif",
          "accept-encoding": "identity",
          "user-agent": "qq-cortex-ref-fetcher/2.13",
        },
      },
      (res) => settleIncoming(res, resolve),
    );
    req.once("error", reject);
  });
}

function settleIncoming(res: http.IncomingMessage, resolve: (r: Response) => void): void {
  const status = res.statusCode || 502;
  const headers = new Headers();
  for (const key of ["location", "content-length", "content-type"]) {
    const val = res.headers[key];
    if (typeof val === "string") headers.set(key, val);
  }
  if (status !== 200) {
    res.destroy();
  }
  resolve(
    new Response(status === 200 ? (Readable.toWeb(res) as ReadableStream<Uint8Array>) : null, {
      status,
      headers,
    }),
  );
}

async function resolvePinnedPublicAddress(opts: {
  hostname: string;
  signal: AbortSignal;
  hostLookup?: HostLookupFn;
  proxyUrl?: string;
  allowTestDocumentationIps?: boolean;
}): Promise<string> {
  const cleanHost = opts.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIP(cleanHost)) {
    if (!isStrictlyPublicImageIp(cleanHost, { allowTestDocumentationIps: opts.allowTestDocumentationIps })) {
      throw new Error("安全边界拦截：目标 IP 非公开公网地址");
    }
    return cleanHost;
  }
  const lookupFn = opts.hostLookup ?? defaultLookup;
  const addresses = await lookupFn(cleanHost);
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error("参考图域名 DNS 解析失败");
  }
  const publicHit = addresses.find((ip) =>
    isStrictlyPublicImageIp(ip, { allowTestDocumentationIps: opts.allowTestDocumentationIps }),
  );
  if (publicHit) return publicHit;

  if (opts.proxyUrl && addresses.every((ip) => isClashFakeIpv4(ip))) {
    return `proxy://${cleanHost}`;
  }
  throw new Error("安全边界拦截：参考图域名解析指向了内网或保留 IP 地址");
}

/**
 * 强制单帧重编码“洗图”：
 * - 校验原始字节流完整头尾魔数与像素尺寸上限 (`<= 16384px`, `<= 40MP`)；
 * - 剥离全部 EXIF / 文本块 / 潜藏元数据，限制最大边长 `<= 2048px`，重新编码为干净 RGBA PNG；
 * - 优先走 `ffmpeg` 固定解复用器，缺失 `ffmpeg` 时回退本机 Python Pillow 纯像素重建。
 */
export async function sanitizeImageBytesToCleanPng(
  rawBytes: Buffer,
  opts?: {
    signal?: AbortSignal;
    ffmpegBin?: string | null;
    pythonBin?: string;
  },
): Promise<{ pngBytes: Buffer; width: number; height: number; sourceFormat: string }> {
  const complete = verifyImageStreamCompleteness(rawBytes, { strict: true });
  if (!complete.ok) {
    throw new Error(`参考图完整性校验未通过：${complete.reason}`);
  }
  const dims = probeImageBufferDimensions(rawBytes);
  if (
    !dims ||
    dims.width <= 0 ||
    dims.height <= 0 ||
    Math.max(dims.width, dims.height) > MAX_PUBLIC_REF_DIMENSION ||
    dims.width * dims.height > MAX_PUBLIC_REF_PIXELS
  ) {
    throw new Error("参考图尺寸无效或超出 16384px / 4000 万像素安全上限");
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qqc-refimg-wash-"));
  const srcPath = path.join(tmpDir, `source.${complete.ext}`);
  const outPath = path.join(tmpDir, "washed.png");
  try {
    await fs.promises.writeFile(srcPath, rawBytes, { signal: opts?.signal });
    const ffmpegBin = opts?.ffmpegBin !== undefined ? opts.ffmpegBin : resolveFfmpegBinary();
    let encodedOk = false;

    if (ffmpegBin) {
      const demuxMap: Record<"png" | "jpg" | "webp" | "gif", string> = {
        png: "png_pipe",
        jpg: "jpeg_pipe",
        webp: "webp_pipe",
        gif: "gif",
      };
      try {
        await execFileAsync(
          ffmpegBin,
          [
            "-y",
            "-v",
            "error",
            "-xerror",
            "-protocol_whitelist",
            "file",
            "-f",
            demuxMap[complete.ext],
            "-i",
            srcPath,
            "-frames:v",
            "1",
            "-vf",
            "scale=min(2048\\,iw):min(2048\\,ih):force_original_aspect_ratio=decrease",
            "-map_metadata",
            "-1",
            "-pix_fmt",
            "rgba",
            outPath,
          ],
          {
            windowsHide: true,
            timeout: 15_000,
            signal: opts?.signal,
          },
        );
        encodedOk = fs.existsSync(outPath);
      } catch {
        encodedOk = false;
      }
    }

    if (!encodedOk) {
      const pyBin = opts?.pythonBin || process.env.QQ_CORTEX_PYTHON_BIN || "python";
      const pyCode = [
        "import sys",
        "from PIL import Image",
        "Image.MAX_IMAGE_PIXELS = 40000000",
        "im = Image.open(sys.argv[1])",
        "im.seek(0)",
        "rgba = im.convert('RGBA')",
        "rgba.thumbnail((2048, 2048), Image.Resampling.LANCZOS)",
        "clean = Image.frombytes('RGBA', rgba.size, rgba.tobytes())",
        "clean.save(sys.argv[2], format='PNG', optimize=False)",
      ].join("\n");
      try {
        await execFileAsync(pyBin, ["-I", "-c", pyCode, srcPath, outPath], {
          windowsHide: true,
          timeout: 15_000,
          signal: opts?.signal,
        });
        encodedOk = fs.existsSync(outPath);
      } catch {
        throw new Error("网络参考图重编码洗图失败（图像流损坏或缺少 ffmpeg/Pillow 解码器）");
      }
    }

    opts?.signal?.throwIfAborted();
    const outBytes = await fs.promises.readFile(outPath, { signal: opts?.signal });
    const outCheck = verifyImageStreamCompleteness(outBytes, { strict: true });
    const outDims = probeImageBufferDimensions(outBytes);
    if (!outCheck.ok || outCheck.ext !== "png" || !outDims) {
      throw new Error("参考图重编码后的 PNG 产物校验未通过");
    }
    return {
      pngBytes: outBytes,
      width: outDims.width,
      height: outDims.height,
      sourceFormat: complete.ext.toUpperCase(),
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

export interface FetchPublicReferenceImageOptions {
  url: string;
  outputDir: string;
  knownSecrets?: readonly string[];
  proxyUrl?: string;
  pythonBin?: string;
  ffmpegBin?: string | null;
  timeoutMs?: number;
  signal?: AbortSignal;
  hostLookup?: HostLookupFn;
  openFn?: PinnedImageFetchFn;
  allowTestDocumentationIps?: boolean;
}

export interface FetchPublicReferenceImageResult {
  localPath: string;
  width: number;
  height: number;
  sizeBytes: number;
  sourceFormat: string;
  finalUrl: string;
}

export async function fetchAndSanitizePublicReferenceImage(
  opts: FetchPublicReferenceImageOptions,
): Promise<FetchPublicReferenceImageResult> {
  const timeoutSig = AbortSignal.timeout(Math.max(3_000, opts.timeoutMs ?? 25_000));
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutSig]) : timeoutSig;
  const openFn = opts.openFn ?? openPinnedPublicImage;
  let currentTarget = opts.url;

  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted();
    const cleanHref = validatePublicReferenceImageUrl(currentTarget, {
      knownSecrets: opts.knownSecrets,
      allowTestDocumentationIps: opts.allowTestDocumentationIps,
    });
    const parsedUrl = new URL(cleanHref);
    const pinnedIp = await resolvePinnedPublicAddress({
      hostname: parsedUrl.hostname,
      signal,
      hostLookup: opts.hostLookup,
      proxyUrl: opts.proxyUrl,
      allowTestDocumentationIps: opts.allowTestDocumentationIps,
    });
    signal.throwIfAborted();

    const res = await openFn(parsedUrl, pinnedIp, signal, opts.proxyUrl);
    try {
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location");
        if (!loc || !URL.canParse(loc, parsedUrl)) {
          throw new Error("参考图重定向目标无效");
        }
        currentTarget = new URL(loc, parsedUrl).href;
        continue;
      }
      if (res.status !== 200 || !res.body) {
        throw new Error(`参考图获取失败 (HTTP ${res.status})`);
      }
      const cType = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
      if (cType && !/^(?:image\/(?:jpeg|jpg|png|gif|webp)|application\/octet-stream)$/.test(cType)) {
        throw new Error(`参考图链接未返回支持的图片类型 (${cType})`);
      }
      const declaredLen = Number(res.headers.get("content-length") ?? 0);
      if (Number.isFinite(declaredLen) && declaredLen > MAX_PUBLIC_REF_IMAGE_BYTES) {
        throw new Error("网络参考图体积超过 12 MiB 上限");
      }

      const chunks: Uint8Array[] = [];
      let total = 0;
      for await (const chunk of res.body) {
        signal.throwIfAborted();
        total += chunk.byteLength;
        if (total > MAX_PUBLIC_REF_IMAGE_BYTES) {
          throw new Error("网络参考图体积超过 12 MiB 上限");
        }
        chunks.push(chunk);
      }

      const rawBytes = Buffer.concat(chunks);
      const washed = await sanitizeImageBytesToCleanPng(rawBytes, {
        signal,
        ffmpegBin: opts.ffmpegBin,
        pythonBin: opts.pythonBin,
      });

      fs.mkdirSync(opts.outputDir, { recursive: true });
      const digest12 = crypto.createHash("sha256").update(washed.pngBytes).digest("hex").slice(0, 12);
      const destPath = path.join(opts.outputDir, `webref_${digest12}.png`);
      const tmpFile = `${destPath}.tmp_${process.pid}_${crypto.randomBytes(3).toString("hex")}`;
      fs.writeFileSync(tmpFile, washed.pngBytes);
      fs.renameSync(tmpFile, destPath);

      return {
        localPath: destPath,
        width: washed.width,
        height: washed.height,
        sizeBytes: washed.pngBytes.length,
        sourceFormat: washed.sourceFormat,
        finalUrl: parsedUrl.href,
      };
    } finally {
      await res.body?.cancel().catch(() => {});
    }
  }

  throw new Error("网络参考图重定向次数过多（超过 3 跳）");
}

const UUID_CONV_RE = /^[a-z0-9][a-z0-9_-]{7,80}$/i;

export function parseImagePathsToolArgument(rawValue: unknown): string[] | null {
  if (rawValue == null) return [];
  if (Array.isArray(rawValue)) {
    return rawValue.every((item) => typeof item === "string")
      ? rawValue.map((s) => s.trim()).filter(Boolean)
      : null;
  }
  if (typeof rawValue === "string") {
    const trimmed = rawValue.trim();
    if (!trimmed) return [];
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (Array.isArray(parsed) && parsed.every((item) => typeof item === "string")) {
        return parsed.map((s) => s.trim()).filter(Boolean);
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function normalizeComparableFilePath(filePath: string, baseDir?: string): string {
  const resolved = baseDir ? path.resolve(baseDir, filePath) : path.resolve(filePath);
  let real = resolved;
  try {
    if (fs.existsSync(resolved)) {
      real = fs.realpathSync(resolved);
    }
  } catch {
    real = resolved;
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}

export interface ReferenceInputAuditResult {
  status: "passed" | "partial" | "missing" | "unknown";
  expectedPaths: string[];
  submittedPaths: string[];
  matchedCount: number;
}

function extractGenerateImageCallsFromTranscript(
  transcriptPath: string,
  sinceMs: number,
  childConvIdsOut?: Set<string>,
): { sawDrawCall: boolean; lastImagePaths: string[] | null } {
  try {
    const st = fs.lstatSync(transcriptPath);
    if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1 || st.size <= 0 || st.size > 4 * 1024 * 1024) {
      return { sawDrawCall: false, lastImagePaths: null };
    }
    if (sinceMs > 0 && st.mtimeMs < sinceMs - 5000) {
      return { sawDrawCall: false, lastImagePaths: null };
    }
    const lines = fs.readFileSync(transcriptPath, "utf8").trim().split(/\r?\n/);
    let sawDrawCall = false;
    let lastImagePaths: string[] | null = null;

    for (const line of lines) {
      if (!line) continue;
      // 提取可能派生出的 image-generator 子会话 ID
      if (childConvIdsOut && (line.includes("image-generator") || line.includes("conversationId") || line.includes("conversation_id"))) {
        for (const m of line.matchAll(/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/gi)) {
          childConvIdsOut.add(m[0]);
        }
      }
      if (!line.includes("generate_image") && !line.includes("qq_draw_fallback")) continue;
      let row: Record<string, unknown>;
      try {
        row = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const calls = row.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const item of calls) {
        const call = item as { name?: string; args?: Record<string, unknown> };
        if (call?.name === "generate_image" && call.args) {
          sawDrawCall = true;
          const parsed = parseImagePathsToolArgument(
            call.args.ImagePaths ?? call.args.imagePaths ?? call.args.FilePaths,
          );
          if (parsed !== null) {
            lastImagePaths = parsed;
          }
        } else if (call?.name === "call_mcp_tool" && call.args) {
          const mcpTool = String(call.args.ToolName ?? "").replace(/^"|"$/g, "");
          if (mcpTool === "qq_draw_fallback") {
            sawDrawCall = true;
            const rawArgsStr = String(call.args.Arguments ?? "");
            try {
              const mcpArgs = JSON.parse(rawArgsStr) as Record<string, unknown>;
              const multi = parseImagePathsToolArgument(mcpArgs.reference_image_paths);
              const single =
                typeof mcpArgs.reference_image_path === "string" && mcpArgs.reference_image_path.trim()
                  ? [mcpArgs.reference_image_path.trim()]
                  : [];
              lastImagePaths = multi && multi.length > 0 ? multi : single;
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
    return { sawDrawCall, lastImagePaths };
  } catch {
    return { sawDrawCall: false, lastImagePaths: null };
  }
}

/**
 * 事后铁证核验：读取后台生图会话及嵌套 `image-generator` 子代理的 `transcript.jsonl`，
 * 加上运行时 `PreToolGuard` / `qq_draw_fallback` 实录，核对模型在调用生图工具时是否**真正将预期参考图传入了 `ImagePaths`**。
 */
export function auditReferenceImageInputs(opts: {
  expectedReferencePaths: readonly string[];
  runtimeSubmittedPaths?: readonly string[];
  sawRuntimeDrawAttempt?: boolean;
  brainRoots?: readonly string[];
  conversationIds?: readonly string[];
  cwd?: string;
  sinceMs?: number;
}): ReferenceInputAuditResult {
  const expectedNormMap = new Map<string, string>();
  for (const p of opts.expectedReferencePaths) {
    const clean = String(p ?? "").trim();
    if (!clean) continue;
    expectedNormMap.set(normalizeComparableFilePath(clean, opts.cwd), clean);
  }
  const expectedPaths = [...expectedNormMap.values()];
  if (expectedPaths.length === 0) {
    return { status: "passed", expectedPaths: [], submittedPaths: [], matchedCount: 0 };
  }

  let submittedRaw: string[] | null =
    opts.sawRuntimeDrawAttempt && Array.isArray(opts.runtimeSubmittedPaths)
      ? [...opts.runtimeSubmittedPaths]
      : null;

  const roots = opts.brainRoots ?? [
    path.join(os.homedir(), ".gemini", "antigravity-cli", "brain"),
    path.join(os.homedir(), ".gemini", "antigravity", "brain"),
  ];
  const discoveredChildIds = new Set<string>();
  const queueIds = [...(opts.conversationIds ?? [])].filter((id) => UUID_CONV_RE.test(id));
  const visitedIds = new Set<string>();

  while (queueIds.length > 0) {
    const cid = queueIds.shift()!;
    if (visitedIds.has(cid)) continue;
    visitedIds.add(cid);
    for (const root of roots) {
      const tFile = path.join(root, cid, ".system_generated", "logs", "transcript.jsonl");
      if (!fs.existsSync(tFile)) continue;
      const hit = extractGenerateImageCallsFromTranscript(
        tFile,
        opts.sinceMs ?? 0,
        discoveredChildIds,
      );
      if (hit.sawDrawCall && hit.lastImagePaths !== null) {
        submittedRaw = hit.lastImagePaths;
      }
    }
    for (const childId of discoveredChildIds) {
      if (!visitedIds.has(childId) && visitedIds.size + queueIds.length < 8) {
        queueIds.push(childId);
      }
    }
  }

  if (submittedRaw === null) {
    return { status: "unknown", expectedPaths, submittedPaths: [], matchedCount: 0 };
  }

  const submittedNormSet = new Set(
    submittedRaw.map((p) => normalizeComparableFilePath(p, opts.cwd)),
  );
  let matchedCount = 0;
  for (const expNorm of expectedNormMap.keys()) {
    if (submittedNormSet.has(expNorm)) {
      matchedCount += 1;
    }
  }

  const status: ReferenceInputAuditResult["status"] =
    matchedCount === 0
      ? "missing"
      : matchedCount >= Math.min(3, expectedNormMap.size)
        ? "passed"
        : "partial";

  return {
    status,
    expectedPaths,
    submittedPaths: submittedRaw,
    matchedCount,
  };
}
