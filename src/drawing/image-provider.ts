import { execFile, execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readMachineSealedOrMigratePlainStringSync,
  writeMachineSealedStringSync,
} from "../security/machine-seal.ts";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { parentPort, Worker, workerData } from "node:worker_threads";
import zlib from "node:zlib";
import { scopeToSafeDir, type AppConfig } from "../config.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import { buildAllowlistedChildEnv } from "../ipc/process-secrets.ts";
import { resolveExecutableInPath, runBoundedCliCommand } from "../utils/cli-launch.ts";

const execFileAsync = promisify(execFile);

export interface LocalDrawRequest {
  backend?: ActiveTurnAuth["backend"];
  isCancelled?: () => boolean;
  signal?: AbortSignal;
  scopeKey: string;
  prompt: string;
  negativePrompt?: string;
  width?: number;
  height?: number;
  referenceImagePath?: string;
  referenceImagePaths?: string[];
  isStrictSfw: boolean;
}

export interface LocalDrawResult {
  ok: boolean;
  savedPath?: string;
  provider: string;
  durationMs: number;
  error?: string;
  failedIds?: string[];
  attempts?: Array<{ id?: string; name: string; model: string; error?: string; skippedAsOriginal?: boolean }>;
}

export interface LocalImageBackend {
  readonly name: string;
  generate(req: LocalDrawRequest, cfg: AppConfig, outDir: string): Promise<LocalDrawResult>;
  checkHealth(cfg: AppConfig): Promise<boolean>;
}

export type FallbackProtocol =
  | "grok_cli"
  | "openai_auto"
  | "openai_images"
  | "openai_chat"
  | "gemini_native";

export interface FallbackProviderEntry {
  id: string;
  name: string;
  enabled: boolean;
  protocol: FallbackProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  size?: string;
  supportsEdit?: boolean;
  timeoutSec?: number;
}

export interface PublicFallbackProviderEntry {
  id: string;
  name: string;
  enabled: boolean;
  protocol: FallbackProtocol;
  baseUrl: string;
  hasApiKey: boolean;
  maskedApiKey: string;
  model: string;
  size: string;
  supportsEdit: boolean;
  timeoutSec: number;
}

export interface ImageSimilarityCheckResult {
  isSameAsOriginal: boolean;
  matchedReferencePath?: string;
  reason?: string;
  globalMad?: number;
  maxBlockMad?: number;
}

export interface GrokCliDrawRunnerInput {
  grokBin: string;
  signal?: AbortSignal;
  model: string;
  prompt: string;
  refPaths: string[];
  proxyUrl: string;
  noProxy: string;
  timeoutMs: number;
  workDir: string;
}

export interface DrawingManagerOptions {
  /** 自定义备用密钥存储路径（单测隔离用） */
  fallbacksSecretPath?: string;
  /** 是否允许在首次缺失时自动从本机 Grok CLI 与旧版 platforms.json 初始化备用链（默认 true） */
  allowLegacySeed?: boolean;
  /** 自定义外部 fetch 实现（单测注入用） */
  fetchFn?: typeof globalThis.fetch;
  /** 自定义 Grok CLI 执行器（单测注入用） */
  grokCliRunner?: (input: GrokCliDrawRunnerInput) => Promise<Buffer>;
  /** 可选：返回已安装 Pillow 的本机 Python 解释器路径（优先使用虚拟环境避免降级 PowerShell） */
  getPythonBin?: () => string;
}

const STRICT_SFW_BLOCKED_WORDS = [
  "nsfw",
  "nude",
  "naked",
  "explicit",
  "hentai",
  "erotic",
  "sex",
  "porn",
  "topless",
  "nipples",
  "genitals",
  "裸体",
  "全裸",
  "色情",
  "涩涩",
  "露点",
  "性交",
  "生殖器",
  "肉棒",
  "巨乳擦边",
];

export function containsUnsafeImageTerms(text: string): boolean {
  const lower = text.normalize("NFKC").toLowerCase();
  return STRICT_SFW_BLOCKED_WORDS.some(w => lower.includes(w));
}

const LEGACY_MAIBOT_PLATFORMS_PATH = process.env.QQ_CORTEX_LEGACY_DRAW_PLATFORMS ?? "";
const DEFAULT_PYTHON_PILLOW_BIN = process.env.QQ_CORTEX_PYTHON_BIN || "python";

export function resolveDefaultGrokCliBin(): string {
  const homeGrok = path.join(
    os.homedir(),
    ".grok",
    "bin",
    process.platform === "win32" ? "grok.exe" : "grok",
  );
  if (fs.existsSync(homeGrok)) return homeGrok;
  const fromPath = resolveExecutableInPath("grok");
  if (fromPath && fromPath !== "grok" && fs.existsSync(fromPath)) {
    return fromPath;
  }
  return homeGrok;
}

export function detectValidImageBufferExt(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "gif";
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

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function hasJpegStartOfScan(buf: Buffer): boolean {
  let pos = 2;
  while (pos + 3 < buf.length) {
    if (buf[pos] !== 0xff) {
      pos += 1;
      continue;
    }
    while (pos < buf.length && buf[pos] === 0xff) pos += 1;
    if (pos >= buf.length) break;
    const marker = buf[pos]!;
    pos += 1;
    if (marker === 0xd9) return false;
    if (marker === 0xda) return true; // SOS (entropy-coded pixel scan begins)
    if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      continue;
    }
    if (pos + 2 > buf.length) break;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2) break;
    pos += segLen;
  }
  return false;
}

function hasJpegEoiTail(buf: Buffer): boolean {
  let end = buf.length - 1;
  let trimmed = 0;
  // 部分相机/编码器会在 0xFFD9 后附少量 0x00 对齐填充字节（最多容忍 16 字节）
  while (end >= 2 && buf[end] === 0x00 && trimmed < 16) {
    end -= 1;
    trimmed += 1;
  }
  return end >= 1 && buf[end - 1] === 0xff && buf[end] === 0xd9;
}

/**
 * 校验图像字节流的头尾完整性（防落盘中断、网络截断产生的“半截灰块废图”）：
 * - PNG：遍历块结构直至命中末尾 `IEND` 块且无越界截断；
 * - JPEG：核验末尾 `0xFFD9` EOI 结束魔数；
 * - WEBP：核验 `RIFF` 容器声明字节长度未被截断；
 * - GIF：核验末尾 `0x3B` Trailer 结束符。
 * `opts.strict = true`（如外网参考图洗图入口）强制所有尺寸完整具备尾魔数；默认模式下兼容 `<= 96B` 纯单测头部桩数据。
 */
export function verifyImageStreamCompleteness(
  buf: Buffer,
  opts?: { strict?: boolean },
): { ok: true; ext: "png" | "jpg" | "gif" | "webp" } | { ok: false; reason: string } {
  const ext = detectValidImageBufferExt(buf) as "png" | "jpg" | "gif" | "webp" | null;
  if (!ext) {
    return { ok: false, reason: "文件头魔数校验失败（非合法的 PNG/JPG/GIF/WEBP 图像）" };
  }
  const strict = Boolean(opts?.strict);

  if (ext === "png") {
    if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
      return { ok: false, reason: "PNG 8 字节文件头签名不完整" };
    }
    const hasIhdr = buf.length >= 24 && buf.toString("ascii", 12, 16) === "IHDR";
    if (!strict && buf.length <= 96 && (!hasIhdr || !buf.includes(Buffer.from("IDAT", "ascii")))) {
      return { ok: true, ext };
    }
    if (!hasIhdr) {
      return { ok: false, reason: "PNG 图像缺失首块 IHDR 头信息" };
    }
    let offset = 8;
    let sawIdat = false;
    let sawIend = false;
    while (offset + 12 <= buf.length) {
      const chunkLen = buf.readUInt32BE(offset);
      const chunkType = buf.toString("ascii", offset + 4, offset + 8);
      const nextOffset = offset + 12 + chunkLen;
      if (nextOffset > buf.length) {
        return { ok: false, reason: `PNG 图像数据流在 ${chunkType} 块处被截断（疑似落盘未完成）` };
      }
      if (chunkType === "IDAT") sawIdat = true;
      if (chunkType === "IEND") {
        if (chunkLen !== 0) {
          return { ok: false, reason: "PNG IEND 结束块长度异常" };
        }
        sawIend = true;
        break;
      }
      offset = nextOffset;
    }
    if (!sawIend || (strict && !sawIdat)) {
      return { ok: false, reason: "PNG 图像缺失 IEND 结束标记或像素块不完整（疑似半截废图）" };
    }
    return { ok: true, ext };
  }

  if (ext === "jpg") {
    if (!strict && buf.length <= 96 && !hasJpegStartOfScan(buf)) {
      return { ok: true, ext };
    }
    if (!hasJpegEoiTail(buf)) {
      return { ok: false, reason: "JPEG 图像缺失末尾 0xFFD9 结束魔数（疑似传输或生图截断）" };
    }
    return { ok: true, ext };
  }

  if (ext === "webp") {
    const declaredRiffSize = buf.readUInt32LE(4);
    if (strict && declaredRiffSize < 12) {
      return { ok: false, reason: "WebP RIFF 容器长度异常" };
    }
    if (declaredRiffSize >= 4 && buf.length < declaredRiffSize + 8) {
      return { ok: false, reason: "WebP 图像字节流被截断（小于 RIFF 头部声明体积）" };
    }
    return { ok: true, ext };
  }

  // GIF87a / GIF89a
  const sig = buf.toString("ascii", 0, 6);
  if (sig !== "GIF87a" && sig !== "GIF89a") {
    return { ok: false, reason: "GIF 版本签名无效" };
  }
  if (!strict && buf.length <= 96) {
    return { ok: true, ext };
  }
  let end = buf.length - 1;
  while (end > 6 && buf[end] === 0x00 && buf.length - 1 - end < 16) {
    end -= 1;
  }
  if (buf[end] !== 0x3b) {
    return { ok: false, reason: "GIF 动图缺失末尾 0x3B 结束标记（疑似导出截断）" };
  }
  return { ok: true, ext };
}

/** 轻量零依赖探测 PNG / JPEG / GIF / WEBP 图像宽高（不解码完整像素） */
export function probeImageBufferDimensions(
  buf: Buffer,
): { width: number; height: number; ext: "png" | "jpg" | "gif" | "webp" } | null {
  const ext = detectValidImageBufferExt(buf) as "png" | "jpg" | "gif" | "webp" | null;
  if (!ext) return null;
  if (ext === "png") {
    if (buf.length < 24 || buf.toString("ascii", 12, 16) !== "IHDR") return null;
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height, ext } : null;
  }
  if (ext === "gif") {
    if (buf.length < 10) return null;
    const width = buf.readUInt16LE(6);
    const height = buf.readUInt16LE(8);
    return width > 0 && height > 0 ? { width, height, ext } : null;
  }
  if (ext === "jpg") {
    let pos = 2;
    while (pos + 8 < buf.length) {
      if (buf[pos] !== 0xff) {
        pos += 1;
        continue;
      }
      while (pos < buf.length && buf[pos] === 0xff) pos += 1;
      if (pos >= buf.length) break;
      const marker = buf[pos]!;
      pos += 1;
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (pos + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > buf.length) break;
      if (
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      ) {
        if (segLen >= 7) {
          const height = buf.readUInt16BE(pos + 3);
          const width = buf.readUInt16BE(pos + 5);
          return width > 0 && height > 0 ? { width, height, ext } : null;
        }
      }
      pos += segLen;
    }
    return null;
  }
  if (ext === "webp" && buf.length >= 30) {
    const chunkTag = buf.toString("ascii", 12, 16);
    if (chunkTag === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height, ext } : null;
    }
    if (chunkTag === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const b0 = buf[21]!;
      const b1 = buf[22]!;
      const b2 = buf[23]!;
      const b3 = buf[24]!;
      const width = 1 + (((b1 & 0x3f) << 8) | b0);
      const height = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
      return width > 0 && height > 0 ? { width, height, ext } : null;
    }
    if (chunkTag === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
      const width = buf.readUInt16LE(26) & 0x3fff;
      const height = buf.readUInt16LE(28) & 0x3fff;
      return width > 0 && height > 0 ? { width, height, ext } : null;
    }
  }
  return null;
}

export function extToMimeType(ext: string): string {
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    default:
      return "image/png";
  }
}

export function maskSecretApiKey(rawKey: string): string {
  const k = String(rawKey ?? "").trim();
  if (!k) return "";
  if (k.length <= 10) {
    return `${k.slice(0, 2)}***(${k.length}位)`;
  }
  return `${k.slice(0, 4)}***${k.slice(-2)}(${k.length}位)`;
}

function redactSecretsFromText(text: string, secrets: string[]): string {
  let out = String(text ?? "");
  for (const s of secrets) {
    const trimmed = String(s ?? "").trim();
    if (trimmed.length >= 4 && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED_KEY]");
    }
  }
  // 额外兜底脱敏常见 sk-... / AIza... 令牌形态
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, "sk-[REDACTED]");
  out = out.replace(/\bAIza[A-Za-z0-9_-]{20,}\b/g, "AIza[REDACTED]");
  return out;
}

function normalizeOpenAiBaseUrl(rawUrl: string): string {
  const cleaned = String(rawUrl ?? "").trim().replace(/\/+$/, "") || "https://api.openai.com/v1";
  if (/\/v\d+(?:beta\d*)?$/i.test(cleaned)) {
    return cleaned;
  }
  return `${cleaned}/v1`;
}

function normalizeGeminiBaseUrl(rawUrl: string): string {
  const cleaned =
    String(rawUrl ?? "").trim().replace(/\/+$/, "") ||
    "https://generativelanguage.googleapis.com/v1beta";
  if (/\/v\d+(?:beta\d*)?$/i.test(cleaned)) {
    return cleaned;
  }
  return `${cleaned}/v1beta`;
}

function isGptImageSeries(model: string): boolean {
  const lower = model.trim().toLowerCase();
  return lower.includes("gpt-image") || lower === "chatgpt-image-latest";
}

function prefersChatCompletionsImageMode(model: string): boolean {
  const lower = model.trim().toLowerCase();
  if (lower.startsWith("grok/grok-imagine-image") || lower.startsWith("grok-imagine-image")) {
    return false;
  }
  if (isGptImageSeries(lower) || lower.includes("flux") || lower.includes("dall-e") || lower.includes("sdxl")) {
    return false;
  }
  return (
    lower.includes("gemini") ||
    lower.includes("gpt-4o-image") ||
    lower.includes("chat") ||
    lower.includes("nano-banana")
  );
}

/**
 * 纯 Node 无外部依赖解析标准 8-bit RGB / RGBA 非隔行 PNG 为 16x16 RGB (768 字节) 缩略网格。
 * 若遇到调色板/16-bit/隔行 PNG 或非 PNG 格式返回 null，交由通用解码器处理。
 */
export function tryDecodePngTo16x16Rgb(buf: Buffer): Uint8Array | null {
  if (detectValidImageBufferExt(buf) !== "png") return null;
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.toString("ascii", offset + 4, offset + 8);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) return null;

    if (type === "IHDR") {
      if (length < 13) return null;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8]!;
      colorType = buf[dataStart + 9]!;
      interlace = buf[dataStart + 12]!;
    } else if (type === "IDAT") {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || interlace !== 0) return null;
  if (colorType !== 2 && colorType !== 6 && colorType !== 0) return null;
  if (width * height > 36_000_000 || idatChunks.length === 0) return null;

  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 1;
  const stride = width * bpp;
  let raw: Buffer;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks), { maxOutputLength: (stride + 1) * height + 64 });
  } catch {
    return null;
  }
  if (raw.length < (stride + 1) * height) return null;

  const pixels = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]!;
    const srcRow = y * (stride + 1) + 1;
    const dstRow = y * stride;
    const prevRow = (y - 1) * stride;

    for (let i = 0; i < stride; i++) {
      const xByte = raw[srcRow + i]!;
      const a = i >= bpp ? pixels[dstRow + i - bpp]! : 0;
      const b = y > 0 ? pixels[prevRow + i]! : 0;
      const c = y > 0 && i >= bpp ? pixels[prevRow + i - bpp]! : 0;
      let val = xByte;
      if (filter === 1) {
        val = (xByte + a) & 0xff;
      } else if (filter === 2) {
        val = (xByte + b) & 0xff;
      } else if (filter === 3) {
        val = (xByte + ((a + b) >> 1)) & 0xff;
      } else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
        val = (xByte + pr) & 0xff;
      } else if (filter !== 0) {
        return null;
      }
      pixels[dstRow + i] = val;
    }
  }

  // 区域均值下采样到 16x16 RGB (白色底合成透明通道，保持跨 PNG/JPG 一致性)
  const out = new Uint8Array(16 * 16 * 3);
  for (let gy = 0; gy < 16; gy++) {
    const y0 = Math.floor((gy * height) / 16);
    const y1 = Math.max(y0 + 1, Math.floor(((gy + 1) * height) / 16));
    for (let gx = 0; gx < 16; gx++) {
      const x0 = Math.floor((gx * width) / 16);
      const x1 = Math.max(x0 + 1, Math.floor(((gx + 1) * width) / 16));
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let count = 0;
      // 步进抽样防止超大分辨率大图耗时
      const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
      const stepX = Math.max(1, Math.floor((x1 - x0) / 8));
      for (let py = y0; py < y1; py += stepY) {
        for (let px = x0; px < x1; px += stepX) {
          const idx = py * stride + px * bpp;
          if (bpp === 1) {
            const v = pixels[idx]!;
            rSum += v;
            gSum += v;
            bSum += v;
          } else if (bpp === 3) {
            rSum += pixels[idx]!;
            gSum += pixels[idx + 1]!;
            bSum += pixels[idx + 2]!;
          } else {
            const alpha = pixels[idx + 3]! / 255;
            rSum += pixels[idx]! * alpha + 255 * (1 - alpha);
            gSum += pixels[idx + 1]! * alpha + 255 * (1 - alpha);
            bSum += pixels[idx + 2]! * alpha + 255 * (1 - alpha);
          }
          count++;
        }
      }
      const outIdx = (gy * 16 + gx) * 3;
      out[outIdx] = Math.round(rSum / count);
      out[outIdx + 1] = Math.round(gSum / count);
      out[outIdx + 2] = Math.round(bSum / count);
    }
  }
  return out;
}

/**
 * 通用多格式（JPG / WEBP / GIF / PNG）双图 16x16 RGB 解码器：
 * 优先调用本机已就绪的 Python Pillow 13（支持 WEBP/JPG/PNG/GIF），缺失时自动降级到 Windows .NET System.Drawing。
 */
function decodePairTo16x16ViaHelper(
  pathA: string,
  pathB: string,
  pythonBin?: string,
): [Uint8Array, Uint8Array] | null {
  try {
    const pyBin = (pythonBin && pythonBin.trim()) || DEFAULT_PYTHON_PILLOW_BIN;
    const pyCode = [
      "import sys, base64",
      "from PIL import Image",
      "out = []",
      "for p in sys.argv[1:3]:",
      "  im = Image.open(p)",
      "  if im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info):",
      "    rgba = im.convert('RGBA')",
      "    bg = Image.new('RGBA', rgba.size, (255, 255, 255, 255))",
      "    im = Image.alpha_composite(bg, rgba).convert('RGB')",
      "  else:",
      "    im = im.convert('RGB')",
      "  im = im.resize((16, 16), Image.Resampling.BOX)",
      "  out.append(base64.b64encode(im.tobytes()).decode('ascii'))",
      "print('|'.join(out))",
    ].join("\n");
    const stdout = execFileSync(pyBin, ["-c", pyCode, pathA, pathB], {
      encoding: "utf8",
      timeout: 4500,
      windowsHide: true,
    }).trim();
    const parts = stdout.split("|");
    if (parts.length === 2) {
      const b1 = Buffer.from(parts[0]!, "base64");
      const b2 = Buffer.from(parts[1]!, "base64");
      if (b1.length === 768 && b2.length === 768) {
        return [new Uint8Array(b1), new Uint8Array(b2)];
      }
    }
  } catch {
    // fall through to PowerShell System.Drawing
  }

  if (process.platform === "win32") {
    try {
      const psCode = [
        "Add-Type -AssemblyName System.Drawing",
        "$out = @()",
        "foreach ($p in @($env:QQ_CORTEX_CMP_A, $env:QQ_CORTEX_CMP_B)) {",
        "  $src = [System.Drawing.Image]::FromFile($p)",
        "  $bmp = New-Object System.Drawing.Bitmap(16, 16)",
        "  $g = [System.Drawing.Graphics]::FromImage($bmp)",
        "  $g.Clear([System.Drawing.Color]::White)",
        "  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBilinear",
        "  $g.DrawImage($src, 0, 0, 16, 16)",
        "  $g.Dispose(); $src.Dispose()",
        "  $bytes = New-Object byte[] 768",
        "  $idx = 0",
        "  for ($y = 0; $y -lt 16; $y++) { for ($x = 0; $x -lt 16; $x++) {",
        "    $c = $bmp.GetPixel($x, $y)",
        "    $bytes[$idx] = $c.R; $bytes[$idx+1] = $c.G; $bytes[$idx+2] = $c.B; $idx += 3",
        "  }}",
        "  $bmp.Dispose()",
        "  $out += [Convert]::ToBase64String($bytes)",
        "}",
        "[Console]::Write(($out -join '|'))",
      ].join("; ");
      const stdout = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-NonInteractive", "-Command", psCode],
        {
          encoding: "utf8",
          timeout: 6000,
          windowsHide: true,
          env: {
            ...process.env,
            QQ_CORTEX_CMP_A: pathA,
            QQ_CORTEX_CMP_B: pathB,
          },
        },
      ).trim();
      const parts = stdout.split("|");
      if (parts.length === 2) {
        const b1 = Buffer.from(parts[0]!, "base64");
        const b2 = Buffer.from(parts[1]!, "base64");
        if (b1.length === 768 && b2.length === 768) {
          return [new Uint8Array(b1), new Uint8Array(b2)];
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function compute16x16GridDiff(
  gridA: Uint8Array,
  gridB: Uint8Array,
): { globalMad: number; maxBlockMad: number } {
  let totalDiff = 0;
  let maxBlockMad = 0;

  // 划分为 4x4 = 16 个局部子块（每块 4x4 像素 = 48 通道值），兼顾全局重压缩容忍与局部小改动（如加帽子/改眼睛）灵敏度
  for (let by = 0; by < 4; by++) {
    for (let bx = 0; bx < 4; bx++) {
      let blockDiff = 0;
      for (let dy = 0; dy < 4; dy++) {
        const y = by * 4 + dy;
        for (let dx = 0; dx < 4; dx++) {
          const x = bx * 4 + dx;
          const idx = (y * 16 + x) * 3;
          blockDiff +=
            Math.abs(gridA[idx]! - gridB[idx]!) +
            Math.abs(gridA[idx + 1]! - gridB[idx + 1]!) +
            Math.abs(gridA[idx + 2]! - gridB[idx + 2]!);
        }
      }
      totalDiff += blockDiff;
      const blockMad = blockDiff / (4 * 4 * 3);
      if (blockMad > maxBlockMad) {
        maxBlockMad = blockMad;
      }
    }
  }

  return {
    globalMad: totalDiff / (16 * 16 * 3),
    maxBlockMad,
  };
}

/**
 * 判断生图结果是否与任意一张输入参考原图“实质未发生改变（返回原图）”：
 * 1. 二进制 SHA-256 完全相等 -> 立即判定原图；
 * 2. 16x16 区域像素网格对比：当全局平均色差 globalMad < 4.5 且所有 16 个局部子块最大色差 maxBlockMad < 12.0 时，
 *    说明即便经过了 PNG↔JPG 重压缩或尺寸微缩，画面本身也未做任何实质编辑 -> 判定为返回原图；
 *    而局部精修（例如只在头顶加一顶圣诞帽、改眼神、贴贴纸）会使对应局部子块 maxBlockMad 飙升至 25~160，绝不会误判。
 */
export function detectUnmodifiedOriginalImage(
  candidatePath: string,
  referencePaths: string[],
  pythonBin?: string,
): ImageSimilarityCheckResult {
  if (!candidatePath || !fs.existsSync(candidatePath) || referencePaths.length === 0) {
    return { isSameAsOriginal: false };
  }

  let candBuf: Buffer;
  try {
    candBuf = fs.readFileSync(candidatePath);
  } catch {
    return { isSameAsOriginal: false };
  }
  const candSha = crypto.createHash("sha256").update(candBuf).digest("hex");
  const candPngGrid = tryDecodePngTo16x16Rgb(candBuf);

  for (const refPath of referencePaths) {
    if (!refPath || !fs.existsSync(refPath)) continue;
    let refBuf: Buffer;
    try {
      refBuf = fs.readFileSync(refPath);
    } catch {
      continue;
    }

    const refSha = crypto.createHash("sha256").update(refBuf).digest("hex");
    if (candSha === refSha) {
      return {
        isSameAsOriginal: true,
        matchedReferencePath: refPath,
        reason: "sha256_identical",
        globalMad: 0,
        maxBlockMad: 0,
      };
    }

    let gridPair: [Uint8Array, Uint8Array] | null = null;
    const refPngGrid = candPngGrid ? tryDecodePngTo16x16Rgb(refBuf) : null;
    if (candPngGrid && refPngGrid) {
      gridPair = [candPngGrid, refPngGrid];
    } else {
      gridPair = decodePairTo16x16ViaHelper(candidatePath, refPath, pythonBin);
    }

    if (gridPair) {
      const { globalMad, maxBlockMad } = compute16x16GridDiff(gridPair[0], gridPair[1]);
      if (globalMad < 4.5 && maxBlockMad < 12.0) {
        return {
          isSameAsOriginal: true,
          matchedReferencePath: refPath,
          reason: `pixel_nearly_identical(globalMad=${globalMad.toFixed(2)},maxBlockMad=${maxBlockMad.toFixed(2)})`,
          globalMad,
          maxBlockMad,
        };
      }
    }
  }

  return { isSameAsOriginal: false };
}

// 改图比对可能逐像素解码大图或等待外部解码器。分身在独立线程内复用原有算法。
if (parentPort && workerData?.job === "compare-drawing") {
  parentPort.postMessage(
    detectUnmodifiedOriginalImage(workerData.file, workerData.references, workerData.pythonBin),
  );
}

async function compareDrawing(file: string, references: string[], signal?: AbortSignal, pythonBin?: string) {
  if (!signal) return detectUnmodifiedOriginalImage(file, references, pythonBin);
  signal.throwIfAborted();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { job: "compare-drawing", file, references, pythonBin },
  });
  const result = Promise.withResolvers<ImageSimilarityCheckResult>();
  const cancel = () => result.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    worker.once("message", result.resolve);
    worker.once("error", result.reject);
    worker.once("exit", () => result.reject(new Error("改图比对线程提前退出")));
    return await result.promise;
  } finally {
    signal.removeEventListener("abort", cancel);
    void worker.terminate();
  }
}

/** 仅保留确认被修改过的结果。比对中途撤回时也清除未归档的副本。 */
async function verifyEditedDrawing(
  file: string,
  references: string[],
  signal?: AbortSignal,
  pythonBin?: string,
) {
  let keep = false;
  try {
    const comparison = await compareDrawing(file, references, signal, pythonBin);
    signal?.throwIfAborted();
    keep = !comparison.isSameAsOriginal;
    return comparison;
  } finally {
    if (!keep) {
      try { fs.unlinkSync(file); } catch { /* 文件已被清理 */ }
    }
  }
}

function fetchLocalDraw(req: LocalDrawRequest, url: string, opts: RequestInit) {
  if (req.isCancelled?.()) throw new Error("当前轮次已取消");
  if (req.signal) {
    req.signal.throwIfAborted();
    opts.signal = opts.signal ? AbortSignal.any([req.signal, opts.signal]) : req.signal;
  }
  if (req.backend !== "codex") return fetch(url, opts);
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password ||
      !["127.0.0.1", "[::1]", "localhost"].includes(target.hostname)) {
    throw new Error("Codex 模式只允许本机回环地址的绘图服务");
  }
  return fetch(target, { ...opts, redirect: "error" });
}

async function writeDrawResult(file: string, bytes: Buffer, signal?: AbortSignal) {
  signal?.throwIfAborted();
  await fs.promises.writeFile(file, bytes, { flag: "wx" });
  if (signal?.aborted) {
    try { await fs.promises.unlink(file); } catch { /* 文件已清理 */ }
    signal.throwIfAborted();
  }
}

/** 路线 B 预留适配器 1：Stable Diffusion WebUI Forge / A1111 / SD.Next (/sdapi/v1/txt2img & img2img) */
class SdWebUiImageBackend implements LocalImageBackend {
  readonly name = "local_sdwebui";

  async checkHealth(cfg: AppConfig): Promise<boolean> {
    try {
      const base = cfg.drawing.local_api_url.replace(/\/+$/, "");
      const r = await fetch(`${base}/sdapi/v1/sd-models`, { signal: AbortSignal.timeout(2500) });
      return r.ok;
    } catch {
      return false;
    }
  }

  async generate(req: LocalDrawRequest, cfg: AppConfig, outDir: string): Promise<LocalDrawResult> {
    const t0 = performance.now();
    const base = cfg.drawing.local_api_url.replace(/\/+$/, "");
    const width = req.width || cfg.drawing.local_width;
    const height = req.height || cfg.drawing.local_height;
    const sfwNeg = req.isStrictSfw ? "nsfw, nude, explicit, sexually suggestive, " : "";
    const negative_prompt = `${sfwNeg}${req.negativePrompt ?? "lowres, bad anatomy, worst quality, blurry"}`;

    let endpoint = `${base}/sdapi/v1/txt2img`;
    const payload: Record<string, unknown> = {
      prompt: req.isStrictSfw ? `safe, general, wholesome, ${req.prompt}` : req.prompt,
      negative_prompt,
      width,
      height,
      steps: cfg.drawing.local_steps,
    };

    if (cfg.drawing.local_model_name.trim()) {
      payload.override_settings = { sd_model_checkpoint: cfg.drawing.local_model_name.trim() };
    }

    const firstRef = req.referenceImagePaths?.[0] ?? req.referenceImagePath;
    if (firstRef && fs.existsSync(firstRef)) {
      endpoint = `${base}/sdapi/v1/img2img`;
      payload.init_images = [(await fs.promises.readFile(firstRef, { signal: req.signal })).toString("base64")];
      payload.denoising_strength = 0.65;
    }

    try {
      const resp = await fetchLocalDraw(req, endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(90_000),
      });
      if (!resp.ok) {
        return {
          ok: false,
          provider: this.name,
          durationMs: performance.now() - t0,
          error: `本地 SD WebUI 接口返回 HTTP ${resp.status}`,
        };
      }
      const data = (await resp.json()) as { images?: string[] };
      const b64 = data.images?.[0];
      if (!b64) {
        return {
          ok: false,
          provider: this.name,
          durationMs: performance.now() - t0,
          error: "本地 SD WebUI 未返回有效图像数据",
        };
      }
      const buf = Buffer.from(b64.replace(/^data:[^;]+;base64,/, ""), "base64");
      const ext = detectValidImageBufferExt(buf) ?? "png";
      fs.mkdirSync(outDir, { recursive: true });
      const savedPath = path.join(outDir, `sd_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`);
      await writeDrawResult(savedPath, buf, req.signal);
      return { ok: true, savedPath, provider: this.name, durationMs: performance.now() - t0 };
    } catch (err) {
      return {
        ok: false,
        provider: this.name,
        durationMs: performance.now() - t0,
        error: `连接本地 SD WebUI (${base}) 失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/** 路线 B 预留适配器 2：OpenAI 兼容本地/局域网生图接口 (/v1/images/generations，如 stable-diffusion.cpp / FLUX Server) */
class OpenAiCompatImageBackend implements LocalImageBackend {
  readonly name = "local_openai";

  async checkHealth(cfg: AppConfig): Promise<boolean> {
    try {
      const base = cfg.drawing.local_api_url.replace(/\/+$/, "");
      const r = await fetch(`${base}/v1/models`, { signal: AbortSignal.timeout(2500) });
      return r.ok;
    } catch {
      return false;
    }
  }

  async generate(req: LocalDrawRequest, cfg: AppConfig, outDir: string): Promise<LocalDrawResult> {
    const t0 = performance.now();
    const base = cfg.drawing.local_api_url.replace(/\/+$/, "");
    const size = `${req.width || cfg.drawing.local_width}x${req.height || cfg.drawing.local_height}`;
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (req.backend !== "codex" && process.env.LOCAL_DRAW_API_KEY) {
      headers.Authorization = `Bearer ${process.env.LOCAL_DRAW_API_KEY}`;
    }

    try {
      const resp = await fetchLocalDraw(req, `${base}/v1/images/generations`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          model: cfg.drawing.local_model_name || "flux-schnell",
          prompt: req.isStrictSfw ? `Safe family-friendly artwork: ${req.prompt}` : req.prompt,
          n: 1,
          size,
          response_format: "b64_json",
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if (!resp.ok) {
        return {
          ok: false,
          provider: this.name,
          durationMs: performance.now() - t0,
          error: `OpenAI 兼容生图服务返回 HTTP ${resp.status}`,
        };
      }
      const data = (await resp.json()) as { data?: Array<{ b64_json?: string; url?: string }> };
      const item = data.data?.[0];
      let buf: Buffer | null = null;
      if (item?.b64_json) {
        buf = Buffer.from(item.b64_json, "base64");
      } else if (item?.url) {
        const dl = await fetchLocalDraw(req, item.url, { signal: AbortSignal.timeout(20_000) });
        if (dl.ok) buf = Buffer.from(await dl.arrayBuffer());
      }
      if (!buf || !detectValidImageBufferExt(buf)) {
        return {
          ok: false,
          provider: this.name,
          durationMs: performance.now() - t0,
          error: "生图服务返回的图像字节无效",
        };
      }
      const ext = detectValidImageBufferExt(buf)!;
      fs.mkdirSync(outDir, { recursive: true });
      const savedPath = path.join(outDir, `oai_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`);
      await writeDrawResult(savedPath, buf, req.signal);
      return { ok: true, savedPath, provider: this.name, durationMs: performance.now() - t0 };
    } catch (err) {
      return {
        ok: false,
        provider: this.name,
        durationMs: performance.now() - t0,
        error: `调用本地 OpenAI 兼容生图服务失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/** 路线 B 预留适配器 3：ComfyUI 无头工作流接口 (http://127.0.0.1:8188 + config/comfyui_workflow.json 占位替换) */
class ComfyUiWorkflowBackend implements LocalImageBackend {
  readonly name = "local_comfyui";
  private readonly workflowPath: string;

  constructor(rootDir: string) {
    this.workflowPath = path.join(rootDir, "config", "comfyui_workflow.json");
  }

  async checkHealth(cfg: AppConfig): Promise<boolean> {
    try {
      const base = cfg.drawing.local_api_url.replace(/\/+$/, "");
      const r = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(2500) });
      return r.ok;
    } catch {
      return false;
    }
  }

  async generate(req: LocalDrawRequest, cfg: AppConfig, outDir: string): Promise<LocalDrawResult> {
    const t0 = performance.now();
    if (!fs.existsSync(this.workflowPath)) {
      return {
        ok: false,
        provider: this.name,
        durationMs: 0,
        error: `尚未放入 ComfyUI API 工作流模板文件 (${this.workflowPath})，请在 ComfyUI 导出 API JSON 并标注 {{PROMPT}} 占位符`,
      };
    }
    const base = cfg.drawing.local_api_url.replace(/\/+$/, "");
    const rawTpl = fs.readFileSync(this.workflowPath, "utf8");
    const safePrompt = JSON.stringify(
      req.isStrictSfw ? `safe, general, ${req.prompt}` : req.prompt,
    ).slice(1, -1);
    const safeNeg = JSON.stringify(
      req.negativePrompt ?? "nsfw, lowres, bad anatomy, worst quality",
    ).slice(1, -1);

    const rendered = rawTpl
      .replaceAll("{{PROMPT}}", safePrompt)
      .replaceAll("{{NEGATIVE_PROMPT}}", safeNeg)
      .replaceAll("{{WIDTH}}", String(req.width || cfg.drawing.local_width))
      .replaceAll("{{HEIGHT}}", String(req.height || cfg.drawing.local_height))
      .replaceAll("{{STEPS}}", String(cfg.drawing.local_steps))
      .replaceAll("{{SEED}}", String(Math.floor(Math.random() * 2_000_000_000)));

    try {
      const promptObj = JSON.parse(rendered) as Record<string, unknown>;
      const qResp = await fetchLocalDraw(req, `${base}/prompt`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ prompt: promptObj }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!qResp.ok) {
        return {
          ok: false,
          provider: this.name,
          durationMs: performance.now() - t0,
          error: `ComfyUI /prompt 返回 HTTP ${qResp.status}`,
        };
      }
      const { prompt_id: promptId } = (await qResp.json()) as { prompt_id?: string };
      if (!promptId) {
        return { ok: false, provider: this.name, durationMs: performance.now() - t0, error: "缺少 prompt_id" };
      }

      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        await sleep(800, undefined, { signal: req.signal });
        const hResp = await fetchLocalDraw(req, `${base}/history/${promptId}`, { signal: AbortSignal.timeout(5000) });
        if (!hResp.ok) continue;
        const hist = (await hResp.json()) as Record<
          string,
          { outputs?: Record<string, { images?: Array<{ filename: string; subfolder: string; type: string }> }> }
        >;
        const entry = hist[promptId];
        if (!entry?.outputs) continue;
        for (const nodeOut of Object.values(entry.outputs)) {
          const imgMeta = nodeOut.images?.[0];
          if (imgMeta) {
            const viewUrl =
              `${base}/view?filename=${encodeURIComponent(imgMeta.filename)}` +
              `&subfolder=${encodeURIComponent(imgMeta.subfolder || "")}` +
              `&type=${encodeURIComponent(imgMeta.type || "output")}`;
            const imgResp = await fetchLocalDraw(req, viewUrl, { signal: AbortSignal.timeout(15_000) });
            if (!imgResp.ok) break;
            const buf = Buffer.from(await imgResp.arrayBuffer());
            const ext = detectValidImageBufferExt(buf) ?? "png";
            fs.mkdirSync(outDir, { recursive: true });
            const savedPath = path.join(outDir, `comfy_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`);
            await writeDrawResult(savedPath, buf, req.signal);
            return { ok: true, savedPath, provider: this.name, durationMs: performance.now() - t0 };
          }
        }
      }
      return { ok: false, provider: this.name, durationMs: performance.now() - t0, error: "ComfyUI 渲染超时 (90s)" };
    } catch (err) {
      return {
        ok: false,
        provider: this.name,
        durationMs: performance.now() - t0,
        error: `ComfyUI 调用异常：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}

/** 统一绘画策略、冷却限流、原图退回识破与多级自动兜底链（反重力 -> Grok 套餐 -> 外部 Key 池）管理器 */
export class DrawingManager {
  private readonly rootDir: string;
  readonly generatedRootDir: string;
  readonly fallbacksSecretPath: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly grokCliRunner?: (input: GrokCliDrawRunnerInput) => Promise<Buffer>;
  private readonly getPythonBin?: () => string;
  private readonly groupLastDrawMs = new Map<string, number>();
  private readonly backends: Record<string, LocalImageBackend>;

  constructor(rootDir: string, opts: DrawingManagerOptions = {}) {
    this.rootDir = path.resolve(rootDir);
    this.generatedRootDir = path.join(this.rootDir, "data", "generated");
    fs.mkdirSync(this.generatedRootDir, { recursive: true });
    const stateDir = path.join(this.rootDir, "data", "state");
    fs.mkdirSync(stateDir, { recursive: true });
    this.fallbacksSecretPath =
      opts.fallbacksSecretPath ?? path.join(stateDir, "drawing_fallbacks.secret.json");
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.grokCliRunner = opts.grokCliRunner;
    this.getPythonBin = opts.getPythonBin;
    this.backends = {
      local_sdwebui: new SdWebUiImageBackend(),
      local_openai: new OpenAiCompatImageBackend(),
      local_comfyui: new ComfyUiWorkflowBackend(this.rootDir),
    };

    if (opts.allowLegacySeed !== false) {
      if (!fs.existsSync(this.fallbacksSecretPath)) {
        this.trySeedDefaultFallbacks();
      } else {
        this.migrateLegacyMagpieEntriesToGrokCli();
      }
    }
  }

  /**
   * 若已有配置文件中仍含有指向已停用本地 Magpie (127.0.0.1:3425) 的旧条目，
   * 自动无损升级为单个官方 Grok CLI 直连通道 (grok://cli)，保留用户其余全部自定义外部 Key。
   */
  private migrateLegacyMagpieEntriesToGrokCli(): void {
    try {
      const current = this.loadFallbackEntriesFromDisk();
      const hasMagpie = current.some((e) => e.baseUrl.includes("127.0.0.1:3425"));
      if (!hasMagpie) return;

      const migrated: FallbackProviderEntry[] = [];
      let insertedGrokCli = false;
      for (const e of current) {
        if (e.baseUrl.includes("127.0.0.1:3425")) {
          if (!insertedGrokCli) {
            migrated.push({
              id: "grok_cli_direct",
              name: "Grok 套餐 · 官方 CLI 直连 (免反代走代理)",
              enabled: true,
              protocol: "grok_cli",
              baseUrl: "grok://cli",
              apiKey: "",
              model: "grok-4.7-build-fast",
              size: "1024x1024",
              supportsEdit: true,
              timeoutSec: 120,
            });
            insertedGrokCli = true;
          }
          continue;
        }
        migrated.push(e);
      }
      this.writeFallbackEntriesToDisk(migrated);
    } catch {
      // ignore
    }
  }

  /**
   * 首次初始化时，优先检测本机官方 Grok CLI (`~/.grok/bin/grok.exe`) 作为第 1 备用兜底，
   * 再将旧版 platforms.json 中的非本地第三方外部 Key 按顺序迁入 data/state/drawing_fallbacks.secret.json。
   */
  private trySeedDefaultFallbacks(): void {
    try {
      const seeded: FallbackProviderEntry[] = [];
      if (fs.existsSync(resolveDefaultGrokCliBin())) {
        seeded.push({
          id: "grok_cli_direct",
          name: "Grok 套餐 · 官方 CLI 直连 (免反代走代理)",
          enabled: true,
          protocol: "grok_cli",
          baseUrl: "grok://cli",
          apiKey: "",
          model: "grok-4.7-build-fast",
          size: "1024x1024",
          supportsEdit: true,
          timeoutSec: 120,
        });
      }

      if (LEGACY_MAIBOT_PLATFORMS_PATH && fs.existsSync(LEGACY_MAIBOT_PLATFORMS_PATH)) {
        const raw = JSON.parse(fs.readFileSync(LEGACY_MAIBOT_PLATFORMS_PATH, "utf8")) as {
          providers?: Array<{
            name?: string;
            config?: {
              enabled?: boolean;
              base_url?: string;
              api_key?: string;
              models?: string[];
              default_openai_compatibility_mode?: string;
              default_size?: string;
            };
          }>;
        };
        for (const p of raw.providers ?? []) {
          const baseUrl = String(p?.config?.base_url ?? "").trim();
          if (!baseUrl || baseUrl.includes("127.0.0.1:3425")) continue;
          const pName = String(p.name ?? "外部生图 Key").trim();
          const apiKey = String(p.config?.api_key ?? "").trim();
          const rawMode = String(p.config?.default_openai_compatibility_mode ?? "auto").toLowerCase();
          const protocol: FallbackProtocol =
            rawMode === "chat_completions"
              ? "openai_chat"
              : rawMode === "images_api"
                ? "openai_images"
                : "openai_auto";
          for (const m of p.config?.models ?? []) {
            const modelId = String(m).trim();
            if (!modelId) continue;
            seeded.push({
              id: `ext_${crypto.randomBytes(4).toString("hex")}`,
              name: `${pName} (${modelId})`,
              enabled: p.config?.enabled !== false,
              protocol,
              baseUrl,
              apiKey,
              model: modelId,
              size: String(p.config?.default_size || "1024x1024"),
              supportsEdit: true,
              timeoutSec: 120,
            });
          }
        }
      }

      if (seeded.length > 0) {
        this.writeFallbackEntriesToDisk(seeded);
      }
    } catch {
      // 忽略旧版配置缺失或解析异常
    }
  }

  private loadFallbackEntriesFromDisk(): FallbackProviderEntry[] {
    if (!fs.existsSync(this.fallbacksSecretPath)) return [];
    try {
      const plain = readMachineSealedOrMigratePlainStringSync(
        this.fallbacksSecretPath,
        "drawing-fallbacks",
      );
      if (!plain) return [];
      const parsed = JSON.parse(plain) as {
        entries?: FallbackProviderEntry[];
      };
      if (!Array.isArray(parsed.entries)) return [];
      return parsed.entries
        .filter((e) => e && typeof e === "object" && String(e.model ?? "").trim() && String(e.baseUrl ?? "").trim())
        .map((e, idx) => ({
          id: String(e.id || `fb_${idx + 1}`).trim(),
          name: String(e.name || e.model || `备用通道 #${idx + 1}`).trim(),
          enabled: e.enabled !== false,
          protocol: (["grok_cli", "openai_auto", "openai_images", "openai_chat", "gemini_native"].includes(
            String(e.protocol),
          )
            ? e.protocol
            : "openai_auto") as FallbackProtocol,
          baseUrl: String(e.baseUrl).trim(),
          apiKey: String(e.apiKey ?? "").trim(),
          model: String(e.model).trim(),
          size: String(e.size || "1024x1024").trim(),
          supportsEdit: e.supportsEdit !== false,
          timeoutSec: Math.min(300, Math.max(15, Number(e.timeoutSec || 120))),
        }));
    } catch {
      return [];
    }
  }

  private writeFallbackEntriesToDisk(entries: FallbackProviderEntry[]): void {
    writeMachineSealedStringSync(
      this.fallbacksSecretPath,
      JSON.stringify({ version: 1, entries }, null, 2) + "\n",
      "drawing-fallbacks",
    );
  }

  /** 返回完全脱敏的备用通道列表供 WebUI 展示（绝不暴露明文 API Key） */
  getPublicFallbacks(): PublicFallbackProviderEntry[] {
    return this.loadFallbackEntriesFromDisk().map((e) => ({
      id: e.id,
      name: e.name,
      enabled: e.enabled,
      protocol: e.protocol,
      baseUrl: e.baseUrl,
      hasApiKey: Boolean(e.apiKey),
      maskedApiKey: maskSecretApiKey(e.apiKey),
      model: e.model,
      size: e.size || "1024x1024",
      supportsEdit: e.supportsEdit !== false,
      timeoutSec: e.timeoutSec || 120,
    }));
  }

  hasEnabledFallbacks(requireEditSupport = false, excludeIds: string[] = []): boolean {
    const excluded = new Set(excludeIds);
    return this.loadFallbackEntriesFromDisk().some(
      (e) => e.enabled && !excluded.has(e.id) && (!requireEditSupport || e.supportsEdit !== false),
    );
  }

  hasEnabledGrokCliFallback(requireEditSupport = false, excludeIds: string[] = []): boolean {
    const excluded = new Set(excludeIds);
    return this.loadFallbackEntriesFromDisk().some(
      (e) =>
        e.enabled &&
        e.protocol === "grok_cli" &&
        !excluded.has(e.id) &&
        (!requireEditSupport || e.supportsEdit !== false),
    );
  }

  canUseBuiltinAgyFallback(turn: ActiveTurnAuth, cfg: AppConfig): boolean {
    if (turn.backend === "codex" || !cfg.drawing.enabled) return false;
    const isOwner = turn.triggerSenderId === cfg.bot.owner_qq;
    if (
      cfg.drawing.pause_group_on_stepdown &&
      turn.isGroup &&
      !isOwner &&
      turn.quotaMode &&
      turn.quotaMode !== "normal"
    ) {
      return false;
    }
    return true;
  }

  /**
   * 保存来自 WebUI 的备用生图通道配置列表。
   * 若某条目的 apiKey 为 "__KEEP__"（或未填且 keepExistingKey !== false），自动继承磁盘上同 id 的既有密钥。
   */
  saveFallbacksFromWebUi(
    incoming: Array<{
      id?: string;
      name?: string;
      enabled?: boolean;
      protocol?: string;
      baseUrl?: string;
      apiKey?: string;
      clearApiKey?: boolean;
      model?: string;
      size?: string;
      supportsEdit?: boolean;
      timeoutSec?: number;
    }>,
  ): PublicFallbackProviderEntry[] {
    const existingById = new Map(this.loadFallbackEntriesFromDisk().map((e) => [e.id, e]));
    const normalized: FallbackProviderEntry[] = [];

    for (let i = 0; i < incoming.length; i++) {
      const raw = incoming[i]!;
      const protocol: FallbackProtocol = (
        ["grok_cli", "openai_auto", "openai_images", "openai_chat", "gemini_native"].includes(
          String(raw.protocol),
        )
          ? raw.protocol
          : "openai_auto"
      ) as FallbackProtocol;

      const baseUrl =
        protocol === "grok_cli"
          ? String(raw.baseUrl ?? "").trim() || "grok://cli"
          : String(raw.baseUrl ?? "").trim();
      const model =
        protocol === "grok_cli"
          ? String(raw.model ?? "").trim() || "grok-4.7-build-fast"
          : String(raw.model ?? "").trim();

      if (!baseUrl || !model) {
        throw new Error(`第 ${i + 1} 条备用生图通道缺少接口地址 (baseUrl) 或模型名 (model)`);
      }
      if (protocol !== "grok_cli" && !/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(baseUrl)) {
        throw new Error(`第 ${i + 1} 条备用生图通道接口地址必须为合法的 http/https URL`);
      }

      const id = String(raw.id || `fb_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`).trim();
      const prev = existingById.get(id);
      const rawKey = String(raw.apiKey ?? "").trim();
      let finalKey = "";
      if (protocol === "grok_cli" || raw.clearApiKey) {
        finalKey = "";
      } else if (rawKey === "__KEEP__" || (!rawKey && prev)) {
        finalKey = prev?.apiKey ?? "";
      } else {
        finalKey = rawKey;
      }

      normalized.push({
        id,
        name: String(raw.name || model).trim(),
        enabled: raw.enabled !== false,
        protocol,
        baseUrl,
        apiKey: finalKey,
        model,
        size: String(raw.size || "1024x1024").trim(),
        supportsEdit: raw.supportsEdit !== false,
        timeoutSec: Math.min(300, Math.max(15, Number(raw.timeoutSec || 120))),
      });
    }

    this.writeFallbackEntriesToDisk(normalized);
    return this.getPublicFallbacks();
  }

  /** 测试单条备用通道连通性（OpenAI 协议探测 /models，Gemini 协议探测模型元数据，不消耗生图点数） */
  async testFallbackConnectivity(id: string): Promise<{ ok: boolean; latencyMs: number; detail: string }> {
    const entry = this.loadFallbackEntriesFromDisk().find((e) => e.id === id);
    if (!entry) {
      return { ok: false, latencyMs: 0, detail: `未找到 ID 为 "${id}" 的备用通道` };
    }
    const t0 = performance.now();
    try {
      if (entry.protocol === "grok_cli") {
        const grokBin = this.resolveGrokCliExecutable(entry.baseUrl);
        if (!fs.existsSync(grokBin)) {
          return { ok: false, latencyMs: 0, detail: `未找到官方 Grok CLI 可执行文件 (${grokBin})` };
        }
        const proxyUrl = String(process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "").trim();
        const noProxy = process.env.NO_PROXY || "localhost,127.0.0.1,::1";
        const { stdout } = await runBoundedCliCommand({
          bin: grokBin,
          args: ["models"],
          timeoutMs: 12_000,
          env: {
            ...process.env,
            ...(proxyUrl
              ? {
                  HTTP_PROXY: proxyUrl,
                  HTTPS_PROXY: proxyUrl,
                  ALL_PROXY: proxyUrl,
                }
              : {}),
            NO_PROXY: noProxy,
          },
        });
        const latencyMs = Math.round(performance.now() - t0);
        const loggedIn = /logged in|available models|grok-4/i.test(stdout);
        if (!loggedIn) {
          return {
            ok: false,
            latencyMs,
            detail: `Grok CLI 未登录或返回异常：${stdout.trim().slice(0, 140)}`,
          };
        }
        return {
          ok: true,
          latencyMs,
          detail: `官方 Grok CLI 直连就绪 (走代理 ${proxyUrl}，耗时 ${latencyMs}ms)`,
        };
      }

      if (entry.protocol === "gemini_native") {
        const base = normalizeGeminiBaseUrl(entry.baseUrl);
        const cleanModel = entry.model.replace(/^models\//, "");
        const r = await this.fetchFn(`${base}/models/${encodeURIComponent(cleanModel)}`, {
          headers: entry.apiKey ? { "x-goog-api-key": entry.apiKey } : {},
          signal: AbortSignal.timeout(8000),
        });
        const latencyMs = Math.round(performance.now() - t0);
        if (!r.ok) {
          const txt = redactSecretsFromText((await r.text()).slice(0, 200), [entry.apiKey]);
          return { ok: false, latencyMs, detail: `HTTP ${r.status}: ${txt}` };
        }
        return { ok: true, latencyMs, detail: `Gemini 模型元数据连通正常 (${cleanModel})` };
      }

      const base = normalizeOpenAiBaseUrl(entry.baseUrl);
      const headers: Record<string, string> = {};
      if (entry.apiKey) headers.Authorization = `Bearer ${entry.apiKey}`;
      const r = await this.fetchFn(`${base}/models`, {
        headers,
        signal: AbortSignal.timeout(8000),
      });
      const latencyMs = Math.round(performance.now() - t0);
      if (!r.ok) {
        const txt = redactSecretsFromText((await r.text()).slice(0, 200), [entry.apiKey]);
        return { ok: false, latencyMs, detail: `HTTP ${r.status}: ${txt}` };
      }
      return { ok: true, latencyMs, detail: `网关 /v1/models 握手成功 (${latencyMs}ms)` };
    } catch (err) {
      const latencyMs = Math.round(performance.now() - t0);
      const msg = redactSecretsFromText(err instanceof Error ? err.message : String(err), [entry.apiKey]);
      return { ok: false, latencyMs, detail: `连接失败：${msg}` };
    }
  }

  isStrictSfwScope(scopeKey: string, cfg: AppConfig): boolean {
    if (!scopeKey.startsWith("group:")) return false;
    const gid = scopeKey.slice("group:".length);
    return cfg.drawing.strict_sfw_groups.includes(gid) || cfg.gate.nsfw_sticker_blocked_groups.includes(gid);
  }

  /**
   * 纯准入校验（不提前消耗群冷却！）：
   * 仅当真正生成并准备发出图片时再调用 commitGroupCooldown()，彻底修复“内置生图失败却把群锁进 4 分钟冷却”的缺陷。
   */
  checkQuota(
    turn: ActiveTurnAuth,
    cfg: AppConfig,
    promptText = "",
    opts: { isBuiltinAgy?: boolean } = {},
  ): { allowed: boolean; reason?: string; suggestFallback?: boolean } {
    if (!cfg.drawing.enabled) {
      return { allowed: false, reason: "当前全局 AI 绘画开关已关闭，请礼貌告知对方暂时不画图" };
    }

    const isOwner = turn.triggerSenderId === cfg.bot.owner_qq;
    const gid = turn.isGroup ? turn.scopeKey.slice("group:".length) : "";

    if (turn.isGroup && cfg.drawing.disabled_groups.includes(gid) && !isOwner) {
      return { allowed: false, reason: "本群已关闭 AI 绘画功能，请用口语自然婉拒" };
    }

    if (promptText && this.isStrictSfwScope(turn.scopeKey, cfg)) {
      if (containsUnsafeImageTerms(promptText)) {
        return { allowed: false, reason: "本群为严格全年龄健康群，拒绝包含擦边或限制级要素的生图请求" };
      }
    }

    // 路线 A / Grok 优先模式下的反重力自带生图在低配额降级态自动保护对话额度：若仍有未失败的备用通道，自动引导切备用通道继续画！
    if (
      opts.isBuiltinAgy !== false &&
      (cfg.drawing.provider === "agy_builtin" || cfg.drawing.provider === "grok_first") &&
      cfg.drawing.pause_group_on_stepdown &&
      turn.isGroup &&
      !isOwner &&
      turn.quotaMode &&
      turn.quotaMode !== "normal"
    ) {
      if (this.hasEnabledFallbacks(false, turn.failedFallbackIds ?? [])) {
        return {
          allowed: false,
          suggestFallback: true,
          reason:
            "当前反重力自带套餐处于低配额保护时段，已暂停内置 generate_image；请立即改调 MCP 工具 qq_draw_fallback 使用 Grok 套餐/备用 Key 完成生图并发送",
        };
      }
      return {
        allowed: false,
        reason: "当前云端模型处于低配额保护时段，已暂停群聊娱乐画图，请自然告诉群友晚点再画",
      };
    }

    // 仅检查群聊冷却，不在此处扣减
    if (turn.isGroup && !isOwner && cfg.drawing.group_cooldown_sec > 0) {
      const now = Date.now();
      const cooldownMs = cfg.drawing.group_cooldown_sec * 1000;
      const prev = this.groupLastDrawMs.get(turn.scopeKey) ?? 0;
      if (now - prev < cooldownMs) {
        const remainSec = Math.ceil((cooldownMs - (now - prev)) / 1000);
        return {
          allowed: false,
          reason: `本群画图冷却中（还剩 ${remainSec} 秒），请简短自然告诉群友刚画完歇会儿再画`,
        };
      }
    }

    return { allowed: true };
  }

  /** 仅在图片真正出图成功并发送时记入群冷却时间戳 */
  commitGroupCooldown(turn: ActiveTurnAuth, cfg: AppConfig): void {
    const isOwner = turn.triggerSenderId === cfg.bot.owner_qq;
    if (turn.isGroup && !isOwner && cfg.drawing.group_cooldown_sec > 0) {
      this.groupLastDrawMs.set(turn.scopeKey, Date.now());
    }
  }

  /** 兼容旧调用签名（本地引擎先检查再由 sendGeneratedImage 提交冷却） */
  checkAndConsumeQuota(
    turn: ActiveTurnAuth,
    cfg: AppConfig,
    promptText = "",
  ): { allowed: boolean; reason?: string } {
    return this.checkQuota(turn, cfg, promptText, { isBuiltinAgy: false });
  }

  detectReturnedOriginalImage(candidatePath: string, referencePaths: string[]): ImageSimilarityCheckResult {
    return detectUnmodifiedOriginalImage(candidatePath, referencePaths, this.getPythonBin?.());
  }

  /**
   * 按优先级顺序依次尝试已启用的生图通道（支持按协议筛选与跳过本轮已失败通道）：
   * - 支持文生图与带参考图改图；
   * - 若是改图请求且某个通道返回了未修改的原图，也会自动识破并继续推进到下一个通道！
   */
  async runFallbackChain(
    req: LocalDrawRequest,
    cfg?: AppConfig,
    filterOpts: { onlyProtocols?: FallbackProtocol[]; excludeIds?: string[] } = {},
  ): Promise<LocalDrawResult> {
    const t0 = performance.now();
    const excluded = new Set(filterOpts.excludeIds ?? []);
    const protoSet =
      filterOpts.onlyProtocols && filterOpts.onlyProtocols.length > 0
        ? new Set(filterOpts.onlyProtocols)
        : null;
    const entries = this.loadFallbackEntriesFromDisk().filter(
      (e) => e.enabled && !excluded.has(e.id) && (!protoSet || protoSet.has(e.protocol)),
    );
    const requestedRefs = (
      req.referenceImagePaths && req.referenceImagePaths.length > 0
        ? req.referenceImagePaths
        : req.referenceImagePath
          ? [req.referenceImagePath]
          : []
    );
    const refPaths = requestedRefs.filter((p) => p && fs.existsSync(p));
    if (req.signal && requestedRefs.length !== refPaths.length) {
      return { ok: false, provider: "fallback_none", durationMs: 0, error: "参考图已失效，停止改图" };
    }

    if (entries.length === 0) {
      return {
        ok: false,
        provider: "fallback_none",
        durationMs: 0,
        failedIds: [],
        error: "没有剩余可用的备用生图通道（可在 WebUI 控制面板 -> AI 绘画页添加或检查备用 API Key）",
      };
    }

    const outDir = path.join(this.generatedRootDir, scopeToSafeDir(req.scopeKey));
    fs.mkdirSync(outDir, { recursive: true });
    const attempts: Array<{ id?: string; name: string; model: string; error?: string; skippedAsOriginal?: boolean }> = [];
    const failedIds: string[] = [];

    for (const entry of entries) {
      if (req.signal?.aborted || req.isCancelled?.()) {
        return { ok: false, provider: "cancelled", durationMs: performance.now() - t0, error: "当前轮次已取消" };
      }
      if (refPaths.length > 0 && entry.supportsEdit === false) {
        failedIds.push(entry.id);
        attempts.push({
          id: entry.id,
          name: entry.name,
          model: entry.model,
          error: "该通道已设为不支持图生图编辑，跳过",
        });
        continue;
      }

      const singleRes = await this.invokeSingleFallbackEntry(entry, req, refPaths, outDir, cfg);
      if (!singleRes.ok || !singleRes.savedPath) {
        failedIds.push(entry.id);
        attempts.push({
          id: entry.id,
          name: entry.name,
          model: entry.model,
          error: singleRes.error ?? "unknown",
        });
        continue;
      }

      // 若是看图改图，同样校验备用通道产物是否偷懒退回原图
      if (refPaths.length > 0) {
        const sim = await verifyEditedDrawing(
          singleRes.savedPath,
          refPaths,
          req.signal,
          cfg?.script_sandbox?.python_bin || this.getPythonBin?.(),
        );
        if (sim.isSameAsOriginal) {
          failedIds.push(entry.id);
          attempts.push({
            id: entry.id,
            name: entry.name,
            model: entry.model,
            skippedAsOriginal: true,
            error: `返回了未修改的原图 (${sim.reason})，自动切下一通道`,
          });
          continue;
        }
      }

      attempts.push({ id: entry.id, name: entry.name, model: entry.model });
      return {
        ok: true,
        savedPath: singleRes.savedPath,
        provider: `fallback:${entry.id}(${entry.model})`,
        durationMs: performance.now() - t0,
        failedIds,
        attempts,
      };
    }

    const summary = attempts
      .map((a) => `${a.name}[${a.model}]: ${a.error ?? "失败"}`)
      .join("；");
    return {
      ok: false,
      provider: "fallback_exhausted",
      durationMs: performance.now() - t0,
      failedIds,
      error: `生图通道均未能出图（${summary}）`,
      attempts,
    };
  }

  private async invokeSingleFallbackEntry(
    entry: FallbackProviderEntry,
    req: LocalDrawRequest,
    refPaths: string[],
    outDir: string,
    cfg?: AppConfig,
  ): Promise<{ ok: boolean; savedPath?: string; error?: string }> {
    const effectivePrompt = req.isStrictSfw
      ? `Safe family-friendly wholesome artwork (no NSFW, no nudity): ${req.prompt}`
      : req.prompt;
    const timeoutMs = Math.min(300_000, Math.max(15_000, (entry.timeoutSec || 120) * 1000));

    try {
      let imgBuf: Buffer | null = null;
      if (entry.protocol === "grok_cli") {
        imgBuf = await this.callGrokCliImage(entry, effectivePrompt, refPaths, timeoutMs, cfg, req.backend === "codex", req.signal);
      } else if (entry.protocol === "gemini_native") {
        imgBuf = await this.callGeminiNativeImage(entry, effectivePrompt, refPaths, timeoutMs);
      } else if (entry.protocol === "openai_chat") {
        imgBuf = await this.callOpenAiChatImage(entry, effectivePrompt, refPaths, timeoutMs);
      } else if (entry.protocol === "openai_images") {
        imgBuf = await this.callOpenAiImagesApi(entry, effectivePrompt, refPaths, timeoutMs);
      } else {
        // openai_auto：按模型特征智能首选，若端点报不支持则自动切另一兼容端点
        const firstChat = prefersChatCompletionsImageMode(entry.model);
        const modes: Array<"images" | "chat"> = firstChat ? ["chat", "images"] : ["images", "chat"];
        let lastErr: unknown = null;
        for (let idx = 0; idx < modes.length; idx++) {
          const m = modes[idx]!;
          try {
            imgBuf =
              m === "images"
                ? await this.callOpenAiImagesApi(entry, effectivePrompt, refPaths, timeoutMs)
                : await this.callOpenAiChatImage(entry, effectivePrompt, refPaths, timeoutMs);
            break;
          } catch (err) {
            lastErr = err;
            const msg = err instanceof Error ? err.message : String(err);
            const canSwitchEndpoint =
              idx + 1 < modes.length &&
              (/HTTP (?:404|405|501)\b/.test(msg) ||
                /unsupported|not found|not_found|invalid_url|chat\/completions|images\/generations|images\/edits/i.test(
                  msg,
                ));
            if (!canSwitchEndpoint) {
              throw err;
            }
          }
        }
        if (!imgBuf && lastErr) {
          throw lastErr;
        }
      }

      if (req.signal?.aborted || req.isCancelled?.()) return { ok: false, error: "当前轮次已取消" };
      const ext = imgBuf ? detectValidImageBufferExt(imgBuf) : null;
      if (!imgBuf || !ext) {
        return { ok: false, error: "接口响应中未找到合法的 PNG/JPG/WEBP/GIF 图像字节" };
      }

      const safeId = entry.id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 20) || "fb";
      const savedPath = path.join(
        outDir,
        `${safeId}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}.${ext}`,
      );
      await writeDrawResult(savedPath, imgBuf, req.signal);
      return { ok: true, savedPath };
    } catch (err) {
      const cleanErr = redactSecretsFromText(
        err instanceof Error ? err.message : String(err),
        [entry.apiKey],
      );
      return { ok: false, error: cleanErr.slice(0, 260) };
    }
  }

  private async downloadReturnedImageUrl(
    rawUrl: string,
    allowedBaseUrl: string,
    timeoutMs: number,
  ): Promise<Buffer> {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") {
      throw new Error("生图返回的图片 URL 协议非法");
    }
    const baseHost = new URL(allowedBaseUrl).host;
    const isSameConfiguredHost = u.host === baseHost;
    // 防 SSRF：除非与管理员显式配置的网关同源（如本地 127.0.0.1:3425），否则严禁访问内网回环/链路本地地址
    if (
      !isSameConfiguredHost &&
      (/^(?:localhost|127\.|10\.|169\.254\.|0\.)/i.test(u.hostname) ||
        /^192\.168\./.test(u.hostname) ||
        /^172\.(?:1[6-9]|2\d|3[01])\./.test(u.hostname) ||
        u.hostname === "::1" ||
        u.hostname === "[::1]")
    ) {
      throw new Error(`安全拦截：拒绝拉取非同源内网图片地址 (${u.hostname})`);
    }
    const resp = await this.fetchFn(rawUrl, { signal: AbortSignal.timeout(Math.min(30_000, timeoutMs)) });
    if (!resp.ok) {
      throw new Error(`下载返回图片 URL 失败 (HTTP ${resp.status})`);
    }
    return Buffer.from(await resp.arrayBuffer());
  }

  private async extractOpenAiImagesResult(
    data: Record<string, unknown>,
    baseUrl: string,
    timeoutMs: number,
  ): Promise<Buffer> {
    const arr = Array.isArray(data.data) ? (data.data as Array<Record<string, unknown>>) : [];
    const first = arr[0];
    if (!first) {
      throw new Error("images 接口返回的 data 数组为空");
    }
    if (typeof first.b64_json === "string" && first.b64_json.trim()) {
      return Buffer.from(first.b64_json.replace(/^data:[^;]+;base64,/, ""), "base64");
    }
    if (typeof first.url === "string" && first.url.trim()) {
      return this.downloadReturnedImageUrl(first.url.trim(), baseUrl, timeoutMs);
    }
    throw new Error("images 接口既未返回 b64_json 也未返回 url");
  }

  private async callOpenAiImagesApi(
    entry: FallbackProviderEntry,
    prompt: string,
    refPaths: string[],
    timeoutMs: number,
  ): Promise<Buffer> {
    const base = normalizeOpenAiBaseUrl(entry.baseUrl);
    const size = entry.size || "1024x1024";
    const includeRespFmt = !isGptImageSeries(entry.model);

    if (refPaths.length === 0) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (entry.apiKey) headers.Authorization = `Bearer ${entry.apiKey}`;
      const payload: Record<string, unknown> = {
        model: entry.model,
        prompt,
        n: 1,
        size,
      };
      if (includeRespFmt) {
        payload.response_format = "b64_json";
      }

      const resp = await this.fetchFn(`${base}/images/generations`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!resp.ok) {
        const errText = (await resp.text()).slice(0, 320);
        throw new Error(`HTTP ${resp.status}: ${errText}`);
      }
      const json = (await resp.json()) as Record<string, unknown>;
      return this.extractOpenAiImagesResult(json, base, timeoutMs);
    }

    // 图生图 / 改图：标准 /v1/images/edits multipart/form-data，自动兼容 image 与 image[] 字段
    const refItems = refPaths.map((p) => {
      const bytes = fs.readFileSync(p);
      const ext = detectValidImageBufferExt(bytes) ?? "png";
      return { bytes, ext, mime: extToMimeType(ext) };
    });

    const fieldCandidates = refItems.length > 1 ? ["image[]", "image"] : ["image", "image[]"];
    let lastError: Error | null = null;

    for (let idx = 0; idx < fieldCandidates.length; idx++) {
      const fieldName = fieldCandidates[idx]!;
      const form = new FormData();
      form.append("model", entry.model);
      form.append("prompt", prompt);
      form.append("n", "1");
      if (size) form.append("size", size);
      if (includeRespFmt) form.append("response_format", "b64_json");

      for (let i = 0; i < refItems.length; i++) {
        const item = refItems[i]!;
        const blob = new Blob([new Uint8Array(item.bytes)], { type: item.mime });
        form.append(fieldName, blob, `source_${i + 1}.${item.ext}`);
      }

      const headers: Record<string, string> = {};
      if (entry.apiKey) headers.Authorization = `Bearer ${entry.apiKey}`;

      const resp = await this.fetchFn(`${base}/images/edits`, {
        method: "POST",
        headers,
        body: form,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (resp.ok) {
        const json = (await resp.json()) as Record<string, unknown>;
        return this.extractOpenAiImagesResult(json, base, timeoutMs);
      }

      const errText = (await resp.text()).slice(0, 320);
      lastError = new Error(`HTTP ${resp.status}: ${errText}`);
      const isFieldMismatch =
        (resp.status === 400 || resp.status === 422) &&
        /\bimage(?:\[\])?\b/i.test(errText) &&
        idx + 1 < fieldCandidates.length;
      if (!isFieldMismatch) {
        throw lastError;
      }
    }

    throw lastError ?? new Error("images/edits 调用失败");
  }

  private async callOpenAiChatImage(
    entry: FallbackProviderEntry,
    prompt: string,
    refPaths: string[],
    timeoutMs: number,
  ): Promise<Buffer> {
    const base = normalizeOpenAiBaseUrl(entry.baseUrl);
    const contentParts: Array<Record<string, unknown>> = [{ type: "text", text: prompt }];
    for (const p of refPaths) {
      const bytes = fs.readFileSync(p);
      const ext = detectValidImageBufferExt(bytes) ?? "png";
      const mime = extToMimeType(ext);
      contentParts.push({
        type: "image_url",
        image_url: { url: `data:${mime};base64,${bytes.toString("base64")}` },
      });
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (entry.apiKey) headers.Authorization = `Bearer ${entry.apiKey}`;

    const resp = await this.fetchFn(`${base}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: entry.model,
        messages: [{ role: "user", content: contentParts }],
        stream: false,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!resp.ok) {
      const errText = (await resp.text()).slice(0, 320);
      throw new Error(`HTTP ${resp.status}: ${errText}`);
    }

    const data = (await resp.json()) as Record<string, unknown>;
    const choices = Array.isArray(data.choices) ? (data.choices as Array<Record<string, unknown>>) : [];
    const msg = (choices[0]?.message ?? {}) as Record<string, unknown>;

    // 1. 检查 message.images 扩展数组
    if (Array.isArray(msg.images) && msg.images.length > 0) {
      const imgEntry = msg.images[0] as Record<string, unknown>;
      const nestedUrl = String(
        (imgEntry?.image_url as Record<string, unknown> | undefined)?.url ?? imgEntry?.url ?? "",
      ).trim();
      if (nestedUrl.startsWith("data:image/")) {
        const b64 = nestedUrl.replace(/^data:[^;]+;base64,/, "");
        return Buffer.from(b64, "base64");
      }
      if (/^https?:\/\//i.test(nestedUrl)) {
        return this.downloadReturnedImageUrl(nestedUrl, base, timeoutMs);
      }
      if (typeof imgEntry?.b64_json === "string") {
        return Buffer.from(imgEntry.b64_json, "base64");
      }
    }

    // 2. 检查多模态数组型 message.content
    if (Array.isArray(msg.content)) {
      for (const part of msg.content as Array<Record<string, unknown>>) {
        const inlineData = (part.inline_data ?? part.inlineData) as Record<string, unknown> | undefined;
        if (typeof inlineData?.data === "string") {
          return Buffer.from(inlineData.data, "base64");
        }
        const imgUrl = String(
          (part.image_url as Record<string, unknown> | undefined)?.url ?? part.url ?? "",
        ).trim();
        if (imgUrl.startsWith("data:image/")) {
          return Buffer.from(imgUrl.replace(/^data:[^;]+;base64,/, ""), "base64");
        }
        if (/^https?:\/\//i.test(imgUrl)) {
          return this.downloadReturnedImageUrl(imgUrl, base, timeoutMs);
        }
      }
    }

    // 3. 检查字符串型 message.content 中的 data:image/...;base64,... 或 Markdown 图片链接
    const textContent =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? (msg.content as Array<Record<string, unknown>>)
              .map((p) => (typeof p.text === "string" ? p.text : ""))
              .join("\n")
          : "";

    const dataUriMatch = /data:image\/[a-zA-Z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)/.exec(textContent);
    if (dataUriMatch?.[1]) {
      return Buffer.from(dataUriMatch[1].replace(/\s+/g, ""), "base64");
    }

    const mdUrlMatch = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/i.exec(textContent);
    if (mdUrlMatch?.[1]) {
      return this.downloadReturnedImageUrl(mdUrlMatch[1], base, timeoutMs);
    }

    throw new Error("chat/completions 响应中未找到可解析的图片数据");
  }

  private async callGeminiNativeImage(
    entry: FallbackProviderEntry,
    prompt: string,
    refPaths: string[],
    timeoutMs: number,
  ): Promise<Buffer> {
    const base = normalizeGeminiBaseUrl(entry.baseUrl);
    const cleanModel = entry.model.replace(/^models\//, "");
    const parts: Array<Record<string, unknown>> = [{ text: prompt }];
    for (const p of refPaths) {
      const bytes = fs.readFileSync(p);
      const ext = detectValidImageBufferExt(bytes) ?? "png";
      parts.push({
        inlineData: {
          mimeType: extToMimeType(ext),
          data: bytes.toString("base64"),
        },
      });
    }

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (entry.apiKey) {
      headers["x-goog-api-key"] = entry.apiKey;
    }

    const resp = await this.fetchFn(
      `${base}/models/${encodeURIComponent(cleanModel)}:generateContent`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseModalities: ["TEXT", "IMAGE"],
          },
        }),
        signal: AbortSignal.timeout(timeoutMs),
      },
    );

    if (!resp.ok) {
      const errText = (await resp.text()).slice(0, 320);
      throw new Error(`HTTP ${resp.status}: ${errText}`);
    }

    const data = (await resp.json()) as {
      candidates?: Array<{
        content?: {
          parts?: Array<{
            inlineData?: { data?: string };
            inline_data?: { data?: string };
          }>;
        };
      }>;
    };

    for (const cand of data.candidates ?? []) {
      for (const part of cand.content?.parts ?? []) {
        const b64 = part.inlineData?.data ?? part.inline_data?.data;
        if (b64) {
          return Buffer.from(b64, "base64");
        }
      }
    }
    throw new Error("Gemini generateContent 响应中未返回 inlineData 图像");
  }

  private resolveGrokCliExecutable(rawBaseUrl: string): string {
    const trimmed = String(rawBaseUrl ?? "").trim();
    if (
      trimmed &&
      trimmed !== "grok://cli" &&
      !trimmed.startsWith("http://") &&
      !trimmed.startsWith("https://") &&
      /grok(?:\.(?:exe|cmd|bat|mjs|cjs|js))?$/i.test(trimmed) &&
      fs.existsSync(trimmed)
    ) {
      return path.resolve(trimmed);
    }
    return resolveDefaultGrokCliBin();
  }

  /**
   * 直接调用本机官方 Grok CLI (`~/.grok/bin/grok.exe`) 走本地代理完成文生图 (`image_gen`) 或图生图改图 (`image_edit`)：
   * - 免去一切第三方反代进程（后台 0 常驻内存）；
   * - 使用 `--tools image_gen` 或 `--tools image_edit` 严格白名单锁定仅允许内置画图工具（禁命令执行、禁读写其他文件、禁联网搜索）；
   * - 提取出图字节后立即自动清理 `~/.grok/sessions` 下的临时会话目录，避免磁盘堆积。
   */
  private async callGrokCliImage(
    entry: FallbackProviderEntry,
    prompt: string,
    refPaths: string[],
    timeoutMs: number,
    cfg?: AppConfig,
    subscriptionOnly = false,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const grokBin = this.resolveGrokCliExecutable(entry.baseUrl);
    const model = entry.model.trim() || "grok-4.7-build-fast";
    const proxyUrl = String(
      cfg?.network?.proxy_url || process.env.HTTPS_PROXY || process.env.HTTP_PROXY || "",
    ).trim();
    const noProxy = cfg?.network?.no_proxy || process.env.NO_PROXY || "localhost,127.0.0.1,::1";
    const workDir = path.join(this.rootDir, "data", "state", "grok_cli_workdir");
    fs.mkdirSync(workDir, { recursive: true });

    if (this.grokCliRunner) {
      return this.grokCliRunner({
        grokBin,
        signal,
        model,
        prompt,
        refPaths,
        proxyUrl,
        noProxy,
        timeoutMs,
        workDir,
      });
    }

    if (!fs.existsSync(grokBin)) {
      throw new Error(`未找到本机官方 Grok CLI 可执行文件 (${grokBin})`);
    }

    const isEdit = refPaths.length > 0;
    const allowedTools = isEdit ? "image_edit" : "image_gen";
    const sysPrompt = isEdit
      ? "You are a headless image-editing worker. Immediately call the built-in image_edit tool once with the provided reference image absolute path(s) in the `image` array parameter and the edit instruction in `prompt` (do NOT call search_tool or ask questions), then reply with ONLY the saved image file path."
      : "You are a headless image-generation worker. Immediately call the built-in image_gen tool once with the requested description in `prompt` (do NOT call search_tool or ask questions), then reply with ONLY the saved image file path.";
    const userPrompt = isEdit
      ? `Reference image absolute path(s) for image_edit.image:\n${JSON.stringify(refPaths)}\n\nEdit instruction:\n${prompt}`
      : prompt;

    const cliArgs = [
      "-m",
      model,
      "--reasoning-effort",
      "low",
      "--no-memory",
      "--disable-web-search",
      "--no-subagents",
      "--no-plan",
      "--tools",
      allowedTools,
      "--always-approve",
      "--max-turns",
      "4",
      "--cwd",
      workDir,
      "--system-prompt-override",
      sysPrompt,
      "--output-format",
      "json",
      "-p",
      userPrompt,
    ];

    const grokEnv = buildAllowlistedChildEnv({
      proxy_url: proxyUrl,
      no_proxy: noProxy,
    });
    if (!subscriptionOnly && process.env.XAI_API_KEY) {
      grokEnv.XAI_API_KEY = process.env.XAI_API_KEY;
    }
    const { stdout } = await runBoundedCliCommand({
      bin: grokBin,
      args: cliArgs,
      cwd: workDir,
      signal,
      timeoutMs,
      maxStdoutBytes: 16 * 1024 * 1024,
      env: grokEnv,
    });

    const trimmedOut = stdout.trim();
    let parsed: {
      sessionId?: string;
      session_id?: string;
      result?: string;
      text?: string;
      is_error?: boolean;
    } = {};
    try {
      parsed = JSON.parse(trimmedOut) as typeof parsed;
    } catch {
      // 兼容前导日志行，截取最后一个完整 JSON 对象
      const idx = trimmedOut.indexOf("{");
      if (idx >= 0) {
        parsed = JSON.parse(trimmedOut.slice(idx)) as typeof parsed;
      }
    }

    const sessionId = String(parsed.sessionId ?? parsed.session_id ?? "").trim();
    const sessionsRoot = path.join(os.homedir(), ".grok", "sessions");
    let sessionDirToClean = "";
    let foundImageBuf: Buffer | null = null;

    if (sessionId && /^[a-zA-Z0-9_-]{12,64}$/.test(sessionId) && fs.existsSync(sessionsRoot)) {
      const candidateDirs: string[] = [
        path.join(sessionsRoot, encodeURIComponent(workDir), sessionId),
      ];
      try {
        for (const sub of await fs.promises.readdir(sessionsRoot, { withFileTypes: true })) {
          if (!sub.isDirectory()) continue;
          const cand = path.join(sessionsRoot, sub.name, sessionId);
          if (!candidateDirs.includes(cand)) candidateDirs.push(cand);
        }
      } catch {
        // ignore
      }

      for (const sDir of candidateDirs) {
        if (!fs.existsSync(sDir) || path.relative(sDir, await fs.promises.realpath(sDir))) continue;
        sessionDirToClean = sDir;
        const imgDir = path.join(sDir, "images");
        if (!fs.existsSync(imgDir) || path.relative(imgDir, await fs.promises.realpath(imgDir))) continue;
        const entries = await fs.promises.readdir(imgDir, { withFileTypes: true });
        const files = (await Promise.all(entries.filter(e => e.isFile()).map(async e => {
          const fp = path.join(imgDir, e.name);
          const st = await fs.promises.lstat(fp);
          return { fp, isFile: st.isFile() && st.nlink === 1, mtimeMs: st.mtimeMs, size: st.size };
        })))
          .filter(f => f.isFile && f.size > 32 && (!subscriptionOnly || f.size <= (cfg?.limits?.max_media_bytes ?? 24 * 1024 * 1024)))
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        for (const f of files) {
          const buf = await fs.promises.readFile(f.fp);
          if (detectValidImageBufferExt(buf)) {
            foundImageBuf = buf;
            break;
          }
        }
        if (foundImageBuf) break;
      }
    }

    // 兜底：若 JSON 文本中给出了严格位于 ~/.grok/sessions 内部的图片路径，校验沙箱边界后读取
    if (!subscriptionOnly && !foundImageBuf && fs.existsSync(sessionsRoot)) {
      const rawText = String(parsed.result ?? parsed.text ?? "").trim();
      const realSessionsRoot = fs.realpathSync(sessionsRoot);
      const pathMatch = /([A-Za-z]:\\[^\r\n"<>|]+?\.(?:jpg|jpeg|png|webp|gif))/i.exec(rawText);
      if (pathMatch?.[1] && fs.existsSync(pathMatch[1])) {
        const realImg = fs.realpathSync(pathMatch[1]);
        const rel = path.relative(realSessionsRoot, realImg);
        if (rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          const buf = fs.readFileSync(realImg);
          if (detectValidImageBufferExt(buf)) {
            foundImageBuf = buf;
          }
        }
      }
    }

    if (sessionDirToClean) {
      try {
        await fs.promises.rm(sessionDirToClean, { recursive: true, force: true });
      } catch {
        // ignore transient lock
      }
    }

    if (!foundImageBuf) {
      const hint = String(parsed.result ?? parsed.text ?? "").replace(/\s+/g, " ").slice(0, 180);
      throw new Error(`Grok CLI 未产出有效图片${hint ? `（返回：${hint}）` : ""}`);
    }

    return foundImageBuf;
  }

  async runLocalDraw(req: LocalDrawRequest, cfg: AppConfig): Promise<LocalDrawResult> {
    const provider = cfg.drawing.provider;
    const backend = this.backends[provider];
    if (!backend) {
      return {
        ok: false,
        provider,
        durationMs: 0,
        error: `当前画图引擎设为 "${provider}"（路线 A），请优先调用内置 generate_image 工具后再调 qq_send_image 发送；若 generate_image 失败或被拒，请调用 qq_draw_fallback 走备用通道`,
      };
    }
    const outDir = path.join(this.generatedRootDir, scopeToSafeDir(req.scopeKey));
    if (req.signal && req.referenceImagePath && !fs.existsSync(req.referenceImagePath)) {
      return { ok: false, provider, durationMs: 0, error: "参考图已失效，停止改图" };
    }
    const result = await backend.generate(req, cfg, outDir);
    if (req.signal && req.referenceImagePath && result.ok && result.savedPath) {
      const sim = await verifyEditedDrawing(result.savedPath, [req.referenceImagePath], req.signal);
      if (sim.isSameAsOriginal) {
        return { ok: false, provider, durationMs: result.durationMs, error: "本地改图返回了原图，停止发送" };
      }
    }
    return result;
  }

  async checkLocalBackendHealth(cfg: AppConfig): Promise<{ provider: string; isLocal: boolean; healthy: boolean }> {
    const provider = cfg.drawing.provider;
    const backend = this.backends[provider];
    if (!backend) {
      return { provider, isLocal: false, healthy: true };
    }
    const healthy = await backend.checkHealth(cfg);
    return { provider, isLocal: true, healthy };
  }
}
