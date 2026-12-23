import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface SpeechSegmentRange {
  start: number;
  end: number;
  overlap: boolean;
}

/**
 * 将 16kHz 单声道浮点波形按 <= 10 秒窗口切分：
 * 优先在窗口末尾 [6s, 10s] 区间寻找 160ms 低能量静音谷底自然断句；
 * 若连续语速无停顿被迫硬切，则预留 0.5 秒重叠供转写拼接去重。
 */
export function speechRanges(samples: Float32Array, sampleRate = 16000): SpeechSegmentRange[] {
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

/** 将 16-bit LE 单声道 PCM 裸字节封装为标准 44 字节头 RIFF WAV 音频 */
export function encodePcm16LeToWav(pcmBytes: Buffer, sampleRate = 16000): Buffer {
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
    args: [workerScript, voiceDir],
    isBuiltinWorker: true,
  };
}

export async function transcribeLocalVoiceBytes(
  rootDir: string,
  audioBytes: Buffer,
  opts?: {
    decodeWavOutPath?: string;
    timeoutMs?: number;
  },
): Promise<{ ok: boolean; transcript?: string; wavPath?: string; error?: string }> {
  if (!audioBytes || audioBytes.length === 0 || audioBytes.length > 8 * 1024 * 1024) {
    return { ok: false, error: "语音数据为空或超过 8MB 上限" };
  }
  if (!isValidVoiceAudioMagic(audioBytes)) {
    return { ok: false, error: "无法识别的语音编码魔数" };
  }
  const resolved = resolveVoiceWorkerCommand(rootDir);
  if (!resolved) {
    return { ok: false, error: "未安装本机离线语音转写组件" };
  }

  const extraArgs = [...resolved.args];
  if (resolved.isBuiltinWorker && opts?.decodeWavOutPath) {
    extraArgs.push("--wav-out", opts.decodeWavOutPath);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; transcript?: string; wavPath?: string; error?: string }) => {
      if (settled) return;
      settled = true;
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
        if (error || !text) {
          finish({
            ok: false,
            ...(wavReady ? { wavPath: wavReady } : {}),
            error: error ? error.message : "离线语音转写输出为空",
          });
          return;
        }
        finish({
          ok: true,
          transcript: text,
          ...(wavReady ? { wavPath: wavReady } : {}),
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
      child.stdin?.end(audioBytes);
    } catch {
      // ignore closed pipe
    }
  });
}
