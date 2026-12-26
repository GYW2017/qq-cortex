import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  analyzePcm16AudioSignal,
  encodePcm16LeToWav,
  joinTranscript,
  MAX_VOICE_PCM_BYTES,
  normalizeAndValidateSilkPackets,
  speechRanges,
  validateAndExtractPcm16Wav,
  VOICE_SAMPLE_RATE,
} from "../src/qq/voice-transcriber.ts";

const args = process.argv.slice(2);
const voiceRoot = args[0];
if (!voiceRoot) {
  process.stderr.write("Missing data/voice root directory argument\n");
  process.exit(2);
}

let wavOutPath = "";
let metaOutPath = "";
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--wav-out" && args[i + 1]) {
    wavOutPath = args[i + 1];
    i += 1;
  } else if (args[i] === "--meta-out" && args[i + 1]) {
    metaOutPath = args[i + 1];
    i += 1;
  }
}

const localRequire = createRequire(path.join(path.resolve(voiceRoot), "package.json"));
const silk = localRequire("silk-wasm");
const sherpa = localRequire("sherpa-onnx-node");

const input = fs.readFileSync(0);
const head16 = input.toString("latin1", 0, Math.min(16, input.length));
let pcmBytes;

if (/^\x02?#!SILK_V3/.test(head16) || silk.isSilk(input)) {
  const { normalized } = normalizeAndValidateSilkPackets(input, MAX_VOICE_PCM_BYTES);
  const decoded = await silk.decode(normalized, VOICE_SAMPLE_RATE);
  pcmBytes = Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
  if (pcmBytes.length > MAX_VOICE_PCM_BYTES) {
    throw new Error("SILK 语音解码后超过 8 MiB 安全上限");
  }
} else if (head16.startsWith("RIFF")) {
  const wav = validateAndExtractPcm16Wav(input, MAX_VOICE_PCM_BYTES);
  if (wav.sampleRate !== VOICE_SAMPLE_RATE) {
    throw new Error(`Expected ${VOICE_SAMPLE_RATE}Hz PCM WAV, got ${wav.sampleRate}Hz`);
  }
  pcmBytes = wav.pcmBytes;
} else {
  throw new Error("Unsupported audio input: expected QQ SILK_V3 or 16kHz mono 16-bit PCM WAV");
}

const signalStats = analyzePcm16AudioSignal(pcmBytes, VOICE_SAMPLE_RATE);

if (wavOutPath) {
  fs.mkdirSync(path.dirname(wavOutPath), { recursive: true });
  const wavBuf = encodePcm16LeToWav(pcmBytes, VOICE_SAMPLE_RATE);
  const tmp = `${wavOutPath}.tmp_${process.pid}`;
  fs.writeFileSync(tmp, wavBuf);
  fs.renameSync(tmp, wavOutPath);
}

if (metaOutPath) {
  fs.mkdirSync(path.dirname(metaOutPath), { recursive: true });
  fs.writeFileSync(
    metaOutPath,
    JSON.stringify({
      peakAmplitude: signalStats.maxAbsPeak,
      durationSec: signalStats.durationSec,
      isNearSilence: signalStats.isNearDigitalSilence,
    }),
    "utf8",
  );
}

// 近数字静音（峰值 <= 3/32768）跳过神经网络推理，防止将 SILK 静音底噪幻听转写为字词
if (signalStats.isNearDigitalSilence) {
  process.exit(0);
}

const int16 = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, Math.floor(pcmBytes.byteLength / 2));
const samples = Float32Array.from(int16, (v) => v / 32768);

const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: VOICE_SAMPLE_RATE, featureDim: 80 },
  modelConfig: {
    paraformer: { model: path.join(voiceRoot, "model.int8.onnx") },
    tokens: path.join(voiceRoot, "tokens.txt"),
    numThreads: 2,
    provider: "cpu",
    debug: 0,
  },
});

let transcript = "";
for (const { start, end, overlap } of speechRanges(samples, VOICE_SAMPLE_RATE)) {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: VOICE_SAMPLE_RATE, samples: samples.slice(start, end) });
  recognizer.decode(stream);
  const piece = String(recognizer.getResult(stream)?.text ?? "").trim();
  transcript = joinTranscript(transcript, piece, overlap);
}

process.stdout.write(transcript);
