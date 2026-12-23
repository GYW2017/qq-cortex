import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  encodePcm16LeToWav,
  joinTranscript,
  speechRanges,
} from "../src/qq/voice-transcriber.ts";

const args = process.argv.slice(2);
const voiceRoot = args[0];
if (!voiceRoot) {
  process.stderr.write("Missing data/voice root directory argument\n");
  process.exit(2);
}

let wavOutPath = "";
for (let i = 1; i < args.length; i++) {
  if (args[i] === "--wav-out" && args[i + 1]) {
    wavOutPath = args[i + 1];
    i += 1;
  }
}

const localRequire = createRequire(path.join(path.resolve(voiceRoot), "package.json"));
const silk = localRequire("silk-wasm");
const sherpa = localRequire("sherpa-onnx-node");

const input = fs.readFileSync(0);
let pcmBytes;

if (silk.isSilk(input)) {
  const decoded = await silk.decode(input, 16000);
  pcmBytes = Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength);
} else if (
  input.length > 44 &&
  input.toString("ascii", 0, 4) === "RIFF" &&
  input.toString("ascii", 8, 12) === "WAVE" &&
  input.readUInt16LE(20) === 1 &&
  input.readUInt16LE(22) === 1 &&
  input.readUInt32LE(24) === 16000 &&
  input.readUInt16LE(34) === 16
) {
  pcmBytes = input.subarray(44);
} else {
  throw new Error("Unsupported audio input: expected QQ SILK_V3 or 16kHz mono 16-bit PCM WAV");
}

if (wavOutPath) {
  fs.mkdirSync(path.dirname(wavOutPath), { recursive: true });
  const wavBuf = encodePcm16LeToWav(pcmBytes, 16000);
  const tmp = `${wavOutPath}.tmp_${process.pid}`;
  fs.writeFileSync(tmp, wavBuf);
  fs.renameSync(tmp, wavOutPath);
}

const int16 = new Int16Array(pcmBytes.buffer, pcmBytes.byteOffset, Math.floor(pcmBytes.byteLength / 2));
const samples = Float32Array.from(int16, (v) => v / 32768);

const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    paraformer: { model: path.join(voiceRoot, "model.int8.onnx") },
    tokens: path.join(voiceRoot, "tokens.txt"),
    numThreads: 2,
    provider: "cpu",
    debug: 0,
  },
});

let transcript = "";
for (const { start, end, overlap } of speechRanges(samples, 16000)) {
  const stream = recognizer.createStream();
  stream.acceptWaveform({ sampleRate: 16000, samples: samples.slice(start, end) });
  recognizer.decode(stream);
  const piece = String(recognizer.getResult(stream)?.text ?? "").trim();
  transcript = joinTranscript(transcript, piece, overlap);
}

process.stdout.write(transcript);
