import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectValidImageBufferExt } from "../drawing/image-provider.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");
let cachedFfmpegBinary: string | null | undefined;

/**
 * 自动定位本机可用 ffmpeg 二进制（兼容显式传入、项目虚拟环境 imageio_ffmpeg、WinGet Links 与系统 PATH）。
 */
export function resolveFfmpegBinary(override?: string | null): string | null {
  if (override && fs.existsSync(override)) {
    return override;
  }
  if (cachedFfmpegBinary !== undefined) {
    if (cachedFfmpegBinary && fs.existsSync(cachedFfmpegBinary)) {
      return cachedFfmpegBinary;
    }
    cachedFfmpegBinary = undefined;
  }

  const searchDirs: string[] = [
    path.join(PROJECT_ROOT, ".venv", "Lib", "site-packages", "imageio_ffmpeg", "binaries"),
    path.join(PROJECT_ROOT, "runtime", "python", "Lib", "site-packages", "imageio_ffmpeg", "binaries"),
  ];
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
      "pad=320:320:(ow-iw)/2:(oh-ih)/2:color=0x202020",
      `tile=${tileLayout}:padding=4:margin=4:color=0x202020`,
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
