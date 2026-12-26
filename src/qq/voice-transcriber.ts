import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_VOICE_WAV_BYTES = 8 * 1024 * 1024;
export const MAX_VOICE_PCM_BYTES = MAX_VOICE_WAV_BYTES - 44;
export const VOICE_SAMPLE_RATE = 16_000;
/** 数字静音经 QQ SILK 编解码后 PCM16 峰值实测为 2~3 / 32768 */
export const NEAR_SILENCE_MAX_PCM16_PEAK = 3;

export interface SpeechSegmentRange {
  start: number;
  end: number;
  overlap: boolean;
}

export interface Pcm16SignalAnalysis {
  sampleCount: number;
  durationSec: number;
  maxAbsPeak: number;
  isNearDigitalSilence: boolean;
}

/**
 * 将 16kHz 单声道浮点波形按 <= 10 秒窗口切分：
 * 优先在窗口末尾 [6s, 10s] 区间寻找 160ms 低能量静音谷底自然断句；
 * 若连续语速无停顿被迫硬切，则预留 0.5 秒重叠供转写拼接去重。
 */
export function speechRanges(samples: Float32Array, sampleRate = VOICE_SAMPLE_RATE): SpeechSegmentRange[] {
  const ranges: SpeechSegmentRange[] = [];
  let overlap = false;
  for (let start = 0; start < samples.length; ) {
    let end = Math.min(start + 10 * sampleRate, samples.length);
    let forced = end < samples.length;
    if (forced) {
      let bestEnergy = Infinity;
      const radius = Math.floor(sampleRate * 0.08); // 80ms 半径 = 160ms 窗口
      const step = Math.max(1, Math.floor(sampleRate * 0.02));
      const threshold = 2 * radius * 0.008 * 0.008;
      for (let i = end - radius; i >= start + 6 * sampleRate; i -= step) {
        let energy = 0;
        for (let j = i - radius; j < i + radius; j++) {
          const s = samples[j] ?? 0;
          energy += s * s;
        }
        if (energy < bestEnergy && energy < threshold) {
          bestEnergy = energy;
          end = i;
          forced = false;
        }
      }
    }
    ranges.push({ start, end, overlap });
    start = forced ? Math.max(start + sampleRate, end - Math.floor(sampleRate * 0.5)) : end;
    overlap = forced;
  }
  return ranges;
}

/** 拼接相邻分段转写文本；若为硬切重叠段，自动消去首尾重合的 2~12 个字符 */
export function joinTranscript(prev: string, next: string, overlap: boolean): string {
  const a = prev.trim();
  const b = next.trim();
  if (!a || !b) return a || b;
  if (overlap) {
    const maxOverlap = Math.min(12, a.length, b.length);
    for (let n = maxOverlap; n >= 2; n--) {
      if (a.endsWith(b.slice(0, n))) {
        return a + b.slice(n);
      }
    }
  }
  return `${a} ${b}`;
}

/** 将 16-bit LE 单声道 PCM 裸字节封装为标准 44 字节头 RIFF WAV 音频（剥离一切附加元数据块） */
export function encodePcm16LeToWav(pcmBytes: Buffer, sampleRate = VOICE_SAMPLE_RATE): Buffer {
  if (!pcmBytes || pcmBytes.length === 0) {
    throw new Error("语音 PCM 样本为空");
  }
  if (pcmBytes.length % 2 !== 0) {
    throw new Error("PCM16 样本字节长度不完整（非偶数）");
  }
  if (pcmBytes.length > MAX_VOICE_PCM_BYTES) {
    throw new Error("语音解码后超过 8 MiB 安全上限");
  }
  const header = Buffer.alloc(44);
  const byteRate = sampleRate * 2;
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcmBytes.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20); // AudioFormat = 1 (PCM)
  header.writeUInt16LE(1, 22); // NumChannels = 1
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(2, 32); // BlockAlign
  header.writeUInt16LE(16, 34); // BitsPerSample
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcmBytes.length, 40);
  return Buffer.concat([header, pcmBytes]);
}

/**
 * 在进入 `silk-wasm` 解码分配内存前，预扫 SILK_V3 每一帧（>= 20ms）的 16-bit 帧长边界与解码后总 PCM 上限：
 * - 拦截残缺包、零长度坏帧与超长静音膨胀内存炸弹（`<= 8 MiB`）；
 * - 兼容裸 `#!SILK_V3` 与腾讯 QQ `\x02#!SILK_V3` 两种封装头并统一补齐 `0x02` 前导字节。
 */
export function normalizeAndValidateSilkPackets(
  rawBytes: Buffer,
  maxPcmBytes = MAX_VOICE_PCM_BYTES,
): { normalized: Buffer; packetCount: number; estimatedMaxPcmBytes: number } {
  if (!rawBytes || rawBytes.length < 10) {
    throw new Error("SILK 语音数据为空或头部不完整");
  }
  const head = rawBytes.toString("latin1", 0, Math.min(16, rawBytes.length));
  if (!/^\x02?#!SILK_V3/.test(head)) {
    throw new Error("非合法的 SILK_V3 语音头");
  }
  let working = rawBytes;
  let offset = working[0] === 0x02 ? 10 : 9;
  let packetCount = 0;
  const bytesPer20MsPacket = (VOICE_SAMPLE_RATE / 50) * 2; // 640 bytes @ 16kHz PCM16

  while (offset < working.length) {
    if (offset + 2 > working.length) {
      throw new Error("SILK 语音帧长度字段截断不完整");
    }
    const packetSize = working.readUInt16LE(offset);
    offset += 2;
    if (packetSize === 0xffff && offset === working.length) {
      working = working.subarray(0, -2);
      break;
    }
    if (packetSize === 0 || offset + packetSize > working.length) {
      throw new Error("SILK 语音帧数据损坏或长度越界");
    }
    packetCount += 1;
    if (packetCount * bytesPer20MsPacket > maxPcmBytes) {
      throw new Error("SILK 语音解码后体积超过 8 MiB 安全上限");
    }
    offset += packetSize;
  }

  if (packetCount === 0) {
    throw new Error("SILK 语音不包含任何有效音频帧");
  }
  const normalized =
    working[0] === 0x02 ? working : Buffer.concat([Buffer.from([0x02]), working]);
  return {
    normalized,
    packetCount,
    estimatedMaxPcmBytes: packetCount * bytesPer20MsPacket,
  };
}

/**
 * 严格解析并验证 RIFF/WAVE 块边界，提取干净的 16-bit PCM 裸样本（丢弃非音频自定义元数据块）
 */
export function validateAndExtractPcm16Wav(
  bytes: Buffer,
  maxPcmBytes = MAX_VOICE_PCM_BYTES,
): { pcmBytes: Buffer; sampleRate: number; channels: number } {
  if (!bytes || bytes.length < 44) {
    throw new Error("WAV 语音数据过短或损坏");
  }
  if (
    bytes.toString("latin1", 0, 4) !== "RIFF" ||
    bytes.toString("latin1", 8, 12) !== "WAVE"
  ) {
    throw new Error("非合法的 RIFF/WAVE 音频头");
  }
  const declaredRiffLen = bytes.readUInt32LE(4);
  if (declaredRiffLen + 8 > bytes.length) {
    throw new Error("WAV 音频文件被截断（小于 RIFF 声明长度）");
  }
  const effectiveEnd = Math.min(bytes.length, declaredRiffLen + 8);

  let fmtChunk: Buffer | undefined;
  let dataChunk: Buffer | undefined;
  let offset = 12;
  while (offset < effectiveEnd) {
    if (offset + 8 > effectiveEnd) {
      throw new Error("WAV 子块头部截断不完整");
    }
    const tag = bytes.toString("latin1", offset, offset + 4);
    const chunkSize = bytes.readUInt32LE(offset + 4);
    const dataEnd = offset + 8 + chunkSize;
    const paddedEnd = dataEnd + (chunkSize % 2);
    if (dataEnd > effectiveEnd) {
      throw new Error(`WAV ${tag.trim() || "子"}块数据截断越界`);
    }
    if (tag === "fmt ") {
      if (fmtChunk || chunkSize < 16) {
        throw new Error("WAV fmt 格式块异常或重复");
      }
      fmtChunk = bytes.subarray(offset + 8, dataEnd);
    } else if (tag === "data") {
      if (dataChunk) {
        throw new Error("WAV 包含重复的 data 音频块");
      }
      dataChunk = bytes.subarray(offset + 8, dataEnd);
    }
    offset = Math.min(effectiveEnd, paddedEnd);
  }

  if (!fmtChunk || !dataChunk) {
    throw new Error("WAV 缺失 fmt 或 data 核心音频块");
  }
  if (dataChunk.length === 0) {
    throw new Error("WAV 语音样本为空");
  }
  const audioFormat = fmtChunk.readUInt16LE(0);
  const channels = fmtChunk.readUInt16LE(2);
  const sampleRate = fmtChunk.readUInt32LE(4);
  const byteRate = fmtChunk.readUInt32LE(8);
  const blockAlign = fmtChunk.readUInt16LE(12);
  const bitsPerSample = fmtChunk.readUInt16LE(14);
  if (audioFormat !== 1 || bitsPerSample !== 16) {
    throw new Error("WAV 仅支持 16-bit 线性 PCM 编码");
  }
  if (
    channels < 1 ||
    channels > 2 ||
    sampleRate < 4000 ||
    sampleRate > 96_000 ||
    blockAlign !== channels * 2 ||
    byteRate !== sampleRate * blockAlign ||
    dataChunk.length % blockAlign !== 0
  ) {
    throw new Error("WAV 采样率或声道帧对齐参数损坏");
  }

  // 若为双声道，折叠混音为单声道 PCM16
  let monoPcm = dataChunk;
  if (channels === 2) {
    const frames = dataChunk.length / 4;
    monoPcm = Buffer.allocUnsafe(frames * 2);
    for (let i = 0; i < frames; i++) {
      const left = dataChunk.readInt16LE(i * 4);
      const right = dataChunk.readInt16LE(i * 4 + 2);
      monoPcm.writeInt16LE(Math.trunc((left + right) / 2), i * 2);
    }
  }

  const projected16kBytes = Math.ceil((monoPcm.length / sampleRate) * VOICE_SAMPLE_RATE);
  if (monoPcm.length > maxPcmBytes || projected16kBytes > maxPcmBytes) {
    throw new Error("WAV 语音解码后超过 8 MiB 安全上限");
  }
  return { pcmBytes: monoPcm, sampleRate, channels: 1 };
}

/**
 * 扫描 16-bit LE 单声道 PCM 波形，计算实测最大绝对振幅峰值 (`0..32768`) 与近数字静音标记：
 * 数字静音经 QQ SILK 编解码后峰值通常落在 `0..3 / 32768`，直接标注近静音可防止多模态模型把空白语音条幻听出人声台词。
 */
export function analyzePcm16AudioSignal(
  pcmBytes: Buffer,
  sampleRate = VOICE_SAMPLE_RATE,
): Pcm16SignalAnalysis {
  const sampleCount = Math.floor((pcmBytes?.length ?? 0) / 2);
  let maxAbsPeak = 0;
  for (let i = 0; i < sampleCount; i++) {
    const v = pcmBytes.readInt16LE(i * 2);
    const abs = v === -32768 ? 32768 : Math.abs(v);
    if (abs > maxAbsPeak) {
      maxAbsPeak = abs;
    }
  }
  const safeRate = sampleRate > 0 ? sampleRate : VOICE_SAMPLE_RATE;
  return {
    sampleCount,
    durationSec: sampleCount > 0 ? Number((sampleCount / safeRate).toFixed(2)) : 0,
    maxAbsPeak,
    isNearDigitalSilence: sampleCount > 0 && maxAbsPeak <= NEAR_SILENCE_MAX_PCM16_PEAK,
  };
}

export function formatNearSilenceVoiceHint(
  peakAmplitude: number,
  durationSec?: number,
): string {
  const durPart =
    typeof durationSec === "number" && durationSec > 0 ? `整段时长 ${durationSec.toFixed(1)}s，` : "";
  return `[音频波形实测提示：${durPart}PCM16 最大振幅峰值仅 ${peakAmplitude}/32768（<= ${NEAR_SILENCE_MAX_PCM16_PEAK}/32768 属于接近数字静音的空白/未录上声语音条，QQ SILK 编解码静音底噪通常为 2~3/32768），请勿猜测或脑补人声台词，可温和提示对方这条语音没录上声音]`;
}

/** 校验常见 QQ 语音与音频魔数（SILK_V3 / AMR / WAV / OGG / FLAC / MP3） */
export function isValidVoiceAudioMagic(buf: Buffer): boolean {
  if (!buf || buf.length < 8) return false;
  const head16 = buf.toString("latin1", 0, Math.min(16, buf.length));
  if (/^(?:\x02?#!SILK_V3|#!AMR|RIFF|OggS|fLaC|ID3)/.test(head16)) {
    return true;
  }
  // MPEG Audio frame sync (0xFF 0xE0..0xFF)
  if (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0) {
    return true;
  }
  return false;
}

export interface ResolvedVoiceCommand {
  command: string;
  args: string[];
  isBuiltinWorker: boolean;
}

/**
 * 解析本机可选离线语音转写命令：
 * 1. 优先读取环境变量 `QQ_VOICE_COMMAND`（JSON 字符串数组，首项须为本机非 UNC 绝对路径）；
 * 2. 否则探测 `<rootDir>/data/voice/` 是否已通过 `scripts/setup-voice.ps1` 安装好 `silk-wasm` + `sherpa-onnx-node` + `Paraformer` 模型；
 * 3. 未安装时返回 `null`（保持零外部依赖与原逻辑兼容）。
 */
export function resolveVoiceWorkerCommand(rootDir?: string): ResolvedVoiceCommand | null {
  const customRaw = process.env.QQ_VOICE_COMMAND?.trim();
  if (customRaw) {
    try {
      const parsed = JSON.parse(customRaw) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length >= 1 &&
        parsed.every((x) => typeof x === "string") &&
        parsed[0] &&
        path.isAbsolute(parsed[0]) &&
        !/^[\\/]{2}/.test(parsed[0])
      ) {
        return {
          command: parsed[0],
          args: parsed.slice(1),
          isBuiltinWorker: false,
        };
      }
    } catch {
      return null;
    }
    return null;
  }

  if (!rootDir) return null;
  const voiceDir = path.resolve(rootDir, "data", "voice");
  const requiredItems = [
    "model.int8.onnx",
    "tokens.txt",
    "node_modules/silk-wasm",
    "node_modules/sherpa-onnx-node",
  ];
  for (const rel of requiredItems) {
    if (!fs.existsSync(path.join(voiceDir, rel))) {
      return null;
    }
  }
  const workerScript = fileURLToPath(new URL("../../scripts/voice-worker.mjs", import.meta.url));
  if (!fs.existsSync(workerScript)) return null;
  return {
    command: process.execPath,
    args: ["--max-old-space-size=128", workerScript, voiceDir],
    isBuiltinWorker: true,
  };
}

export interface LocalVoiceTranscribeOutput {
  ok: boolean;
  transcript?: string;
  wavPath?: string;
  peakAmplitude?: number;
  durationSec?: number;
  isNearSilence?: boolean;
  error?: string;
}

export async function transcribeLocalVoiceBytes(
  rootDir: string,
  audioBytes: Buffer,
  opts?: {
    decodeWavOutPath?: string;
    timeoutMs?: number;
  },
): Promise<LocalVoiceTranscribeOutput> {
  if (!audioBytes || audioBytes.length === 0 || audioBytes.length > MAX_VOICE_WAV_BYTES) {
    return { ok: false, error: "语音数据为空或超过 8MB 上限" };
  }
  if (!isValidVoiceAudioMagic(audioBytes)) {
    return { ok: false, error: "无法识别的语音编码魔数" };
  }

  const head16 = audioBytes.toString("latin1", 0, Math.min(16, audioBytes.length));
  const resolved = resolveVoiceWorkerCommand(rootDir);

  // 对内置 SILK / WAV 输入执行零子进程前置帧边界校验（防残缺坏包与 8MB 膨胀炸弹）
  let workerStdinBytes = audioBytes;
  if (!resolved || resolved.isBuiltinWorker) {
    if (/^\x02?#!SILK_V3/.test(head16)) {
      try {
        workerStdinBytes = normalizeAndValidateSilkPackets(audioBytes).normalized;
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    } else if (head16.startsWith("RIFF")) {
      try {
        const wavInfo = validateAndExtractPcm16Wav(audioBytes);
        const sig = analyzePcm16AudioSignal(wavInfo.pcmBytes, wavInfo.sampleRate);
        const cleanWav = encodePcm16LeToWav(wavInfo.pcmBytes, wavInfo.sampleRate);
        if (opts?.decodeWavOutPath) {
          fs.mkdirSync(path.dirname(opts.decodeWavOutPath), { recursive: true });
          fs.writeFileSync(opts.decodeWavOutPath, cleanWav);
        }
        if (sig.isNearDigitalSilence) {
          return {
            ok: true,
            transcript: "",
            ...(opts?.decodeWavOutPath ? { wavPath: opts.decodeWavOutPath } : {}),
            peakAmplitude: sig.maxAbsPeak,
            durationSec: sig.durationSec,
            isNearSilence: true,
          };
        }
        workerStdinBytes = cleanWav;
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  }

  if (!resolved) {
    return { ok: false, error: "未安装本机离线语音转写组件" };
  }

  const extraArgs = [...resolved.args];
  let tempMetaPath = "";
  if (resolved.isBuiltinWorker) {
    if (opts?.decodeWavOutPath) {
      extraArgs.push("--wav-out", opts.decodeWavOutPath);
    }
    tempMetaPath = path.join(
      os.tmpdir(),
      `qqc_vmeta_${process.pid}_${crypto.randomBytes(4).toString("hex")}.json`,
    );
    extraArgs.push("--meta-out", tempMetaPath);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: LocalVoiceTranscribeOutput) => {
      if (settled) return;
      settled = true;
      if (tempMetaPath) {
        try {
          if (fs.existsSync(tempMetaPath)) fs.unlinkSync(tempMetaPath);
        } catch {
          /* ignore */
        }
      }
      resolve(res);
    };

    const child = execFile(
      resolved.command,
      extraArgs,
      {
        windowsHide: true,
        timeout: opts?.timeoutMs ?? 60_000,
        maxBuffer: 128 * 1024,
        encoding: "utf8",
      },
      (error, stdout) => {
        const text = String(stdout ?? "").trim();
        const wavReady =
          opts?.decodeWavOutPath && fs.existsSync(opts.decodeWavOutPath)
            ? opts.decodeWavOutPath
            : undefined;

        let meta: { peakAmplitude?: number; durationSec?: number; isNearSilence?: boolean } = {};
        if (tempMetaPath && fs.existsSync(tempMetaPath)) {
          try {
            meta = JSON.parse(fs.readFileSync(tempMetaPath, "utf8")) as typeof meta;
          } catch {
            meta = {};
          }
        }

        if (error) {
          finish({
            ok: false,
            ...(wavReady ? { wavPath: wavReady } : {}),
            ...meta,
            error: error.message,
          });
          return;
        }

        if (!text && !meta.isNearSilence) {
          finish({
            ok: false,
            ...(wavReady ? { wavPath: wavReady } : {}),
            ...meta,
            error: "离线语音转写输出为空",
          });
          return;
        }

        finish({
          ok: true,
          transcript: text,
          ...(wavReady ? { wavPath: wavReady } : {}),
          ...meta,
        });
      },
    );

    child.on("error", (err) => {
      finish({ ok: false, error: `离线语音子进程启动失败: ${err.message}` });
    });
    child.stdin?.on("error", () => {
      // 子进程提前退出关闭管道时由 execFile 回调统一汇报，避免未捕获 EPIPE
    });
    try {
      child.stdin?.end(workerStdinBytes);
    } catch {
      // ignore closed pipe
    }
  });
}
