import os from "node:os";

export type BackgroundJobKind = "heavy_task" | "browser_game" | "sleep_distill";

export interface BackgroundResourceSnapshot {
  limit: number;
  available: number;
  foregroundBusy: boolean;
  active: number;
  queued: number;
  activeKinds: BackgroundJobKind[];
}

interface PendingTicket {
  kind: BackgroundJobKind;
  enqueuedAtMs: number;
  grant: (release: () => void) => void;
  cancel: () => void;
  signal?: AbortSignal;
}

/**
 * 按主机逻辑核心数与当前空闲物理内存动态估算后台子脑并发预算：
 * - 预留 1024 MiB 系统与前台余量，每个后台子脑按 2 核 + 512 MiB 预算；
 * - 始终保底 >= 1（绝不饿死后台进度），上限 4（保护本机 CLI / OneBot 并发稳态）。
 */
export function defaultHostBackgroundCapacity(): number {
  const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  const freeMib = os.freemem() / (1024 * 1024);
  const byCpu = Math.floor(Math.max(1, cores) / 2);
  const byMem = Math.floor((freeMib - 1024) / 512);
  return Math.max(1, Math.min(4, byCpu, byMem));
}

const KIND_PRIORITY: Record<BackgroundJobKind, number> = {
  browser_game: 1,
  heavy_task: 2,
  sleep_distill: 3,
};

/**
 * 前后台统一动态资源退让调度器：
 * 1. 前台主聊忙（`foregroundBusy() === true`）时，后台并发上限自动减半（保底 1）；
 * 2. 非紧急的后台记忆蒸馏（`sleep_distill`）在前台主聊正忙的前 12 秒内主动让路，待主聊轮结束瞬间立即放行（超过 12 秒则正常竞争保底槽位防热群饥饿）；
 * 3. 用户显式触发的网页游戏/重活分身优先级高于静默睡眠蒸馏，支持 `AbortSignal` 排队中途零残留取消。
 */
export class BackgroundResourceScheduler {
  private readonly capacityFn: () => number;
  private readonly maxSleepYieldMs: number;
  private readonly active = new Set<{ kind: BackgroundJobKind }>();
  private readonly pending: PendingTicket[] = [];
  private timer?: NodeJS.Timeout;
  foregroundBusy?: () => boolean;

  constructor(opts?: {
    capacityFn?: () => number;
    foregroundBusy?: () => boolean;
    maxSleepYieldMs?: number;
  }) {
    this.capacityFn = opts?.capacityFn ?? defaultHostBackgroundCapacity;
    this.foregroundBusy = opts?.foregroundBusy;
    this.maxSleepYieldMs = opts?.maxSleepYieldMs ?? 12_000;
  }

  getStatus(): BackgroundResourceSnapshot {
    const available = Math.max(1, Math.floor(this.capacityFn()));
    const fgBusy = Boolean(this.foregroundBusy?.());
    const limit = Math.max(1, fgBusy ? Math.floor(available / 2) : available);
    return {
      limit,
      available,
      foregroundBusy: fgBusy,
      active: this.active.size,
      queued: this.pending.length,
      activeKinds: [...this.active].map((a) => a.kind),
    };
  }

  notifyForegroundStateChanged(): void {
    this.drain();
  }

  acquire(kind: BackgroundJobKind, signal?: AbortSignal): Promise<() => void> {
    return new Promise((grant, reject) => {
      if (signal?.aborted) {
        reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? "aborted")));
        return;
      }
      const ticket: PendingTicket = {
        kind,
        enqueuedAtMs: Date.now(),
        grant,
        signal,
        cancel: () => {
          const idx = this.pending.indexOf(ticket);
          if (idx < 0) return;
          this.pending.splice(idx, 1);
          reject(signal?.reason instanceof Error ? signal.reason : new Error(String(signal?.reason ?? "aborted")));
          this.drain();
        },
      };
      this.pending.push(ticket);
      this.pending.sort(
        (a, b) => KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] || a.enqueuedAtMs - b.enqueuedAtMs,
      );
      signal?.addEventListener("abort", ticket.cancel, { once: true });
      this.drain();
    });
  }

  stop(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private drain(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.pending.length === 0) return;

    const now = Date.now();
    const { limit, foregroundBusy } = this.getStatus();

    let scanIdx = 0;
    while (scanIdx < this.pending.length && this.active.size < limit) {
      const candidate = this.pending[scanIdx]!;
      // 前台正在活跃对话时，刚入队不久的后台睡眠蒸馏主动让路给前台，避免抢占 CLI/CPU
      if (
        foregroundBusy &&
        candidate.kind === "sleep_distill" &&
        now - candidate.enqueuedAtMs < this.maxSleepYieldMs
      ) {
        scanIdx += 1;
        continue;
      }

      this.pending.splice(scanIdx, 1);
      candidate.signal?.removeEventListener("abort", candidate.cancel);
      const token = { kind: candidate.kind };
      this.active.add(token);
      let released = false;
      candidate.grant(() => {
        if (released) return;
        released = true;
        if (this.active.delete(token)) {
          this.drain();
        }
      });
    }

    if (this.pending.length > 0) {
      this.timer = setTimeout(() => this.drain(), 1000);
      this.timer.unref?.();
    }
  }
}
