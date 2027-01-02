import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scopeToSafeDir, type ConfigManager } from "../config.ts";
import type { MediaItemRow, RuntimeDB } from "../db.ts";
import {
  analyzePcm16AudioSignal,
  isValidVoiceAudioMagic,
  resolveVoiceWorkerCommand,
  transcribeLocalVoiceBytes,
  validateAndExtractPcm16Wav,
} from "./voice-transcriber.ts";
import { isStickerAllowedInScope } from "./sticker-matcher.ts";
import { SingleFlight } from "./single-flight.ts";

export interface InboundMediaDescriptor {
  kind: "image" | "sticker" | "voice" | "video" | "file";
  md5?: string;
  fileRef?: string;
  fileName?: string;
  fileHash?: string;
  url?: string;
  summary?: string;
  packageId?: string;
  emojiId?: string;
  subType?: number;
  sizeBytes?: number;
  durationSec?: number;
  sourceMsgId?: string;
  sourceForwardId?: string;
}

export interface MaterializedMediaResult {
  ok: boolean;
  localPath?: string;
  extraPaths?: string[];
  fileName?: string;
  mimeHint?: string;
  sizeBytes?: number;
  originalSizeBytes?: number;
  transcript?: string;
  isNearSilence?: boolean;
  peakAmplitude?: number;
  audioDurationSec?: number;
  degradedMode?: "compressed_mp4" | "audio_and_keyframes" | "expired_thumb_only" | "transcript_only";
  note?: string;
  error?: string;
}

const DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB 流式原片上限
const DEFAULT_DIRECT_VIDEO_MAX_BYTES = 20 * 1024 * 1024; // <= 20 MB 原片免转码直通

export interface RegisteredMediaPlaceholder {
  mediaId: string;
  kind: "image" | "sticker" | "voice" | "video" | "file";
  placeholderText: string;
  knownStickerHit: boolean;
}

const WIN_RESERVED_DEVICE_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

export function sanitizeSafeFileName(rawName: unknown, fallback = "document.txt"): string {
  const base = path
    .basename(String(rawName ?? "").replace(/\\/g, "/"))
    .replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, 120);
  if (!base || WIN_RESERVED_DEVICE_RE.test(base)) {
    return fallback;
  }
  return base;
}

export function formatHumanBytes(bytes: number): string {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "未知大小";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function detectImageExt(buf: Buffer): string | null {
  if (buf.length < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "png";
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "jpg";
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return "gif";
  // WEBP: RIFF....WEBP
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
  // BMP: 42 4D
  if (buf[0] === 0x42 && buf[1] === 0x4d) return "bmp";
  return null;
}

function isValidMp3Header(buf: Buffer): boolean {
  if (buf.length < 4) return false;
  // ID3 tag header
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return true;
  // MPEG audio frame sync (11 set bits)
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) return true;
  return false;
}

function isValidMp4Header(buf: Buffer): boolean {
  if (buf.length < 12) return false;
  // ....ftyp
  return buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70;
}

function isValidVideoContainerHeader(buf: Buffer): boolean {
  if (isValidMp4Header(buf)) return true;
  if (buf.length < 12) return false;
  // QuickTime MOV without ftyp box (....moov / ....wide / ....mdat / ....free)
  const box = buf.subarray(4, 8).toString("ascii");
  if (box === "moov" || box === "wide" || box === "mdat" || box === "free") return true;
  // Matroska / WebM EBML header: 1A 45 DF A3
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true;
  return false;
}

/** 识别可通过多模态视频/图片安全管线查看的群文件扩展名（其余任意群压缩包/可执行文件仍保持隔离不自动拉取） */
export function classifyGroupFileMediaKind(fileName: string): "video" | "image" | null {
  const clean = String(fileName ?? "").trim();
  if (/\.(?:mp4|mov|m4v|webm|mkv)$/i.test(clean)) return "video";
  if (/\.(?:png|jpe?g|webp|gif)$/i.test(clean)) return "image";
  return null;
}

function extractMd5Hex(input: string): string {
  const m = input.match(/([a-fA-F0-9]{32})/);
  return m ? m[1]!.toLowerCase() : "";
}

function recentYearMonths(now = new Date()): string[] {
  const out: string[] = [];
  for (let offset = 0; offset <= 2; offset++) {
    const d = new Date(now.getFullYear(), now.getMonth() - offset, 1);
    const ym = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
    out.push(ym);
  }
  return out;
}

export class MediaResolver {
  private readonly configMgr: ConfigManager;
  private readonly db: RuntimeDB;
  private readonly agentHomeDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly ffmpegBinOverride?: string;
  private readonly maxVideoDownloadBytes: number;
  private readonly directVideoMaxBytes: number;
  private readonly compressedVideoMaxBytes: number;
  private cachedFfmpegExe: string | null = null;
  private readonly mediaFlights = new SingleFlight<string, MaterializedMediaResult>();
  private readonly avatarFlights = new SingleFlight<
    string,
    {
      ok: boolean;
      mediaId?: string;
      localPath?: string;
      avatarUrl?: string;
      ext?: string;
      sizeBytes?: number;
      cached?: boolean;
      error?: string;
    }
  >();

  constructor(opts: {
    configMgr: ConfigManager;
    db: RuntimeDB;
    agentHomeDir: string;
    fetchImpl?: typeof fetch;
    ffmpegBin?: string;
    maxVideoDownloadBytes?: number;
    directVideoMaxBytes?: number;
    compressedVideoMaxBytes?: number;
  }) {
    this.configMgr = opts.configMgr;
    this.db = opts.db;
    this.agentHomeDir = path.resolve(opts.agentHomeDir);
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.ffmpegBinOverride = opts.ffmpegBin;
    this.maxVideoDownloadBytes = opts.maxVideoDownloadBytes ?? DEFAULT_MAX_VIDEO_DOWNLOAD_BYTES;
    this.directVideoMaxBytes = opts.directVideoMaxBytes ?? DEFAULT_DIRECT_VIDEO_MAX_BYTES;
    this.compressedVideoMaxBytes = opts.compressedVideoMaxBytes ?? 22 * 1024 * 1024;
  }

  /** Stage 0: 零IO延迟元数据入库 + 已知表情包 MD5 秒级语义命中 */
  registerInboundMedia(scopeKey: string, desc: InboundMediaDescriptor): RegisteredMediaPlaceholder {
    const md5 = (desc.md5 ? extractMd5Hex(desc.md5) : "") || extractMd5Hex(desc.fileRef ?? "") || extractMd5Hex(desc.url ?? "");
    const suffix = md5 ? md5.slice(0, 12) : crypto.randomBytes(6).toString("hex");
    const prefix =
      desc.kind === "sticker"
        ? "stk"
        : desc.kind === "image"
          ? "img"
          : desc.kind === "voice"
            ? "voc"
            : desc.kind === "file"
              ? "fil"
              : "vid";
    const mediaId = `${prefix}_${suffix}_${crypto.randomBytes(3).toString("hex")}`;
    const safeFileName = desc.fileName
      ? sanitizeSafeFileName(desc.fileName, desc.kind === "file" ? "file.bin" : "")
      : desc.kind === "file"
        ? "file.bin"
        : "";

    const row: MediaItemRow = {
      media_id: mediaId,
      scope_key: scopeKey,
      kind: desc.kind,
      md5,
      file_ref: desc.fileRef ?? "",
      file_name: safeFileName,
      file_hash: String(desc.fileHash ?? "").trim(),
      url: desc.url ?? "",
      package_id: desc.packageId ?? "",
      emoji_id: desc.emojiId ?? "",
      sub_type: desc.subType ?? 0,
      size_bytes: desc.sizeBytes ?? 0,
      duration_sec: desc.durationSec ?? 0,
      local_path: "",
      source_msg_id: String(desc.sourceMsgId ?? "").trim(),
      source_forward_id: String(desc.sourceForwardId ?? "").trim(),
      created_ms: Date.now(),
    };
    this.db.upsertMediaItem(row);

    if (desc.kind === "file") {
      return {
        mediaId,
        kind: "file",
        knownStickerHit: false,
        placeholderText: `[私聊文件(id=${mediaId}, 文件名="${safeFileName}", 大小=${formatHumanBytes(desc.sizeBytes ?? 0)}，查看或修改前请先调 qq_prepare_file)]`,
      };
    }

    if (md5 && (desc.kind === "sticker" || desc.kind === "image")) {
      const known = this.db.getStickerByMd5(md5);
      if (known && (known.emotion_tags || known.content_tags)) {
        const tagParts = [
          known.emotion_tags ? `情绪:${known.emotion_tags}` : "",
          known.content_tags ? `画面:${known.content_tags}` : "",
        ]
          .filter(Boolean)
          .join("；");
        return {
          mediaId,
          kind: desc.kind,
          knownStickerHit: true,
          placeholderText: `[表情包(id=${mediaId}，${tagParts})]`,
        };
      }
    }

    if (desc.packageId && desc.emojiId) {
      const label = desc.summary ? `：${desc.summary}` : "";
      return {
        mediaId,
        kind: "sticker",
        knownStickerHit: false,
        placeholderText: `[商城表情${label}(id=${mediaId}，如需看图先调 qq_prepare_media)]`,
      };
    }

    if (desc.kind === "voice") {
      return {
        mediaId,
        kind: "voice",
        knownStickerHit: false,
        placeholderText: `[语音(id=${mediaId}，需听清内容时先调 qq_prepare_media 再调 read_file)]`,
      };
    }

    if (desc.kind === "video") {
      const groupFileNote = safeFileName
        ? `，群文件 "${safeFileName}" ${formatHumanBytes(desc.sizeBytes ?? 0)}`
        : "";
      return {
        mediaId,
        kind: "video",
        knownStickerHit: false,
        placeholderText: `[短视频(id=${mediaId}${groupFileNote}，需查看画面时先调 qq_prepare_media 再调 read_file)]`,
      };
    }

    if (desc.kind === "image" && safeFileName) {
      return {
        mediaId,
        kind: "image",
        knownStickerHit: false,
        placeholderText: `[图片(id=${mediaId}，群文件 "${safeFileName}" ${formatHumanBytes(desc.sizeBytes ?? 0)}，需看清具体内容时先调 qq_prepare_media 再调 read_file)]`,
      };
    }

    const summaryHint = desc.summary ? `(${desc.summary})` : "";
    return {
      mediaId,
      kind: desc.kind,
      knownStickerHit: false,
      placeholderText: `[图片${summaryHint}(id=${mediaId}，需看清具体内容时先调 qq_prepare_media 再调 read_file)]`,
    };
  }

  getScopeCacheDir(scopeKey: string): string {
    const dir = path.join(this.agentHomeDir, "media_cache", scopeToSafeDir(scopeKey));
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  private probeNtqqLocalImage(item: MediaItemRow, maxBytes: number): Buffer | null {
    const ntRoot = this.configMgr.snapshot.config.network.ntqq_data_dir;
    if (!ntRoot || !fs.existsSync(ntRoot)) return null;

    const candidates: string[] = [];

    // 1. Marketface 商城表情本地直读
    if (item.package_id && item.emoji_id) {
      const pkgDir = path.join(ntRoot, "Emoji", "marketface", item.package_id);
      candidates.push(
        path.join(pkgDir, `${item.emoji_id}_aio.png`),
        path.join(pkgDir, `${item.emoji_id}.png`),
        path.join(pkgDir, `${item.emoji_id}.gif`),
      );
    }

    // 2. 普通群图/私聊图/自定义表情按 MD5 探测近期月份目录
    if (item.md5) {
      const md5Lower = item.md5.toLowerCase();
      const md5Upper = item.md5.toUpperCase();
      const exts = ["", ".jpg", ".png", ".gif", ".webp"];
      for (const ym of recentYearMonths()) {
        for (const sub of [
          path.join(ntRoot, "Pic", ym, "Ori"),
          path.join(ntRoot, "Pic", ym, "Thumb"),
          path.join(ntRoot, "Emoji", "emoji-recv", ym, "Ori"),
          path.join(ntRoot, "Emoji", "emoji-recv", ym, "Thumb"),
        ]) {
          if (!fs.existsSync(sub)) continue;
          for (const h of [md5Lower, md5Upper]) {
            for (const ext of exts) {
              candidates.push(path.join(sub, `${h}${ext}`));
              candidates.push(path.join(sub, `${h}_0${ext}`));
            }
          }
        }
      }
    }

    for (const c of candidates) {
      try {
        if (!fs.existsSync(c)) continue;
        const st = fs.statSync(c);
        if (!st.isFile() || st.size <= 16 || st.size > maxBytes) continue;
        const buf = fs.readFileSync(c);
        if (detectImageExt(buf)) {
          return buf;
        }
      } catch {
        // continue probing
      }
    }
    return null;
  }

  /**
   * 从本机 NTQQ 数据目录 Ptt/<YYYY-MM>/Ori/ 按月倒序直读原始 SILK/AMR 语音文件：
   * 强制校验真实路径位于 ntqq_data_dir 的 Ptt/Voice/Audio 子目录内、体积 <= 8MiB、MD5 一致且语音魔数合法。
   */
  private probeNtqqLocalVoice(item: MediaItemRow, maxBytes: number): Buffer | null {
    const ntRoot = this.configMgr.snapshot.config.network.ntqq_data_dir;
    if (!ntRoot || !fs.existsSync(ntRoot)) return null;

    let realNtRoot: string;
    try {
      realNtRoot = fs.realpathSync(ntRoot);
    } catch {
      return null;
    }

    const voiceCap = Math.min(maxBytes, 8 * 1024 * 1024);
    const candidates: string[] = [];

    // 若 file_ref 本身是位于 ntqq_data_dir 下的本地路径，纳入优先校验候选
    if (item.file_ref && path.isAbsolute(item.file_ref) && !/^[\\/]{2}/.test(item.file_ref)) {
      candidates.push(item.file_ref);
    }

    const md5Clean = String(item.md5 ?? "").trim().toLowerCase();
    if (/^[a-f0-9]{32}$/.test(md5Clean)) {
      const names = new Set<string>([
        `${md5Clean}.amr`,
        `${md5Clean}.silk`,
        `${md5Clean.toUpperCase()}.amr`,
        `${md5Clean.toUpperCase()}.silk`,
      ]);
      if (item.file_name && /^[a-f0-9]{32}\.(?:amr|silk)$/i.test(item.file_name)) {
        names.add(item.file_name);
      }

      const pttBase = path.join(realNtRoot, "Ptt");
      const monthDirs: string[] = [];
      if (fs.existsSync(pttBase)) {
        try {
          for (const d of fs.readdirSync(pttBase, { withFileTypes: true })) {
            if (d.isDirectory() && /^\d{4}-\d{2}$/.test(d.name)) {
              monthDirs.push(d.name);
            }
          }
          monthDirs.sort().reverse();
        } catch {
          /* fallback below */
        }
      }
      for (const ym of recentYearMonths()) {
        if (!monthDirs.includes(ym)) monthDirs.push(ym);
      }

      for (const ym of monthDirs) {
        for (const sub of ["Ori", ""]) {
          const dir = sub ? path.join(pttBase, ym, sub) : path.join(pttBase, ym);
          if (!fs.existsSync(dir)) continue;
          for (const n of names) {
            candidates.push(path.join(dir, n));
          }
        }
      }
    }

    for (const cand of candidates) {
      try {
        if (!fs.existsSync(cand) || fs.lstatSync(cand).isSymbolicLink()) continue;
        const resolved = fs.realpathSync(cand);
        const rel = path.relative(realNtRoot, resolved).replace(/\\/g, "/");
        if (!/^(?:ptt|voice|audio)\/(?:[^/:]+\/)*[^/:]+$/i.test(rel)) {
          continue;
        }
        const st = fs.statSync(resolved);
        if (!st.isFile() || st.size <= 8 || st.size > voiceCap) continue;
        const buf = fs.readFileSync(resolved);
        if (/^[a-f0-9]{32}$/.test(md5Clean)) {
          const actualMd5 = crypto.createHash("md5").update(buf).digest("hex");
          if (actualMd5 !== md5Clean) continue;
        }
        if (!isValidVoiceAudioMagic(buf)) continue;
        return buf;
      } catch {
        // continue probing
      }
    }
    return null;
  }

  private async callSnowLumaApi(
    endpoint: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null> {
    const cfg = this.configMgr.snapshot.config;
    const token = this.configMgr.resolveSnowLumaToken();
    try {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (token) headers.Authorization = `Bearer ${token}`;
      const resp = await this.fetchImpl(`${cfg.network.snowluma_http}${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(12_000),
      });
      if (!resp.ok) return null;
      const json = (await resp.json()) as { status?: string; data?: Record<string, unknown> };
      if (json.status !== "ok" || !json.data) return null;
      return json.data;
    } catch {
      return null;
    }
  }

  private async downloadBoundedUrl(url: string, maxBytes: number): Promise<Buffer | null> {
    if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) return null;
    try {
      const resp = await this.fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
      if (!resp.ok || !resp.body) return null;
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of resp.body) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
          return null;
        }
        chunks.push(b);
      }
      return Buffer.concat(chunks);
    } catch {
      return null;
    }
  }

  /**
   * 按当前会话严格校验并复用历史自绘图 (gen_*)：
   * 仅当 generated_images 记录的 scope_key 与当前会话完全一致时，将其同步进本会话 media_cache/<safeScope>/ 与 media_items，
   * 使 qq_prepare_media、sandbox_run_script(input_media_ids) 与 qq_draw_fallback(reference_media_ids) 均可无缝复用。
   */
  private hydrateScopedGeneratedImage(
    genId: string,
    scopeKey: string,
    cacheDir: string,
    maxBytes: number,
  ): MediaItemRow | undefined {
    if (!/^gen_[a-zA-Z0-9_-]{6,64}$/.test(genId)) return undefined;
    const genRow = this.db.getGeneratedImageById(genId);
    if (!genRow || genRow.scope_key !== scopeKey || !genRow.file_path) return undefined;

    try {
      if (!fs.existsSync(genRow.file_path) || fs.lstatSync(genRow.file_path).isSymbolicLink()) {
        return undefined;
      }
      const st = fs.statSync(genRow.file_path);
      if (!st.isFile() || st.size <= 16 || st.size > maxBytes) {
        return undefined;
      }
      const buf = fs.readFileSync(genRow.file_path);
      const ext = detectImageExt(buf);
      if (!ext) return undefined;

      fs.mkdirSync(cacheDir, { recursive: true });
      const fileName = `${genRow.gen_id}.${ext}`;
      const cachedPath = path.join(cacheDir, fileName);
      if (!fs.existsSync(cachedPath) || fs.statSync(cachedPath).size !== buf.length) {
        fs.writeFileSync(cachedPath, buf);
      }
      const md5 = crypto.createHash("md5").update(buf).digest("hex");
      const row: MediaItemRow = {
        media_id: genRow.gen_id,
        scope_key: scopeKey,
        kind: "image",
        md5,
        file_ref: "",
        file_name: fileName,
        file_hash: "",
        url: "",
        package_id: "",
        emoji_id: "",
        sub_type: 0,
        size_bytes: buf.length,
        duration_sec: 0,
        local_path: cachedPath,
        source_msg_id: "",
        source_forward_id: "",
        created_ms: genRow.created_ms || Date.now(),
      };
      this.db.upsertMediaItem(row);
      return row;
    } catch {
      return undefined;
    }
  }

  /**
   * 按当前会话权限边界物化本地表情包图库原图 (`stk_<32位md5>` 或直接 `<32位md5>`)：
   * 使机器人发觉刚发出的表情包气氛不对或被群友质疑标签货不对板时，可调用 `qq_prepare_media` 亲眼核验图库原图；
   * 严格校验 `source_scope`（非主人私聊绝不可跨群查看其他群专属收集的表情包）。
   */
  private hydrateScopedLibrarySticker(
    mediaIdOrMd5: string,
    scopeKey: string,
    cacheDir: string,
    maxBytes: number,
  ): MediaItemRow | undefined {
    const m = String(mediaIdOrMd5 ?? "").trim().match(/^(?:stk_)?([a-fA-F0-9]{32})$/);
    if (!m) return undefined;
    const md5 = m[1]!.toLowerCase();
    const sticker = this.db.getStickerByMd5(md5);
    if (!sticker || !sticker.file_path) return undefined;

    const ownerQq = this.configMgr.snapshot.config.bot.owner_qq;
    const isOwnerPrivate = Boolean(ownerQq && scopeKey === `private:${ownerQq}`);
    const srcScope = (sticker.source_scope || "global").trim();
    if (!isOwnerPrivate) {
      if (srcScope === "global") {
        // allowed in any chat for inspection (even if disabled, only if allowed in scope)
        if (!isStickerAllowedInScope({ ...sticker, enabled: 1 }, scopeKey)) return undefined;
      } else if (srcScope !== scopeKey) {
        return undefined;
      }
    }

    try {
      if (!fs.existsSync(sticker.file_path) || fs.lstatSync(sticker.file_path).isSymbolicLink()) {
        return undefined;
      }
      const st = fs.statSync(sticker.file_path);
      if (!st.isFile() || st.size <= 16 || st.size > maxBytes) {
        return undefined;
      }
      const buf = fs.readFileSync(sticker.file_path);
      const ext = detectImageExt(buf);
      if (!ext) return undefined;

      fs.mkdirSync(cacheDir, { recursive: true });
      const canonicalMediaId = `stk_${md5}`;
      const fileName = `${canonicalMediaId}.${ext}`;
      const cachedPath = path.join(cacheDir, fileName);
      if (!fs.existsSync(cachedPath) || fs.statSync(cachedPath).size !== buf.length) {
        fs.writeFileSync(cachedPath, buf);
      }
      const row: MediaItemRow = {
        media_id: canonicalMediaId,
        scope_key: scopeKey,
        kind: "sticker",
        md5,
        file_ref: "",
        file_name: fileName,
        file_hash: "",
        url: "",
        package_id: "",
        emoji_id: "",
        sub_type: 1,
        size_bytes: buf.length,
        duration_sec: 0,
        local_path: cachedPath,
        source_msg_id: sticker.source_msg_id || "",
        source_forward_id: "",
        created_ms: sticker.added_ms || Date.now(),
      };
      this.db.upsertMediaItem(row);
      return row;
    } catch {
      return undefined;
    }
  }

  /** Stage 1: 按需物化媒体到当前会话专属 media_cache/<safeScope>/ 并校验真实魔数与体积上限（并发请求经 SingleFlight 合并且支持独立取消） */
  async materializeMedia(
    mediaId: string,
    scopeKey: string,
    opts?: { signal?: AbortSignal; includeRecalledForWebUi?: boolean },
  ): Promise<MaterializedMediaResult> {
    const includeRecalled = Boolean(opts?.includeRecalledForWebUi);
    const flightKey = `${scopeKey}|${mediaId}|${includeRecalled ? "webui" : "ai"}`;
    return await this.mediaFlights.run(
      flightKey,
      () => this.materializeMediaCore(mediaId, scopeKey, includeRecalled),
      opts?.signal,
    );
  }

  /**
   * 仅在开启 `webui_preserve_recalled_messages` 时于撤回瞬间异步抢存尚未落盘的图片/表情缩略缓存，
   * 避免 NTQQ 客户端或 CDN 在撤回后回收原图导致本机 WebUI 后台裂图（严格隔离在 media_items.is_recalled=1，AI 不可见）。
   */
  async snapshotRecalledMediaForWebUi(scopeKey: string, rawMediaJson: string): Promise<void> {
    let tokens: string[] = [];
    try {
      const parsed = JSON.parse(rawMediaJson || "[]");
      if (Array.isArray(parsed)) {
        tokens = parsed.map((x) => String(x ?? "").trim()).filter(Boolean);
      }
    } catch {
      return;
    }
    for (const tok of tokens.slice(0, 6)) {
      if (!/^(?:img|stk)_[a-zA-Z0-9_-]+$/.test(tok)) continue;
      const item = this.db.getMediaItem(tok, scopeKey, { includeRecalledForWebUi: true });
      if (!item || (item.local_path && fs.existsSync(item.local_path))) continue;
      await this.materializeMedia(tok, scopeKey, {
        includeRecalledForWebUi: true,
        signal: AbortSignal.timeout(4_000),
      }).catch(() => undefined);
    }
  }

  private async materializeMediaCore(
    mediaId: string,
    scopeKey: string,
    includeRecalledForWebUi = false,
  ): Promise<MaterializedMediaResult> {
    const maxBytes = this.configMgr.snapshot.config.limits.max_media_bytes;
    const cacheDir = this.getScopeCacheDir(scopeKey);

    let item = this.db.getMediaItem(mediaId, scopeKey, { includeRecalledForWebUi });
    if (!item && mediaId.startsWith("gen_")) {
      item = this.hydrateScopedGeneratedImage(mediaId, scopeKey, cacheDir, maxBytes);
    }
    if (!item && /^(?:stk_)?[a-fA-F0-9]{32}$/.test(mediaId)) {
      item = this.hydrateScopedLibrarySticker(mediaId, scopeKey, cacheDir, maxBytes);
    }
    if (!item) {
      return { ok: false, error: `未找到当前会话下的媒体编号 "${mediaId}"（或跨会话访问被拒绝）` };
    }

    if (item.local_path && fs.existsSync(item.local_path)) {
      const rel = path.relative(cacheDir, path.resolve(item.local_path));
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        const st = fs.statSync(item.local_path);
        if ((st.size > 0 || item.kind === "file") && st.size <= maxBytes) {
          const baseName = path.basename(item.local_path);
          if (item.kind === "video" && baseName.startsWith(`${item.media_id}_thumb.`)) {
            return {
              ok: true,
              localPath: item.local_path,
              fileName: baseName,
              sizeBytes: st.size,
              degradedMode: "expired_thumb_only",
              note: "原跨群套娃/历史视频在腾讯服务端下载直链已过期回收（retcode=-5503007），仅从本地缓存恢复出视频首帧缩略图",
            };
          }
          if (
            item.kind === "video" &&
            (baseName === `${item.media_id}_audio.mp3` || baseName.startsWith(`${item.media_id}_frame_`))
          ) {
            const siblings = fs
              .readdirSync(cacheDir)
              .filter(
                (f) =>
                  f === `${item.media_id}_audio.mp3` ||
                  (f.startsWith(`${item.media_id}_frame_`) && f.endsWith(".jpg")),
              )
              .sort()
              .map((f) => path.join(cacheDir, f))
              .filter((p) => p !== item.local_path);
            return {
              ok: true,
              localPath: item.local_path,
              extraPaths: siblings,
              fileName: baseName,
              sizeBytes: st.size,
              degradedMode: "audio_and_keyframes",
              note: "超长/超大视频已拆解为完整语音音轨与关键帧序列图",
            };
          }
          if (item.kind === "voice") {
            const trFile = path.join(cacheDir, `${item.media_id}.transcript.txt`);
            const sigFile = path.join(cacheDir, `${item.media_id}.voice_sig.json`);
            let cachedTranscript = fs.existsSync(trFile)
              ? fs.readFileSync(trFile, "utf8").trim()
              : "";
            let sigMeta: { isNearSilence?: boolean; peakAmplitude?: number; audioDurationSec?: number } = {};
            if (fs.existsSync(sigFile)) {
              try {
                sigMeta = JSON.parse(fs.readFileSync(sigFile, "utf8")) as typeof sigMeta;
              } catch {
                sigMeta = {};
              }
            } else if (baseName.endsWith(".wav")) {
              try {
                const wavInfo = validateAndExtractPcm16Wav(fs.readFileSync(item.local_path));
                const sig = analyzePcm16AudioSignal(wavInfo.pcmBytes, wavInfo.sampleRate);
                sigMeta = {
                  isNearSilence: sig.isNearDigitalSilence,
                  peakAmplitude: sig.maxAbsPeak,
                  audioDurationSec: sig.durationSec,
                };
              } catch {
                /* ignore */
              }
            }
            if (!cachedTranscript && !sigMeta.isNearSilence && resolveVoiceWorkerCommand(this.configMgr.rootDir)) {
              const rawVoice =
                this.probeNtqqLocalVoice(item, maxBytes) ??
                (baseName.endsWith(".wav") ? fs.readFileSync(item.local_path) : null);
              if (rawVoice) {
                const trRes = await transcribeLocalVoiceBytes(this.configMgr.rootDir, rawVoice);
                if (trRes.peakAmplitude !== undefined) {
                  sigMeta = {
                    isNearSilence: trRes.isNearSilence,
                    peakAmplitude: trRes.peakAmplitude,
                    audioDurationSec: trRes.durationSec,
                  };
                  fs.writeFileSync(sigFile, JSON.stringify(sigMeta), "utf8");
                }
                if (trRes.ok && trRes.transcript) {
                  cachedTranscript = trRes.transcript;
                  fs.writeFileSync(trFile, `${cachedTranscript}\n`, "utf8");
                }
              }
            }
            return {
              ok: true,
              localPath: item.local_path,
              fileName: item.file_name || baseName,
              sizeBytes: st.size,
              ...(baseName.endsWith(".transcript.txt") ? { degradedMode: "transcript_only" as const } : {}),
              ...(cachedTranscript ? { transcript: cachedTranscript } : {}),
              ...sigMeta,
            };
          }
          return {
            ok: true,
            localPath: item.local_path,
            fileName: item.file_name || baseName,
            sizeBytes: st.size,
          };
        }
      }
    }

    // 0. 私聊用户传来的通用文件：仅限 private:<uid> 会话，向 SnowLuma 拉取直链并落盘到当前私聊专属 files/ 子目录
    if (item.kind === "file") {
      if (!scopeKey.startsWith("private:")) {
        return { ok: false, error: "安全限制：通用文件拉取与修改仅支持私聊会话" };
      }
      if (item.size_bytes > maxBytes) {
        return {
          ok: false,
          error: `文件体积 (${formatHumanBytes(item.size_bytes)}) 超出 ${Math.round(maxBytes / 1048576)}MB 上限`,
        };
      }

      const uidNum = Number(scopeKey.slice("private:".length));
      let fileBuf: Buffer | null = null;

      if (item.file_ref && Number.isFinite(uidNum) && uidNum > 0) {
        const data = await this.callSnowLumaApi("/get_private_file_url", {
          user_id: uidNum,
          file_id: item.file_ref,
          ...(item.file_hash ? { file_hash: item.file_hash } : {}),
        });
        if (data && typeof data.url === "string" && data.url.trim()) {
          fileBuf = await this.downloadBoundedUrl(data.url.trim(), maxBytes);
        }
      }
      if (!fileBuf && item.url) {
        fileBuf = await this.downloadBoundedUrl(item.url, maxBytes);
      }
      if (!fileBuf) {
        return { ok: false, error: "私聊文件下载失败、链接已过期或体积超出 24MB 上限" };
      }

      const safeName = sanitizeSafeFileName(item.file_name, "file.bin");
      const filesDir = path.join(cacheDir, "files");
      fs.mkdirSync(filesDir, { recursive: true });
      const outPath = path.join(filesDir, `${item.media_id}_${safeName}`);
      fs.writeFileSync(outPath, fileBuf);
      this.db.updateMediaLocalPath(item.media_id, scopeKey, outPath);
      return {
        ok: true,
        localPath: outPath,
        fileName: safeName,
        sizeBytes: fileBuf.length,
      };
    }

    // A. 语音消息：支持 SnowLuma get_record(out_format="mp3") + NTQQ 本地 Ptt 原始 SILK 缓存直读 + 可选本机离线语音转写双轨兜底
    if (item.kind === "voice") {
      let mp3Buf: Buffer | null = null;
      if (item.file_ref) {
        const data = await this.callSnowLumaApi("/get_record", {
          file: item.file_ref,
          out_format: "mp3",
        });
        if (data) {
          if (typeof data.base64 === "string" && data.base64.length > 16) {
            const rawB64 = data.base64.replace(/^data:[^;]+;base64,/, "");
            mp3Buf = Buffer.from(rawB64, "base64");
          } else if (typeof data.file === "string" && fs.existsSync(data.file)) {
            const st = fs.statSync(data.file);
            if (st.size <= maxBytes) {
              mp3Buf = fs.readFileSync(data.file);
            }
          }
          if (mp3Buf && (mp3Buf.length === 0 || mp3Buf.length > maxBytes || !isValidMp3Header(mp3Buf))) {
            mp3Buf = null;
          }
        }
      }

      let audioOutPath = "";
      let audioMime = "audio/mpeg";
      let audioSize = 0;
      if (mp3Buf) {
        audioOutPath = path.join(cacheDir, `${item.media_id}.mp3`);
        fs.writeFileSync(audioOutPath, mp3Buf);
        audioSize = mp3Buf.length;
      }

      let transcript = "";
      let sigMeta: { isNearSilence?: boolean; peakAmplitude?: number; audioDurationSec?: number } = {};
      const sigFile = path.join(cacheDir, `${item.media_id}.voice_sig.json`);
      const voiceWorker = resolveVoiceWorkerCommand(this.configMgr.rootDir);
      if (voiceWorker || !audioOutPath) {
        const rawSilkBuf = this.probeNtqqLocalVoice(item, maxBytes);
        const transcribeInput =
          rawSilkBuf ?? (!voiceWorker?.isBuiltinWorker ? mp3Buf : null);
        if (voiceWorker && transcribeInput) {
          const wavCandidate = !audioOutPath
            ? path.join(cacheDir, `${item.media_id}.wav`)
            : undefined;
          const trRes = await transcribeLocalVoiceBytes(this.configMgr.rootDir, transcribeInput, {
            decodeWavOutPath: wavCandidate,
          });
          if (trRes.wavPath && !audioOutPath && fs.existsSync(trRes.wavPath)) {
            audioOutPath = trRes.wavPath;
            audioMime = "audio/wav";
            audioSize = fs.statSync(trRes.wavPath).size;
          }
          if (trRes.peakAmplitude !== undefined) {
            sigMeta = {
              isNearSilence: trRes.isNearSilence,
              peakAmplitude: trRes.peakAmplitude,
              audioDurationSec: trRes.durationSec,
            };
            fs.writeFileSync(sigFile, JSON.stringify(sigMeta), "utf8");
          }
          if (trRes.ok && trRes.transcript) {
            transcript = trRes.transcript;
            fs.writeFileSync(
              path.join(cacheDir, `${item.media_id}.transcript.txt`),
              `${transcript}\n`,
              "utf8",
            );
          }
        }
      }

      if (audioOutPath && sigMeta.peakAmplitude === undefined && audioOutPath.endsWith(".wav")) {
        try {
          const wavInfo = validateAndExtractPcm16Wav(fs.readFileSync(audioOutPath));
          const sig = analyzePcm16AudioSignal(wavInfo.pcmBytes, wavInfo.sampleRate);
          sigMeta = {
            isNearSilence: sig.isNearDigitalSilence,
            peakAmplitude: sig.maxAbsPeak,
            audioDurationSec: sig.durationSec,
          };
          fs.writeFileSync(sigFile, JSON.stringify(sigMeta), "utf8");
        } catch {
          /* ignore */
        }
      }

      if (audioOutPath) {
        this.db.updateMediaLocalPath(item.media_id, scopeKey, audioOutPath);
        return {
          ok: true,
          localPath: audioOutPath,
          mimeHint: audioMime,
          sizeBytes: audioSize,
          ...(transcript ? { transcript } : {}),
          ...sigMeta,
        };
      }

      if (transcript) {
        const trPath = path.join(cacheDir, `${item.media_id}.transcript.txt`);
        this.db.updateMediaLocalPath(item.media_id, scopeKey, trPath);
        return {
          ok: true,
          localPath: trPath,
          mimeHint: "text/plain",
          sizeBytes: Buffer.byteLength(transcript, "utf8"),
          transcript,
          degradedMode: "transcript_only",
        };
      }

      if (!item.file_ref) {
        return { ok: false, error: "语音缺少 file_ref 标识且未命中本机 NTQQ 语音缓存，无法转码" };
      }
      return { ok: false, error: "SnowLuma get_record 转码失败或已过期" };
    }

    // B. 短视频 / 大视频消息（支持 150MB 流式下载 + 三级过期复活 + >20MB 自动 ffmpeg 360p 瘦身压片 / 音轨+关键帧兜底）
    if (item.kind === "video") {
      return this.materializeVideoMedia(item, scopeKey, cacheDir, maxBytes);
    }

    // C. 图片 / 表情包 / 商城表情（兼容群文件方式发送的原图）：优先 NTQQ 本地目录零网络直读，未命中回退 SnowLuma / CDN
    const isGroupFileImg =
      scopeKey.startsWith("group:") &&
      Boolean((item.file_ref && item.file_ref.startsWith("/")) || item.file_name);
    let imgBuf = isGroupFileImg ? null : this.probeNtqqLocalImage(item, maxBytes);

    if (!imgBuf && !isGroupFileImg && item.file_ref) {
      const data = await this.callSnowLumaApi("/get_image", { file: item.file_ref });
      if (data) {
        if (typeof data.file === "string" && fs.existsSync(data.file)) {
          const st = fs.statSync(data.file);
          if (st.size > 16 && st.size <= maxBytes) {
            imgBuf = fs.readFileSync(data.file);
          }
        }
        if (!imgBuf && typeof data.base64 === "string" && data.base64.length > 16) {
          imgBuf = Buffer.from(data.base64.replace(/^data:[^;]+;base64,/, ""), "base64");
        }
        if (!imgBuf && typeof data.url === "string") {
          imgBuf = await this.downloadBoundedUrl(data.url, maxBytes);
        }
      }
    }

    if (!imgBuf && item.url) {
      imgBuf = await this.downloadBoundedUrl(item.url, maxBytes);
    }

    if (!imgBuf && isGroupFileImg && item.file_ref) {
      const freshUrl = await this.fetchFreshGroupFileUrl(scopeKey, item.file_ref);
      if (freshUrl) {
        this.db.updateMediaUrl(item.media_id, scopeKey, freshUrl);
        imgBuf = await this.downloadBoundedUrl(freshUrl, maxBytes);
      }
    }

    if (!imgBuf || imgBuf.length > maxBytes) {
      return { ok: false, error: "图片文件已过期、无法下载或超出体积上限" };
    }

    const ext = detectImageExt(imgBuf);
    if (!ext) {
      return { ok: false, error: "文件魔数校验未通过（非受支持的图片格式）" };
    }

    const outPath = path.join(cacheDir, `${item.media_id}.${ext}`);
    fs.writeFileSync(outPath, imgBuf);
    this.db.updateMediaLocalPath(item.media_id, scopeKey, outPath);
    return {
      ok: true,
      localPath: outPath,
      mimeHint: `image/${ext === "jpg" ? "jpeg" : ext}`,
      sizeBytes: imgBuf.length,
    };
  }

  /**
   * 按需从腾讯官方 qlogo.cn 高清 CDN 拉取用户头像或群头像，
   * 校验真实图片魔数后落盘至当前会话专属 media_cache/<safeScope>/，并登记 media_id 供 read_file / 改图 / 点歌封面复用。
   */
  async materializeAvatar(opts: {
    scopeKey: string;
    targetKind: "user" | "group";
    targetId: string;
    hd?: boolean;
    refresh?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    ok: boolean;
    mediaId?: string;
    localPath?: string;
    avatarUrl?: string;
    ext?: string;
    sizeBytes?: number;
    cached?: boolean;
    error?: string;
  }> {
    const flightKey = `${opts.scopeKey}|${opts.targetKind}|${String(opts.targetId ?? "").trim()}|${Boolean(opts.hd)}|${Boolean(opts.refresh)}`;
    return await this.avatarFlights.run(
      flightKey,
      () => this.materializeAvatarCore(opts),
      opts.signal,
    );
  }

  private async materializeAvatarCore(opts: {
    scopeKey: string;
    targetKind: "user" | "group";
    targetId: string;
    hd?: boolean;
    refresh?: boolean;
  }): Promise<{
    ok: boolean;
    mediaId?: string;
    localPath?: string;
    avatarUrl?: string;
    ext?: string;
    sizeBytes?: number;
    cached?: boolean;
    error?: string;
  }> {
    const cleanId = String(opts.targetId ?? "").trim();
    if (!/^\d{4,20}$/.test(cleanId)) {
      return { ok: false, error: `无效的目标号码 "${cleanId}"（须为纯数字 QQ 号或群号）` };
    }

    const hd = Boolean(opts.hd);
    const refresh = Boolean(opts.refresh);
    const spec = hd ? "0" : "640";
    // 严格硬编码腾讯官方 qlogo.cn 域名并仅拼接校验后的纯数字 ID，彻底杜绝 SSRF
    const canonicalUrl =
      opts.targetKind === "group"
        ? `https://p.qlogo.cn/gh/${cleanId}/${cleanId}/${spec}/`
        : `https://q1.qlogo.cn/g?b=qq&nk=${cleanId}&s=${spec}`;
    const fetchUrl = refresh
      ? `${canonicalUrl}${canonicalUrl.includes("?") ? "&" : "?"}_t=${Date.now()}`
      : canonicalUrl;

    const mediaId = `avt_${opts.targetKind === "group" ? "g" : "u"}_${cleanId}${hd ? "_hd" : ""}`;
    const cacheDir = this.getScopeCacheDir(opts.scopeKey);
    const maxBytes = Math.min(
      this.configMgr.snapshot.config.limits.max_media_bytes,
      10 * 1024 * 1024,
    );

    const AVATAR_CACHE_TTL_MS = 5 * 60_000;
    const existing = this.db.getMediaItem(mediaId, opts.scopeKey);
    if (
      !refresh &&
      existing?.local_path &&
      fs.existsSync(existing.local_path) &&
      Date.now() - existing.created_ms < AVATAR_CACHE_TTL_MS
    ) {
      const rel = path.relative(cacheDir, path.resolve(existing.local_path));
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        const st = fs.statSync(existing.local_path);
        if (st.size > 0 && st.size <= maxBytes) {
          return {
            ok: true,
            mediaId,
            localPath: existing.local_path,
            avatarUrl: canonicalUrl,
            ext: path.extname(existing.local_path).replace(/^\./, "") || "jpg",
            sizeBytes: st.size,
            cached: true,
          };
        }
      }
    }

    const imgBuf = await this.downloadBoundedUrl(fetchUrl, maxBytes);
    if (!imgBuf || imgBuf.length === 0) {
      return { ok: false, error: "从腾讯 qlogo CDN 拉取头像失败、超时或超出体积上限" };
    }

    const ext = detectImageExt(imgBuf);
    if (!ext) {
      return { ok: false, error: "头像响应魔数校验未通过（非受支持的图片格式）" };
    }

    const md5 = crypto.createHash("md5").update(imgBuf).digest("hex");
    const outPath = path.join(cacheDir, `${mediaId}.${ext}`);
    const tmpPath = `${outPath}.tmp_${process.pid}`;
    fs.writeFileSync(tmpPath, imgBuf);
    fs.renameSync(tmpPath, outPath);

    this.db.upsertMediaItem({
      media_id: mediaId,
      scope_key: opts.scopeKey,
      kind: "image",
      md5,
      file_ref: "",
      url: canonicalUrl,
      package_id: "",
      emoji_id: "",
      sub_type: 0,
      size_bytes: imgBuf.length,
      duration_sec: 0,
      local_path: outPath,
      created_ms: Date.now(),
    });

    return {
      ok: true,
      mediaId,
      localPath: outPath,
      avatarUrl: canonicalUrl,
      ext,
      sizeBytes: imgBuf.length,
      cached: false,
    };
  }

  /** 自动定位本机可用 ffmpeg.exe（优先复用 python_bin 同虚拟环境的 imageio_ffmpeg 内置二进制） */
  resolveFfmpegExecutable(): string | null {
    if (this.ffmpegBinOverride) {
      return fs.existsSync(this.ffmpegBinOverride) ? this.ffmpegBinOverride : null;
    }
    if (this.cachedFfmpegExe && fs.existsSync(this.cachedFfmpegExe)) {
      return this.cachedFfmpegExe;
    }

    const searchDirs: string[] = [];
    const pyBin = this.configMgr.snapshot.config.script_sandbox?.python_bin ?? "";
    if (pyBin) {
      searchDirs.push(
        path.resolve(path.dirname(pyBin), "..", "Lib", "site-packages", "imageio_ffmpeg", "binaries"),
      );
    }

    for (const dir of searchDirs) {
      try {
        if (!fs.existsSync(dir)) continue;
        const hit = fs
          .readdirSync(dir)
          .filter((f) => /^ffmpeg.*\.(?:exe)$/i.test(f) || f === "ffmpeg")
          .sort()
          .pop();
        if (hit) {
          const full = path.join(dir, hit);
          this.cachedFfmpegExe = full;
          return full;
        }
      } catch {
        // continue
      }
    }

    const pathDirs = String(process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
    const binName = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
    for (const d of pathDirs) {
      const cand = path.join(d, binName);
      if (fs.existsSync(cand)) {
        this.cachedFfmpegExe = cand;
        return cand;
      }
    }
    return null;
  }

  private isFileValidMp4(filePath: string): boolean {
    let fd: number | null = null;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size < 16) return false;
      const head = Buffer.alloc(16);
      fd = fs.openSync(filePath, "r");
      const n = fs.readSync(fd, head, 0, 16, 0);
      return n >= 12 && isValidMp4Header(head);
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private isFileValidVideoContainer(filePath: string): boolean {
    let fd: number | null = null;
    try {
      const st = fs.statSync(filePath);
      if (!st.isFile() || st.size < 16) return false;
      const head = Buffer.alloc(16);
      fd = fs.openSync(filePath, "r");
      const n = fs.readSync(fd, head, 0, 16, 0);
      return n >= 12 && isValidVideoContainerHeader(head);
    } catch {
      return false;
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  private async fetchFreshGroupFileUrl(scopeKey: string, fileId: string): Promise<string | null> {
    if (!scopeKey.startsWith("group:") || !fileId) return null;
    const gid = scopeKey.slice("group:".length).trim();
    if (!gid) return null;
    const data = await this.callSnowLumaApi("/get_group_file_url", {
      group_id: /^\d+$/.test(gid) ? Number(gid) : gid,
      file_id: fileId,
    });
    const url = typeof data?.url === "string" ? data.url.trim() : "";
    return url || null;
  }

  /** 第 1 级视频复活：探测显式本地路径或本机 NTQQ Video/YYYY-MM/Ori 本地原片缓存 */
  private probeNtqqLocalVideoFile(item: MediaItemRow): string | null {
    const candidates: string[] = [];
    if (
      item.file_ref &&
      path.isAbsolute(item.file_ref) &&
      !/^\/[0-9a-fA-F-]{8,}/.test(item.file_ref)
    ) {
      candidates.push(item.file_ref);
    }
    const ntRoot = this.configMgr.snapshot.config.network.ntqq_data_dir;
    if (ntRoot && item.md5 && fs.existsSync(ntRoot)) {
      const md5Lower = item.md5.toLowerCase();
      const md5Upper = item.md5.toUpperCase();
      for (const ym of recentYearMonths()) {
        for (const sub of [
          path.join(ntRoot, "Video", ym, "Ori"),
          path.join(ntRoot, "Video", ym),
        ]) {
          if (!fs.existsSync(sub)) continue;
          for (const h of [md5Lower, md5Upper]) {
            for (const ext of [".mp4", "", "_0.mp4"]) {
              candidates.push(path.join(sub, `${h}${ext}`));
            }
          }
        }
      }
    }

    for (const c of candidates) {
      try {
        if (!fs.existsSync(c)) continue;
        const st = fs.statSync(c);
        if (!st.isFile() || st.size < 16 || st.size > this.maxVideoDownloadBytes) continue;
        if (this.isFileValidMp4(c)) return c;
      } catch {
        // continue
      }
    }
    return null;
  }

  /** 第 3 级视频保底：跨群死链套娃视频在腾讯服务端彻底过期时，探测本机 NTQQ Video/YYYY-MM/Thumb 首帧封面 */
  private probeNtqqLocalVideoThumb(item: MediaItemRow, maxBytes: number): { buf: Buffer; ext: string } | null {
    const ntRoot = this.configMgr.snapshot.config.network.ntqq_data_dir;
    if (!ntRoot || !item.md5 || !fs.existsSync(ntRoot)) return null;
    const md5Lower = item.md5.toLowerCase();
    const md5Upper = item.md5.toUpperCase();
    const candidates: string[] = [];
    for (const ym of recentYearMonths()) {
      const sub = path.join(ntRoot, "Video", ym, "Thumb");
      if (!fs.existsSync(sub)) continue;
      for (const h of [md5Lower, md5Upper]) {
        for (const suffix of ["_0.png", ".png", "_0.jpg", ".jpg", "_0.webp", ""]) {
          candidates.push(path.join(sub, `${h}${suffix}`));
        }
      }
    }
    for (const c of candidates) {
      try {
        if (!fs.existsSync(c)) continue;
        const st = fs.statSync(c);
        if (!st.isFile() || st.size <= 16 || st.size > maxBytes) continue;
        const buf = fs.readFileSync(c);
        const ext = detectImageExt(buf);
        if (ext) return { buf, ext };
      } catch {
        // continue
      }
    }
    return null;
  }

  /** 流式下载视频到磁盘临时文件（最高 150MB，零大内存拼包），精准区分链接过期 (-5503007) 与体积超限 */
  private async downloadVideoStreamToFile(
    url: string,
    destPath: string,
    maxBytes: number,
  ): Promise<
    | { ok: true; sizeBytes: number }
    | { ok: false; kind: "expired" | "too_large" | "invalid_format" | "network"; detail: string; actualBytes?: number }
  > {
    if (!url || (!url.startsWith("http://") && !url.startsWith("https://"))) {
      return { ok: false, kind: "network", detail: "缺少有效视频下载 URL" };
    }
    let outStream: fs.WriteStream | null = null;
    try {
      const resp = await this.fetchImpl(url, { signal: AbortSignal.timeout(60_000) });
      if (!resp.ok) {
        let errBody = "";
        try {
          errBody = (await resp.text()).slice(0, 400);
        } catch {
          /* ignore */
        }
        if (
          /-5503007|expired|timeout|rkey/i.test(errBody) ||
          ((resp.status === 400 || resp.status === 403) && url.includes("multimedia.nt.qq.com.cn")) ||
          ((resp.status === 400 || resp.status === 403 || resp.status === 404 || resp.status === 500) &&
            (url.includes(".ftn.qq.com") || url.includes("qqdownloadftn")))
        ) {
          return {
            ok: false,
            kind: "expired",
            detail: errBody.includes("-5503007")
              ? "retcode=-5503007 (download url has expired)"
              : `HTTP ${resp.status}`,
          };
        }
        return { ok: false, kind: "network", detail: `HTTP ${resp.status}` };
      }

      const contentLen = Number(resp.headers.get("content-length") ?? 0);
      if (Number.isFinite(contentLen) && contentLen > maxBytes) {
        try {
          await resp.body?.cancel();
        } catch {
          /* ignore */
        }
        return {
          ok: false,
          kind: "too_large",
          detail: `Content-Length=${formatHumanBytes(contentLen)}`,
          actualBytes: contentLen,
        };
      }
      if (!resp.body) {
        return { ok: false, kind: "network", detail: "响应体为空" };
      }

      outStream = fs.createWriteStream(destPath);
      let total = 0;
      for await (const chunk of resp.body) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += b.length;
        if (total > maxBytes) {
          outStream.destroy();
          outStream = null;
          fs.rmSync(destPath, { force: true });
          return {
            ok: false,
            kind: "too_large",
            detail: `已流式接收超过 ${formatHumanBytes(maxBytes)}`,
            actualBytes: total,
          };
        }
        if (!outStream.write(b)) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = () => {
              outStream?.off("error", onErr);
              resolve();
            };
            const onErr = (err: Error) => {
              outStream?.off("drain", onDrain);
              reject(err);
            };
            outStream!.once("drain", onDrain);
            outStream!.once("error", onErr);
          });
        }
      }
      await new Promise<void>((resolve, reject) => {
        outStream!.end(() => resolve());
        outStream!.once("error", reject);
      });
      outStream = null;

      if (!this.isFileValidVideoContainer(destPath)) {
        fs.rmSync(destPath, { force: true });
        return { ok: false, kind: "invalid_format", detail: "文件头非受支持视频容器 (MP4/MOV/MKV/WebM)" };
      }
      return { ok: true, sizeBytes: total };
    } catch (err) {
      if (outStream) {
        try {
          outStream.destroy();
        } catch {
          /* ignore */
        }
      }
      try {
        fs.rmSync(destPath, { force: true });
      } catch {
        /* ignore */
      }
      return {
        ok: false,
        kind: "network",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  private matchesTargetVideoSegment(item: MediaItemRow, segData: Record<string, unknown>): boolean {
    const f = String(segData.file_id ?? segData.id ?? segData.file ?? "").trim();
    const n = String(segData.name ?? "").trim();
    const u = String(segData.url ?? "").trim();
    if (!u && !f) return false;
    const segMd5 = extractMd5Hex(f) || extractMd5Hex(u);
    if (item.md5 && segMd5 && item.md5.toLowerCase() === segMd5.toLowerCase()) {
      return true;
    }
    if (item.file_ref && f && item.file_ref === f) {
      return true;
    }
    if (item.file_name && n && sanitizeSafeFileName(n, "") === item.file_name) {
      return true;
    }
    return !item.md5 && !item.file_ref && !item.file_name;
  }

  private async extractVideoUrlFromMatchedSegment(
    scopeKey: string,
    segType: string,
    segData: Record<string, unknown>,
  ): Promise<string | null> {
    const directUrl = String(segData.url ?? "").trim();
    if (segType === "file" && scopeKey.startsWith("group:")) {
      const fid = String(segData.file_id ?? segData.id ?? "").trim();
      if (fid) {
        const fresh = await this.fetchFreshGroupFileUrl(scopeKey, fid);
        if (fresh) return fresh;
      }
    }
    return directUrl || null;
  }

  private async searchVideoUrlInForwardTree(
    item: MediaItemRow,
    scopeKey: string,
    forwardId: string,
    depth: number,
    visited: Set<string>,
  ): Promise<string | null> {
    if (!forwardId || depth > 4 || visited.has(forwardId)) return null;
    visited.add(forwardId);
    const data = await this.callSnowLumaApi("/get_forward_msg", {
      id: forwardId,
      message_id: forwardId,
    });
    const list = Array.isArray(data?.messages) ? (data!.messages as Array<Record<string, unknown>>) : [];
    const nestedFwdIds: string[] = [];

    for (const node of list) {
      const segs = Array.isArray(node?.message)
        ? (node.message as Array<{ type?: string; data?: Record<string, unknown> }>)
        : Array.isArray(node?.content)
          ? (node.content as Array<{ type?: string; data?: Record<string, unknown> }>)
          : [];
      for (const seg of segs) {
        if (
          (seg?.type === "video" || seg?.type === "file") &&
          seg.data &&
          this.matchesTargetVideoSegment(item, seg.data)
        ) {
          const hit = await this.extractVideoUrlFromMatchedSegment(scopeKey, seg.type, seg.data);
          if (hit) return hit;
        }
        if (seg?.type === "forward") {
          const nid = String(seg.data?.id ?? "").trim();
          if (nid) nestedFwdIds.push(nid);
        }
      }
    }

    for (const nid of nestedFwdIds) {
      const found = await this.searchVideoUrlInForwardTree(item, scopeKey, nid, depth + 1, visited);
      if (found) return found;
    }
    return null;
  }

  /** 第 2 级视频复活：当缓存 URL 过期 (-5503007 或群文件 FTN 链接失效) 时，向 SnowLuma 重签直链 */
  private async refreshExpiredVideoUrlFromSnowLuma(
    item: MediaItemRow,
    scopeKey: string,
  ): Promise<string | null> {
    // 0. 群文件视频优先直接调 /get_group_file_url 换取最新 FTN 下载签名直链
    if (
      scopeKey.startsWith("group:") &&
      item.file_ref &&
      (item.file_ref.startsWith("/") || Boolean(item.file_name))
    ) {
      const freshGroupUrl = await this.fetchFreshGroupFileUrl(scopeKey, item.file_ref);
      if (freshGroupUrl) return freshGroupUrl;
    }

    const visited = new Set<string>();

    // 1. 若入库时已知直接所属的合并转发节点 forward_id，优先精准展开该节点
    if (item.source_forward_id) {
      const fromFwd = await this.searchVideoUrlInForwardTree(
        item,
        scopeKey,
        item.source_forward_id,
        0,
        visited,
      );
      if (fromFwd) return fromFwd;
    }

    // 2. 按父消息 msg_id（含历史消息反查兜底）调 /get_msg，校验会话归属后提取视频或递归展开内部合并转发
    const parentMsgId =
      (item.source_msg_id ?? "").trim() || this.db.findParentMsgIdForMedia(scopeKey, item.media_id);
    if (!parentMsgId || parentMsgId.startsWith("poke_")) return null;

    const msgData = await this.callSnowLumaApi("/get_msg", {
      message_id: /^-?\d+$/.test(parentMsgId) ? Number(parentMsgId) : parentMsgId,
    });
    if (!msgData) return null;

    // 严格校验父消息必须属于当前 scopeKey，严防跨群/跨私聊越权刷新
    const msgType = String(msgData.message_type ?? "");
    if (scopeKey.startsWith("group:")) {
      const expectedGid = scopeKey.slice("group:".length);
      if (msgType !== "group" || String(msgData.group_id ?? "") !== expectedGid) {
        return null;
      }
    } else if (scopeKey.startsWith("private:")) {
      const expectedUid = scopeKey.slice("private:".length);
      const senderObj = (msgData.sender ?? {}) as Record<string, unknown>;
      const participants = new Set(
        [
          String(msgData.user_id ?? "").trim(),
          String(msgData.target_id ?? "").trim(),
          String(senderObj.user_id ?? "").trim(),
        ].filter(Boolean),
      );
      if (!expectedUid || msgType !== "private" || !participants.has(expectedUid)) {
        return null;
      }
    }

    const segs = Array.isArray(msgData.message)
      ? (msgData.message as Array<{ type?: string; data?: Record<string, unknown> }>)
      : [];
    for (const seg of segs) {
      if (
        (seg?.type === "video" || seg?.type === "file") &&
        seg.data &&
        this.matchesTargetVideoSegment(item, seg.data)
      ) {
        const hit = await this.extractVideoUrlFromMatchedSegment(scopeKey, seg.type, seg.data);
        if (hit) return hit;
      }
    }
    for (const seg of segs) {
      if (seg?.type === "forward") {
        const fid = String(seg.data?.id ?? "").trim();
        if (fid) {
          const fromNested = await this.searchVideoUrlInForwardTree(item, scopeKey, fid, 0, visited);
          if (fromNested) return fromNested;
        }
      }
    }
    return null;
  }

  private runFfmpegProcess(ffmpegExe: string, args: string[], timeoutMs = 45_000): Promise<{ ok: boolean; stderr: string }> {
    return new Promise((resolve) => {
      let stderr = "";
      let finished = false;
      const child = spawn(ffmpegExe, args, {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      const timer = setTimeout(() => {
        if (finished) return;
        finished = true;
        try {
          child.kill("SIGKILL");
        } catch {
          /* ignore */
        }
        resolve({ ok: false, stderr: `ffmpeg timed out after ${timeoutMs}ms` });
      }, timeoutMs);

      child.stderr.on("data", (d: Buffer) => {
        if (stderr.length < 4096) stderr += d.toString("utf8");
      });
      child.on("error", (err) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ ok: false, stderr: err.message });
      });
      child.on("close", (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ ok: code === 0, stderr: stderr.trim() });
      });
    });
  }

  private async probeVideoDurationSec(ffmpegExe: string, videoPath: string, hintSec: number): Promise<number> {
    if (Number.isFinite(hintSec) && hintSec > 0) return hintSec;
    const probe = await this.runFfmpegProcess(ffmpegExe, ["-hide_banner", "-i", videoPath], 5_000);
    const m = probe.stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/i);
    if (!m) return 0;
    const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
    return Number.isFinite(sec) && sec > 0 ? sec : 0;
  }

  private async materializeVideoMedia(
    item: MediaItemRow,
    scopeKey: string,
    cacheDir: string,
    maxModelBytes: number,
  ): Promise<MaterializedMediaResult> {
    const rawTmpPath = path.join(cacheDir, `${item.media_id}.raw_${process.pid}.mp4`);
    let rawSourcePath = "";
    let shouldDeleteRawSource = false;

    try {
      // 第 1 级：优先探测本机 NTQQ 本地原片缓存
      const localVideo = this.probeNtqqLocalVideoFile(item);
      if (localVideo) {
        rawSourcePath = localVideo;
      } else {
        // 流式下载（上限 150MB）
        let dl = item.url
          ? await this.downloadVideoStreamToFile(item.url, rawTmpPath, this.maxVideoDownloadBytes)
          : ({ ok: false, kind: "expired", detail: "初始 URL 为空" } as const);

        // 第 2 级：若直链过期 (-5503007)，自动向 SnowLuma 重拉父消息/嵌套转发刷新 rkey 再试一次
        let triedSnowLumaRefresh = false;
        if (!dl.ok && dl.kind === "expired") {
          triedSnowLumaRefresh = true;
          const refreshedUrl = await this.refreshExpiredVideoUrlFromSnowLuma(item, scopeKey);
          if (refreshedUrl && refreshedUrl !== item.url) {
            this.db.updateMediaUrl(item.media_id, scopeKey, refreshedUrl);
            dl = await this.downloadVideoStreamToFile(refreshedUrl, rawTmpPath, this.maxVideoDownloadBytes);
          }
        }

        if (!dl.ok) {
          if (dl.kind === "expired") {
            // 第 3 级：跨群陈年套娃视频在腾讯服务端已彻底过期 (-5503007) 无法重签时，尝试恢复本机首帧缩略图
            const thumb = this.probeNtqqLocalVideoThumb(item, maxModelBytes);
            if (thumb) {
              const thumbPath = path.join(cacheDir, `${item.media_id}_thumb.${thumb.ext}`);
              fs.writeFileSync(thumbPath, thumb.buf);
              this.db.updateMediaLocalPath(item.media_id, scopeKey, thumbPath);
              return {
                ok: true,
                localPath: thumbPath,
                mimeHint: `image/${thumb.ext === "jpg" ? "jpeg" : thumb.ext}`,
                sizeBytes: thumb.buf.length,
                degradedMode: "expired_thumb_only",
                note: "原跨群套娃/历史视频在腾讯服务端下载直链已过期回收（retcode=-5503007，非本群源视频无法重签），仅从本地缓存恢复出首帧封面缩略图",
              };
            }
            return {
              ok: false,
              error: `视频下载直链已在腾讯服务端过期失效（${dl.detail}${triedSnowLumaRefresh ? "，已尝试向 SnowLuma 重拉刷新仍无法重签——通常为跨群多日前打包的套娃转发视频" : ""}，并非超出 24MB 体积上限）`,
            };
          }
          if (dl.kind === "too_large") {
            return {
              ok: false,
              error: `视频原片体积（${dl.detail}）超出 ${Math.round(this.maxVideoDownloadBytes / 1048576)}MB 安全下载上限`,
            };
          }
          if (dl.kind === "invalid_format") {
            return { ok: false, error: `视频格式校验未通过（${dl.detail}）` };
          }
          return { ok: false, error: `视频网络下载失败（${dl.detail}）` };
        }

        rawSourcePath = rawTmpPath;
        shouldDeleteRawSource = true;
      }

      const rawStat = fs.statSync(rawSourcePath);
      const rawBytes = rawStat.size;
      const finalMp4Path = path.join(cacheDir, `${item.media_id}.mp4`);
      const directThreshold = Math.min(this.directVideoMaxBytes, maxModelBytes);
      const requiresContainerTranscode =
        !this.isFileValidMp4(rawSourcePath) ||
        /\.(?:mov|webm|mkv)$/i.test(item.file_name ?? "");

      // 原生 MP4 且 <= 20MB：零转码开销，直接落盘供多模态 read_file 原生观看
      if (!requiresContainerTranscode && rawBytes <= directThreshold) {
        if (shouldDeleteRawSource) {
          fs.renameSync(rawSourcePath, finalMp4Path);
          shouldDeleteRawSource = false;
        } else {
          fs.copyFileSync(rawSourcePath, finalMp4Path);
        }
        this.db.updateMediaLocalPath(item.media_id, scopeKey, finalMp4Path);
        return {
          ok: true,
          localPath: finalMp4Path,
          mimeHint: "video/mp4",
          sizeBytes: rawBytes,
          originalSizeBytes: rawBytes,
        };
      }

      // 原片 > 20MB（最高 150MB）：调用本机 ffmpeg 自动压缩为 360p 8fps + 32kbps 单声道音画合一 MP4
      const ffmpegExe = this.resolveFfmpegExecutable();
      if (!ffmpegExe) {
        return {
          ok: false,
          error: `视频原片体积为 ${formatHumanBytes(rawBytes)}（超出 ${Math.round(directThreshold / 1048576)}MB 直读阈值），且未找到本地 ffmpeg 转码器`,
        };
      }

      const maxWatchSec = Math.max(
        60,
        this.configMgr.snapshot.config.video_card?.max_watch_duration_sec ?? 480,
      );
      const compTmpPath = path.join(cacheDir, `${item.media_id}.comp_${process.pid}.mp4`);
      const pass1 = await this.runFfmpegProcess(ffmpegExe, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        rawSourcePath,
        "-t",
        String(maxWatchSec),
        "-map",
        "0:v:0",
        "-map",
        "0:a:0?",
        "-vf",
        "scale='if(gt(iw,ih),-2,min(360,iw))':'if(gt(iw,ih),min(360,ih),-2)',fps=8",
        "-c:v",
        "libx264",
        "-preset",
        "veryfast",
        "-crf",
        "30",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-ac",
        "1",
        "-ar",
        "24000",
        "-b:a",
        "32k",
        "-movflags",
        "+faststart",
        compTmpPath,
      ]);

      const compressedCeiling = Math.min(maxModelBytes, this.compressedVideoMaxBytes);
      if (pass1.ok && fs.existsSync(compTmpPath)) {
        const compSize = fs.statSync(compTmpPath).size;
        if (compSize > 0 && compSize <= compressedCeiling && this.isFileValidMp4(compTmpPath)) {
          fs.renameSync(compTmpPath, finalMp4Path);
          this.db.updateMediaLocalPath(item.media_id, scopeKey, finalMp4Path);
          return {
            ok: true,
            localPath: finalMp4Path,
            mimeHint: "video/mp4",
            sizeBytes: compSize,
            originalSizeBytes: rawBytes,
            degradedMode: "compressed_mp4",
            note: `原视频体积较大 (${formatHumanBytes(rawBytes)})，已自动通过 ffmpeg 轻量转码为 360p 音画合一版 (${formatHumanBytes(compSize)})`,
          };
        }
      }
      try {
        fs.rmSync(compTmpPath, { force: true });
      } catch {
        /* ignore */
      }

      // 极端超长视频保底（压片后仍 > 22MB）：自动按全片有效时长均匀抽取最多 6 张关键帧 JPG + 1 条完整低码率语音 MP3
      const detectedSec = await this.probeVideoDurationSec(ffmpegExe, rawSourcePath, item.duration_sec);
      const effectiveSec = Math.min(maxWatchSec, detectedSec > 0 ? detectedSec : maxWatchSec);
      const stepSec = Math.max(0.2, Number((effectiveSec / 6).toFixed(2)));
      const framePattern = path.join(cacheDir, `${item.media_id}_frame_%d.jpg`);
      await this.runFfmpegProcess(ffmpegExe, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        rawSourcePath,
        "-t",
        String(maxWatchSec),
        "-map",
        "0:v:0",
        "-vf",
        `select='isnan(prev_selected_t)+gte(t-prev_selected_t,${stepSec})',scale=640:-2`,
        "-fps_mode",
        "vfr",
        "-frames:v",
        "6",
        "-q:v",
        "4",
        framePattern,
      ]);

      const audioOutPath = path.join(cacheDir, `${item.media_id}_audio.mp3`);
      await this.runFfmpegProcess(ffmpegExe, [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-i",
        rawSourcePath,
        "-t",
        String(maxWatchSec),
        "-vn",
        "-c:a",
        "libmp3lame",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "24k",
        audioOutPath,
      ]);

      const extractedFiles: string[] = [];
      if (fs.existsSync(audioOutPath)) {
        const aSize = fs.statSync(audioOutPath).size;
        if (aSize > 64 && aSize <= maxModelBytes) {
          extractedFiles.push(audioOutPath);
        } else {
          fs.rmSync(audioOutPath, { force: true });
        }
      }
      for (let i = 1; i <= 6; i++) {
        const fp = path.join(cacheDir, `${item.media_id}_frame_${i}.jpg`);
        if (fs.existsSync(fp) && fs.statSync(fp).size > 32) {
          extractedFiles.push(fp);
        }
      }

      if (extractedFiles.length > 0) {
        const primary = extractedFiles[0]!;
        this.db.updateMediaLocalPath(item.media_id, scopeKey, primary);
        return {
          ok: true,
          localPath: primary,
          extraPaths: extractedFiles.slice(1),
          sizeBytes: fs.statSync(primary).size,
          originalSizeBytes: rawBytes,
          degradedMode: "audio_and_keyframes",
          note: `原视频 (${formatHumanBytes(rawBytes)}) 极长，已自动提取完整语音音轨与关键帧序列图`,
        };
      }

      return {
        ok: false,
        error: `大视频 (${formatHumanBytes(rawBytes)}) ffmpeg 转码失败：${pass1.stderr || "未能生成有效输出"}`,
      };
    } finally {
      if (shouldDeleteRawSource && rawSourcePath) {
        try {
          fs.rmSync(rawSourcePath, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
}
