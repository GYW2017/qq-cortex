import type { Readable } from "node:stream";

export const DEFAULT_MAX_JSONL_FRAME_BYTES = 4 * 1024 * 1024;
const ID_PREFIX_BYTES = 2048;

export type BoundedJsonLine =
  | { oversized: false; line: string }
  | { oversized: true; prefix: string; leadingId?: number | string };

export interface BoundedJsonlHandle {
  close(): void;
}

/**
 * 从超长 JSONL 帧的前 2 KB 前缀中安全提取顶层 `"id"` 字段（支持整数与转义字符串），
 * 无需对数 MB 的异常响应体执行 JSON.parse，即可精准失败对应的单笔 JSON-RPC 请求。
 */
export function extractLeadingJsonRpcId(prefix: string): number | string | undefined {
  const match = /^\s*\{[\s\S]{0,1600}?"id"\s*:\s*(-?\d+|"(?:\\.|[^"\\])*")\s*[,}]/u.exec(prefix);
  const token = match?.[1];
  if (!token) return undefined;
  if (token.startsWith('"')) {
    try {
      const parsed = JSON.parse(token);
      if (typeof parsed === "string" && parsed.length >= 1 && parsed.length <= 128) {
        return parsed;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }
  const num = Number(token);
  return Number.isSafeInteger(num) ? num : undefined;
}

export function hasLeadingJsonRpcMethod(prefix: string): boolean {
  return /^\s*\{[\s\S]{0,1600}?"method"\s*:\s*"/u.test(prefix);
}

class BoundedFrameAccumulator {
  private readonly limit: number;
  private buffer: Buffer;
  private bytes = 0;
  private prefix: Buffer | undefined;
  private oversized = false;
  private started = false;

  constructor(limit = DEFAULT_MAX_JSONL_FRAME_BYTES) {
    if (!Number.isSafeInteger(limit) || limit < 16) {
      throw new RangeError(`Invalid JSONL frame byte limit: ${limit}`);
    }
    this.limit = limit;
    this.buffer = Buffer.allocUnsafe(Math.min(4096, limit + 1));
  }

  private reset(): void {
    this.bytes = 0;
    this.prefix = undefined;
    this.oversized = false;
    this.started = false;
  }

  private grow(needed: number): void {
    if (this.buffer.length >= needed) return;
    const next = Buffer.allocUnsafe(Math.min(this.limit + 1, Math.max(needed, this.buffer.length * 2)));
    this.buffer.copy(next, 0, 0, this.bytes);
    this.buffer = next;
  }

  private append(slice: Buffer): void {
    if (!slice.length) return;
    this.started = true;
    if (this.oversized) return;
    // +1 byte allows a trailing '\r' on a frame of exact length `this.limit`
    if (this.bytes + slice.length <= this.limit + 1) {
      this.grow(this.bytes + slice.length);
      slice.copy(this.buffer, this.bytes);
      this.bytes += slice.length;
      return;
    }
    const retainLen = Math.min(ID_PREFIX_BYTES, this.bytes + slice.length);
    const pref = Buffer.allocUnsafe(retainLen);
    const fromPrior = Math.min(this.bytes, retainLen);
    if (fromPrior > 0) {
      this.buffer.copy(pref, 0, 0, fromPrior);
    }
    if (fromPrior < retainLen) {
      slice.copy(pref, fromPrior, 0, retainLen - fromPrior);
    }
    this.prefix = pref;
    this.oversized = true;
    this.bytes = 0;
  }

  private finishFrame(): BoundedJsonLine {
    if (this.oversized) {
      const prefixStr = this.prefix ? this.prefix.toString("utf8") : "";
      return {
        oversized: true,
        prefix: prefixStr,
        leadingId: extractLeadingJsonRpcId(prefixStr),
      };
    }
    let slice = this.buffer.subarray(0, this.bytes);
    if (slice.length > 0 && slice[slice.length - 1] === 0x0d) {
      slice = slice.subarray(0, slice.length - 1);
    }
    if (slice.length > this.limit) {
      const prefixStr = slice.subarray(0, Math.min(ID_PREFIX_BYTES, slice.length)).toString("utf8");
      return {
        oversized: true,
        prefix: prefixStr,
        leadingId: extractLeadingJsonRpcId(prefixStr),
      };
    }
    return { oversized: false, line: slice.toString("utf8") };
  }

  pushChunk(raw: Buffer | string, emit: (frame: BoundedJsonLine) => void): void {
    const chunk = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
    let from = 0;
    while (true) {
      const nl = chunk.indexOf(0x0a, from);
      if (nl < 0) {
        this.append(chunk.subarray(from));
        break;
      }
      this.append(chunk.subarray(from, nl));
      if (!this.started) this.started = true;
      const frame = this.finishFrame();
      this.reset();
      emit(frame);
      from = nl + 1;
    }
  }

  flushEnd(emit: (frame: BoundedJsonLine) => void): void {
    if (!this.started) return;
    const frame = this.finishFrame();
    this.reset();
    emit(frame);
  }
}

export async function* boundedJsonLines(
  input: Readable,
  maxLineBytes = DEFAULT_MAX_JSONL_FRAME_BYTES,
): AsyncGenerator<BoundedJsonLine> {
  const acc = new BoundedFrameAccumulator(maxLineBytes);
  const ready: BoundedJsonLine[] = [];
  for await (const raw of input) {
    acc.pushChunk(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), "utf8"), (f) => ready.push(f));
    while (ready.length > 0) {
      yield ready.shift()!;
    }
  }
  acc.flushEnd((f) => ready.push(f));
  while (ready.length > 0) {
    yield ready.shift()!;
  }
}

/**
 * 同步事件驱动的有界 JSONL 行读取器（`readline.createInterface` 的零微任务延迟、防 OOM 替代方案）：
 * - 单帧上限默认 `4 MiB`，内存中最多驻留单块有界 Buffer；
 * - 超限帧仅保留前 2 KB 前缀用于提取 JSON-RPC `id`，其余字节流式丢弃至下一个 `\n`，绝不撑爆守护主进程或弄断常驻管道。
 */
export function attachBoundedJsonlReader(
  input: Readable,
  opts: {
    maxLineBytes?: number;
    onLine: (line: string) => void;
    onOversized?: (info: { prefix: string; leadingId?: number | string }) => void;
    onError?: (err: Error) => void;
    onClose?: () => void;
  },
): BoundedJsonlHandle {
  const acc = new BoundedFrameAccumulator(opts.maxLineBytes ?? DEFAULT_MAX_JSONL_FRAME_BYTES);
  let closed = false;
  let closeNotified = false;

  const dispatch = (frame: BoundedJsonLine) => {
    if (closed) return;
    if (frame.oversized) {
      opts.onOversized?.({ prefix: frame.prefix, leadingId: frame.leadingId });
    } else {
      opts.onLine(frame.line);
    }
  };

  const onData = (chunk: Buffer | string) => {
    if (closed) return;
    acc.pushChunk(chunk, dispatch);
  };

  const onEnd = () => {
    if (closed) return;
    acc.flushEnd(dispatch);
  };

  const onError = (err: Error) => {
    if (closed) return;
    opts.onError?.(err);
  };

  const onStreamClose = () => {
    if (closed || closeNotified) return;
    closeNotified = true;
    opts.onClose?.();
  };

  input.on("data", onData);
  input.once("end", onEnd);
  input.on("error", onError);
  input.once("close", onStreamClose);

  return {
    close() {
      if (closed) return;
      closed = true;
      input.off("data", onData);
      input.off("end", onEnd);
      input.off("error", onError);
      input.off("close", onStreamClose);
    },
  };
}
