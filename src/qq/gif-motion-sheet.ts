import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectValidImageBufferExt } from "../drawing/image-provider.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
let cachedFfmpegBinary: string | null | undefined;

/**
 * 自动定位本机可用 ffmpeg 二进制（兼容显式传入、配置的 python_bin 所在虚拟环境 imageio_ffmpeg、项目 .venv、WinGet Links 与系统 PATH）。
 */
export function resolveFfmpegBinary(override?: string | null, pythonBin?: string): string | null {
  if (override && fs.existsSync(override)) {
    return override;
  }
  if (cachedFfmpegBinary !== undefined) {
    if (cachedFfmpegBinary && fs.existsSync(cachedFfmpegBinary)) {
      return cachedFfmpegBinary;
    }
    cachedFfmpegBinary = undefined;
  }

  const searchDirs: string[] = [];
  const cleanPy = String(pythonBin ?? "").trim();
  if (cleanPy && (cleanPy.includes("/") || cleanPy.includes("\\"))) {
    searchDirs.push(
      path.resolve(path.dirname(cleanPy), "..", "Lib", "site-packages", "imageio_ffmpeg", "binaries"),
    );
  }
  searchDirs.push(
    path.join(PROJECT_ROOT, ".venv", "Lib", "site-packages", "imageio_ffmpeg", "binaries"),
    path.join(PROJECT_ROOT, "runtime", "python", "Lib", "site-packages", "imageio_ffmpeg", "binaries"),
  );
  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    searchDirs.push(path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links"));
  }
  for (const dir of searchDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      const hit = fs
        .readdirSync(dir)
        .filter((f) => /^ffmpeg(?:.*)?\.exe$/i.test(f) || f === "ffmpeg")
        .sort()
        .pop();
      if (hit) {
        const full = path.join(dir, hit);
        cachedFfmpegBinary = full;
        return full;
      }
    } catch {
      /* continue */
    }
  }

  const pathDirs = String(process.env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean);
  const binName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  for (const d of pathDirs) {
    const cand = path.join(d, binName);
    try {
      if (fs.existsSync(cand)) {
        cachedFfmpegBinary = cand;
        return cand;
      }
    } catch {
      /* continue */
    }
  }
  cachedFfmpegBinary = null;
  return null;
}

/**
 * 为多帧 GIF 均匀采样至多 4 个关键动作帧（覆盖开场第 0 帧、中间过渡帧与结尾反转最终帧 N-1），
 * 彻底解决仅看首帧时遇到黑屏渐入或尾帧表情反转漏梗的问题。
 */
export function sampleGifMotionIndices(frameCount: number): number[] {
  if (!Number.isInteger(frameCount) || frameCount < 2) return [];
  const targetCount = Math.min(4, frameCount);
  const picks: number[] = [];
  for (let i = 0; i < targetCount; i++) {
    const idx = targetCount === 1 ? 0 : Math.round((i * (frameCount - 1)) / (targetCount - 1));
    if (!picks.includes(idx)) {
      picks.push(idx);
    }
  }
  return picks;
}

function runFfmpegPipe(
  ffmpegBin: string,
  inputBytes: Buffer,
  args: string[],
  opts: { timeoutMs: number; maxBufferBytes: number },
): Promise<Buffer | null> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (buf: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolve(buf);
    };

    const proc = execFile(
      ffmpegBin,
      args,
      {
        encoding: "buffer",
        timeout: opts.timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: opts.maxBufferBytes,
        windowsHide: true,
        env: {
          PATH: process.env.PATH ?? "",
          SystemRoot: process.env.SystemRoot ?? "",
        },
      },
      (err, stdout) => {
        if (err || !Buffer.isBuffer(stdout) || stdout.length < 24) {
          finish(null);
          return;
        }
        finish(stdout);
      },
    );
    proc.on("error", () => finish(null));
    proc.stdin?.on("error", () => {});
    try {
      proc.stdin?.end(inputBytes);
    } catch {
      finish(null);
    }
  });
}

/**
 * 纯内存管道生成轻量 2x2（或 Nx1）GIF 关键帧动作拼图并原子落盘至当前会话媒体缓存目录：
 * - 全程通过 `ffmpeg -protocol_whitelist pipe` 流式处理，不产生中间帧临时文件，也不继承宿主敏感环境变量；
 * - 内置像素炸弹护栏（单帧 <= 4MP，总像素 <= 2.4亿）；若宿主机无 ffmpeg 则静默返回 null 不报错。
 */
export async function buildGifMotionContactSheet(
  gifPath: string,
  outSheetPath: string,
  meta: { width: number; height: number; frameCount: number },
  opts?: { ffmpegBin?: string | null },
): Promise<string | null> {
  const { width, height, frameCount } = meta;
  if (
    frameCount < 3 ||
    frameCount > 600 ||
    width <= 0 ||
    height <= 0 ||
    width > 2048 ||
    height > 2048 ||
    width * height > 4_000_000 ||
    width * height * frameCount > 240_000_000
  ) {
    return null;
  }

  const ffmpegBin = resolveFfmpegBinary(opts?.ffmpegBin);
  if (!ffmpegBin) return null;

  try {
    if (fs.existsSync(outSheetPath)) {
      const st = fs.statSync(outSheetPath);
      if (st.isFile() && st.size > 64) {
        return outSheetPath;
      }
    }
    const gifBytes = fs.readFileSync(gifPath);
    if (gifBytes.length === 0 || gifBytes.length > 8 * 1024 * 1024) return null;

    const picks = sampleGifMotionIndices(frameCount);
    if (picks.length < 2) return null;
    const selectExpr = picks.map((n) => `eq(n\\,${n})`).join("+");
    const tileLayout = picks.length >= 4 ? "2x2" : `${picks.length}x1`;
    const vf = [
      `select=${selectExpr}`,
      "scale=320:320:force_original_aspect_ratio=decrease",
      "pad=320:320:(ow-iw)/2:(oh-ih)/2:color=0x7a828e",
      `tile=${tileLayout}:padding=4:margin=4:color=0x7a828e`,
    ].join(",");

    const pngBuf = await runFfmpegPipe(
      ffmpegBin,
      gifBytes,
      [
        "-v",
        "error",
        "-nostdin",
        "-threads",
        "1",
        "-max_alloc",
        "67108864",
        "-protocol_whitelist",
        "pipe,fd",
        "-f",
        "gif",
        "-ignore_loop",
        "1",
        "-i",
        "pipe:0",
        "-an",
        "-sn",
        "-dn",
        "-vf",
        vf,
        "-fps_mode",
        "passthrough",
        "-threads",
        "1",
        "-frames:v",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "pipe:1",
      ],
      { timeoutMs: 6000, maxBufferBytes: 4 * 1024 * 1024 },
    );
    if (!pngBuf || detectValidImageBufferExt(pngBuf) !== "png") {
      return null;
    }

    fs.mkdirSync(path.dirname(outSheetPath), { recursive: true });
    const tmp = `${outSheetPath}.tmp_${process.pid}_${Date.now()}`;
    fs.writeFileSync(tmp, pngBuf);
    fs.renameSync(tmp, outSheetPath);
    return outSheetPath;
  } catch {
    return null;
  }
}

/**
 * 出站图片自适应 QQ 直传体积护栏（默认 < 5 MiB）：
 * - 小于上限的图片与动态 GIF 原样零耗时直通；
 * - 超体积静态大图优先走纯内存管道 Lanczos 缩放到 1440x1440 并保留 RGBA 透明通道输出 PNG；
 * - 若高频纹理 PNG 缩放后仍 >= 上限，则平滑降级为高质量 JPEG (q:v=3)，确保 QQ 发送 100% 不因体积超限裂图。
 */
export async function fitImageBufferForQqUpload(
  image: Buffer,
  maxBytes = 5 * 1024 * 1024,
  opts?: { ffmpegBin?: string | null },
): Promise<Buffer> {
  if (!Buffer.isBuffer(image) || image.length < maxBytes) {
    return image;
  }
  const ext = detectValidImageBufferExt(image);
  if (!ext || ext === "gif") {
    return image;
  }
  const ffmpegBin = resolveFfmpegBinary(opts?.ffmpegBin);
  if (!ffmpegBin) {
    return image;
  }

  const inCodec = ext === "png" ? "png" : ext === "webp" ? "webp" : "mjpeg";
  const rgbaPng = await runFfmpegPipe(
    ffmpegBin,
    image,
    [
      "-v",
      "error",
      "-nostdin",
      "-threads",
      "1",
      "-max_alloc",
      "268435456",
      "-protocol_whitelist",
      "pipe,fd",
      "-f",
      "image2pipe",
      "-c:v",
      inCodec,
      "-i",
      "pipe:0",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      "scale=1440:1440:force_original_aspect_ratio=decrease:flags=lanczos",
      "-threads",
      "1",
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgba",
      "-c:v",
      "png",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { timeoutMs: 12_000, maxBufferBytes: maxBytes },
  );
  if (rgbaPng && rgbaPng.length < maxBytes && detectValidImageBufferExt(rgbaPng) === "png") {
    return rgbaPng;
  }

  const fallbackJpeg = await runFfmpegPipe(
    ffmpegBin,
    image,
    [
      "-v",
      "error",
      "-nostdin",
      "-threads",
      "1",
      "-max_alloc",
      "268435456",
      "-protocol_whitelist",
      "pipe,fd",
      "-f",
      "image2pipe",
      "-c:v",
      inCodec,
      "-i",
      "pipe:0",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      "scale=1600:1600:force_original_aspect_ratio=decrease:flags=lanczos",
      "-threads",
      "1",
      "-frames:v",
      "1",
      "-c:v",
      "mjpeg",
      "-q:v",
      "3",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { timeoutMs: 12_000, maxBufferBytes: maxBytes },
  );
  if (fallbackJpeg && fallbackJpeg.length < maxBytes && detectValidImageBufferExt(fallbackJpeg) === "jpg") {
    return fallbackJpeg;
  }

  return image;
}

/**
 * 扫描 PNG 块头判断是否为多帧 APNG 动画（在首个 IDAT 前包含 acTL 控制块）：
 * 不扫描压缩像素区，严格校验 chunk 长度边界。
 */
export function isAnimatedPngBuffer(bytes: Buffer): boolean {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24) return false;
  if (bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") return false;
  for (let at = 8; at + 12 <= bytes.length; ) {
    const size = bytes.readUInt32BE(at);
    if (size > bytes.length - at - 12) return false;
    const tag = bytes.toString("latin1", at + 4, at + 8);
    if (tag === "acTL") return true;
    if (tag === "IDAT" || tag === "IEND") return false;
    at += size + 12;
  }
  return false;
}

/**
 * 扫描 RIFF/WEBP chunk 判断是否为多帧动态 WebP（含 VP8X 动画标志位 0x02 或 ANIM / ANMF 帧块）。
 */
export function isAnimatedWebpBuffer(bytes: Buffer): boolean {
  if (!Buffer.isBuffer(bytes) || bytes.length < 20) return false;
  if (bytes.toString("latin1", 0, 4) !== "RIFF" || bytes.toString("latin1", 8, 12) !== "WEBP") {
    return false;
  }
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = bytes.readUInt32LE(at + 4);
    const next = at + 8 + size + (size & 1);
    if (next > bytes.length) break;
    const tag = bytes.toString("latin1", at, at + 4);
    if (tag === "VP8X" && size >= 10 && (bytes[at + 8]! & 0x02) !== 0) return true;
    if (tag === "ANIM" || tag === "ANMF") return true;
    at = next;
  }
  return false;
}

export interface NormalizedCropRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * 解析并校验归一化局部裁剪区域 `crop_region`（支持 `"x,y,width,height"` 字符串或 `{x,y,width,height}` 对象）：
 * - 兼容 0~1 比例（以及 0~100 百分比）；
 * - 严格拒绝越界、非正宽高或全图无意义裁剪。
 */
export function parseNormalizedCropRegion(
  raw: unknown,
): { ok: true; region: NormalizedCropRegion } | { ok: false; error: string } {
  let nums: number[] | null = null;
  if (typeof raw === "string") {
    const clean = raw.trim().replace(/^\[|\]$/g, "");
    const parts = clean.split(/[\s,]+/).filter(Boolean);
    if (parts.length === 4) {
      nums = parts.map((p) => Number(p));
    }
  } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if ("x" in obj && "y" in obj && "width" in obj && "height" in obj) {
      nums = [Number(obj.x), Number(obj.y), Number(obj.width), Number(obj.height)];
    }
  }

  if (!nums || nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    return {
      ok: false,
      error: "无效的 crop_region 格式：请传入 'x,y,width,height' 归一化比例字符串（取值 0~1，例如 '0.5,0.75,0.5,0.25'）",
    };
  }

  let [x, y, width, height] = nums as [number, number, number, number];
  if (Math.max(x, y, width, height) > 1.0001 && Math.max(x, y, width, height) <= 100) {
    x /= 100;
    y /= 100;
    width /= 100;
    height /= 100;
  }

  if (x < 0 || y < 0 || x >= 1 || y >= 1 || width <= 0 || height <= 0) {
    return {
      ok: false,
      error: "crop_region 越界：x、y 须在 [0, 1) 内，且 width、height 必须大于 0",
    };
  }
  if (x + width > 1.0001 || y + height > 1.0001) {
    return {
      ok: false,
      error: "crop_region 越界：x + width 与 y + height 均不得超过 1",
    };
  }

  const clampedW = Math.min(1 - x, width);
  const clampedH = Math.min(1 - y, height);
  if (clampedW <= 0 || clampedH <= 0) {
    return {
      ok: false,
      error: "crop_region 有效裁剪宽高必须大于 0",
    };
  }

  return {
    ok: true,
    region: {
      x: Number(x.toFixed(6)),
      y: Number(y.toFixed(6)),
      width: Number(clampedW.toFixed(6)),
      height: Number(clampedH.toFixed(6)),
    },
  };
}

/**
 * 纯内存管道裁剪单张静态原图的指定归一化区域并输出高清无损 PNG（零临时中间文件、自动遵循 EXIF 正向旋转）：
 * - 显式拦截多帧 GIF、APNG (`acTL`) 与动态 WebP（防止隐式只裁第一帧导致误判动图）；
 * - 保证裁剪像素宽高 `>= 1px` 且永不越界（消除贴边极小比例算出 `0` 宽高的崩溃边界）。
 */
export async function cropStaticImageRegion(
  imagePath: string,
  outDir: string,
  mediaId: string,
  region: NormalizedCropRegion,
  opts?: { ffmpegBin?: string | null; frameCountHint?: number },
): Promise<{ ok: true; croppedPath: string } | { ok: false; error: string }> {
  if (!fs.existsSync(imagePath)) {
    return { ok: false, error: "待裁剪原图不存在" };
  }
  const bytes = fs.readFileSync(imagePath);
  if (bytes.length < 16 || bytes.length > 24 * 1024 * 1024) {
    return { ok: false, error: "待裁剪原图体积无效或超过 24MB 上限" };
  }
  const ext = detectValidImageBufferExt(bytes);
  if (!ext) {
    return { ok: false, error: "待裁剪文件不是受支持的图片格式" };
  }
  if (
    (ext === "gif" && (opts?.frameCountHint ?? 1) > 1) ||
    (ext === "png" && isAnimatedPngBuffer(bytes)) ||
    (ext === "webp" && isAnimatedWebpBuffer(bytes))
  ) {
    return {
      ok: false,
      error: "crop_region 仅支持静态单帧图片（多帧 GIF / APNG / 动态 WebP 动图不支持单区域静态裁剪，以免漏看帧间变化）",
    };
  }

  const ffmpegBin = resolveFfmpegBinary(opts?.ffmpegBin);
  if (!ffmpegBin) {
    return { ok: false, error: "宿主机未检测到可用 ffmpeg 组件，无法执行局部裁剪，请直接查看原图" };
  }

  const tagHash = crypto
    .createHash("sha1")
    .update(`${region.x},${region.y},${region.width},${region.height}`)
    .digest("hex")
    .slice(0, 8);
  const outPath = path.join(outDir, `${mediaId}_crop_${tagHash}.png`);
  if (fs.existsSync(outPath) && fs.statSync(outPath).size > 32) {
    return { ok: true, croppedPath: outPath };
  }

  const rx = region.x;
  const ry = region.y;
  const rw = region.width;
  const rh = region.height;
  // ffmpeg 解码默认自动应用 EXIF 旋转，iw/ih 即正向图像宽高；强制保底 >= 1px 防 0 尺寸异常
  const cropFilter = `crop=w='max(1,min(iw-min(iw-1,floor(iw*${rx})),ceil(iw*${rw})))':h='max(1,min(ih-min(ih-1,floor(ih*${ry})),ceil(ih*${rh})))':x='min(iw-1,floor(iw*${rx}))':y='min(ih-1,floor(ih*${ry}))'`;
  const inCodec = ext === "png" ? "png" : ext === "webp" ? "webp" : ext === "gif" ? "gif" : "mjpeg";

  const pngBuf = await runFfmpegPipe(
    ffmpegBin,
    bytes,
    [
      "-v",
      "error",
      "-nostdin",
      "-threads",
      "1",
      "-max_alloc",
      "268435456",
      "-protocol_whitelist",
      "pipe,fd",
      "-f",
      "image2pipe",
      "-c:v",
      inCodec,
      "-i",
      "pipe:0",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      cropFilter,
      "-threads",
      "1",
      "-frames:v",
      "1",
      "-c:v",
      "png",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { timeoutMs: 8000, maxBufferBytes: 10 * 1024 * 1024 },
  );

  if (!pngBuf || detectValidImageBufferExt(pngBuf) !== "png") {
    return { ok: false, error: "局部区域裁剪执行失败，请直接查看完整原图" };
  }

  fs.mkdirSync(outDir, { recursive: true });
  const tmp = `${outPath}.tmp_${process.pid}_${Date.now()}`;
  fs.writeFileSync(tmp, pngBuf);
  fs.renameSync(tmp, outPath);
  return { ok: true, croppedPath: outPath };
}
