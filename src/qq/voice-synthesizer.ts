import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { scopeToSafeDir, type AppConfig } from "../config.ts";
import { isStrictLoopbackHttpUrl, loopbackHttpRequest } from "../security/loopback-http.ts";

export const MAX_VOICE_SYNTH_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_QUEUED_SYNTH_REQUESTS = 2;
const TTS_CACHE_TTL_MS = 60 * 60_000; // 1 hour

export type AudioExt = "wav" | "mp3" | "ogg" | "silk";

/**
 * 校验合成返回的真实音频魔数，拒绝将服务端返回的 200 HTML/JSON 报错页当作音频发给 OneBot。
 */
export function detectValidAudioBufferExt(buf: Buffer): AudioExt | null {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (
    buf.length >= 44 &&
    buf.toString("latin1", 0, 4) === "RIFF" &&
    buf.toString("latin1", 8, 12) === "WAVE"
  ) {
    return "wav";
  }
  if (buf.toString("latin1", 0, 4) === "OggS") {
    return "ogg";
  }
  if (
    buf.toString("latin1", 0, 9) === "#!SILK_V3" ||
    buf.toString("latin1", 0, 10) === "\x02#!SILK_V3"
  ) {
    return "silk";
  }
  if (
    buf.toString("latin1", 0, 3) === "ID3" ||
    (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0)
  ) {
    return "mp3";
  }
  return null;
}

/**
 * 检测模型是否在 tts.enabled=true 已启用原生语音工具时，受训练语料幻觉影响谎称“需要安装 Sound 插件/语音插件才能发语音”。
 * 普通符合人设的婉拒（如“现在不想开口说话”）或讨论用户端自己的插件不会被误判。
 */
export function hasFalseVoicePluginExcuse(text: string): boolean {
  const claim = String(text ?? "").replace(/\s+/g, "");
  if (!/语音|出声|开口|发声|音频|说话/u.test(claim)) return false;
  if (/不(?:用|需要|必)|无需|无须|不依赖|你的|你那边|你那儿/u.test(claim)) return false;
  return (
    /(?:没(?:有)?|未|缺(?:少)?|需要|得先|还得|要先)(?:安装|装上?|接上?|接入|添加|启用|连接|开通|加载)?(?:Sound(?:插件)?|TTS插件|语音(?:合成)?插件)/iu.test(
      claim,
    ) ||
    /(?:Sound(?:插件)?|TTS插件|语音(?:合成)?插件)(?:还|暂时)?(?:没|未)(?:有)?(?:装|接|启用|连|开通|加载)/iu.test(
      claim,
    )
  );
}

/**
 * 校验并清洗要送入语音合成的口语台词：
 * - 禁止空文本、控制字符、代码块、URL 链接或超出 max_chars 的长篇大论。
 */
export function validateSpokenVoiceText(
  rawText: string,
  maxChars = 120,
): { ok: true; text: string } | { ok: false; reason: string } {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed) {
    return { ok: false, reason: "语音台词 text 不能为空" };
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) {
    return { ok: false, reason: "语音台词包含非法控制字符" };
  }
  if (/```|https?:\/\//i.test(trimmed)) {
    return {
      ok: false,
      reason: "语音回复仅限自然口语台词，包含网址链接或代码块的内容请改用 qq_send_message 文字发送",
    };
  }
  const clean = trimmed.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
  const len = [...clean].length;
  if (len > maxChars) {
    return {
      ok: false,
      reason: `语音台词过长（当前 ${len} 字，上限 ${maxChars} 字）：请精简为自然简短的口语，或改用 qq_send_message 发送长文`,
    };
  }
  return { ok: true, text: clean };
}

async function readBoundedResponseBuffer(
  resp: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Buffer> {
  const contentLen = Number(resp.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    throw new Error(`VOICE_TOO_LARGE (${contentLen} bytes > ${maxBytes})`);
  }
  if (!resp.body) {
    const arr = new Uint8Array(await resp.arrayBuffer());
    if (arr.byteLength > maxBytes) {
      throw new Error(`VOICE_TOO_LARGE (${arr.byteLength} bytes > ${maxBytes})`);
    }
    return Buffer.from(arr);
  }
  const reader = resp.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(`VOICE_TOO_LARGE (> ${maxBytes} bytes)`);
        }
        chunks.push(Buffer.from(value));
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export interface VoiceSynthResult {
  audioPath: string;
  ext: AudioExt;
  bytes: number;
}

/**
 * 本机 / OpenAI 兼容语音合成调度器：
 * - 单槽位串行合成（防止并发请求挤爆本机显卡 TTS 显存），超队列上限立即快速失败以触发文字无缝降级；
 * - 支持 qwen3_tts 与通用 openai_compatible (/v1/audio/speech) 两种请求体协议；
 * - 落盘前强校验音频魔数与 8 MiB 上限，并自动清理 1 小时前的临时音频缓存。
 */
export class VoiceSynthesizer {
  private readonly cacheRootDir: string;
  private active = false;
  private waiters: Array<() => void> = [];
  private lastPruneMs = 0;

  constructor(cacheRootDir: string) {
    this.cacheRootDir = path.resolve(cacheRootDir);
  }

  private async acquireSlot(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (!this.active) {
      this.active = true;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = this.waiters.shift();
        if (next) next();
        else this.active = false;
      };
    }

    if (this.waiters.length >= MAX_QUEUED_SYNTH_REQUESTS) {
      throw new Error("VOICE_BUSY: 语音合成队列繁忙");
    }

    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const idx = this.waiters.indexOf(wake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(signal.reason ?? new Error("VOICE_CANCELLED"));
      };
      const wake = () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(wake);
    });

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiters.shift();
      if (next) next();
      else this.active = false;
    };
  }

  private maybePruneExpiredFiles(nowMs = Date.now()): void {
    if (nowMs - this.lastPruneMs < 10 * 60_000) return;
    this.lastPruneMs = nowMs;
    if (!fs.existsSync(this.cacheRootDir)) return;
    try {
      for (const scopeDir of fs.readdirSync(this.cacheRootDir)) {
        const fullScopeDir = path.join(this.cacheRootDir, scopeDir);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(fullScopeDir);
        } catch {
          continue;
        }
        if (!st.isDirectory()) continue;
        for (const f of fs.readdirSync(fullScopeDir)) {
          const fp = path.join(fullScopeDir, f);
          try {
            const fst = fs.lstatSync(fp);
            if (fst.isFile() && nowMs - fst.mtimeMs > TTS_CACHE_TTL_MS) {
              fs.unlinkSync(fp);
            }
          } catch {
            // ignore transient file error
          }
        }
      }
    } catch {
      // ignore cache cleanup error
    }
  }

  async synthesizeToFile(
    scopeKey: string,
    spokenText: string,
    ttsCfg: AppConfig["tts"],
    outerSignal?: AbortSignal,
  ): Promise<VoiceSynthResult> {
    if (!ttsCfg?.enabled) {
      throw new Error("VOICE_DISABLED");
    }
    const apiUrl = String(ttsCfg.api_url ?? "").trim();
    if (!/^https?:\/\//i.test(apiUrl) || !URL.canParse(apiUrl)) {
      throw new Error("VOICE_INVALID_ENDPOINT");
    }

    const timeoutSignal = AbortSignal.timeout(Math.max(2000, ttsCfg.timeout_ms || 45_000));
    const signal = outerSignal
      ? AbortSignal.any([outerSignal, timeoutSignal])
      : timeoutSignal;

    const release = await this.acquireSlot(signal);
    try {
      this.maybePruneExpiredFiles();

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (ttsCfg.api_key_env) {
        const token = String(process.env[ttsCfg.api_key_env] ?? "").trim();
        if (token) {
          headers.Authorization = `Bearer ${token}`;
        }
      }

      const payload: Record<string, unknown> =
        ttsCfg.provider === "qwen3_tts"
          ? {
              model: ttsCfg.model || "qwen3-tts",
              task_type: "Base",
              language: "Chinese",
              voice: ttsCfg.voice || "default",
              input: spokenText,
              response_format: ttsCfg.response_format || "wav",
            }
          : {
              model: ttsCfg.model || "tts-1",
              voice: ttsCfg.voice || "default",
              input: spokenText,
              response_format: ttsCfg.response_format || "wav",
            };

      let audioBuf: Buffer;
      if (isStrictLoopbackHttpUrl(apiUrl)) {
        // 本机回环 TTS 走纯隔离 loopback 请求器：强制 agent:false、绕过全局 HTTP_PROXY 且拒绝任何 3xx 重定向
        const loopResp = await loopbackHttpRequest({
          url: apiUrl,
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          maxBytes: MAX_VOICE_SYNTH_BYTES,
          signal,
        });
        if (loopResp.status !== 200) {
          throw new Error(`VOICE_HTTP_${loopResp.status}`);
        }
        audioBuf = loopResp.body;
      } else {
        const resp = await fetch(apiUrl, {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          redirect: "error",
          signal,
        });
        if (!resp.ok) {
          throw new Error(`VOICE_HTTP_${resp.status}`);
        }
        audioBuf = await readBoundedResponseBuffer(resp, MAX_VOICE_SYNTH_BYTES, signal);
      }
      const ext = detectValidAudioBufferExt(audioBuf);
      if (!ext) {
        throw new Error("VOICE_INVALID_AUDIO_FORMAT");
      }

      const scopeDir = path.join(this.cacheRootDir, scopeToSafeDir(scopeKey));
      fs.mkdirSync(scopeDir, { recursive: true });
      const fileName = `voice_${Date.now()}_${crypto.randomBytes(4).toString("hex")}.${ext}`;
      const audioPath = path.join(scopeDir, fileName);
      fs.writeFileSync(audioPath, audioBuf);
      return {
        audioPath,
        ext,
        bytes: audioBuf.length,
      };
    } finally {
      release();
    }
  }
}
