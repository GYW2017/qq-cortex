interface FlightEntry<V> {
  controller: AbortController;
  promise: Promise<V>;
  waiters: number;
  cancelled: boolean;
}

function makeAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

/**
 * 支持多调用方独立取消的并发请求合并器（借鉴 Pot `SingleFlight`）：
 * - 同一 `key` 的并发 I/O 共享同一次底层执行（`waiters++`）；
 * - 单个等待者的 `AbortSignal` 触发时仅该调用方立即退出，不影响其余仍在等待的调用方；
 * - 仅当全部等待者均已取消（`--waiters === 0`）时才中断底层 `AbortController` 并立刻摘除航班，
 *   确保紧随其后的新请求绝不会搭上已取消的旧航班。
 */
export class SingleFlight<K, V> {
  private readonly flights = new Map<K, FlightEntry<V>>();

  has(key: K): boolean {
    const f = this.flights.get(key);
    return Boolean(f && !f.cancelled);
  }

  get size(): number {
    return this.flights.size;
  }

  async run(
    key: K,
    start: (sharedSignal: AbortSignal) => Promise<V>,
    callerSignal?: AbortSignal,
  ): Promise<V> {
    if (callerSignal?.aborted) {
      throw makeAbortError(callerSignal);
    }

    let flight = this.flights.get(key);
    if (!flight || flight.cancelled) {
      const controller = new AbortController();
      let created!: FlightEntry<V>;
      let rawPromise: Promise<V>;
      try {
        rawPromise = Promise.resolve(start(controller.signal));
      } catch (err) {
        rawPromise = Promise.reject(err);
      }
      const promise = rawPromise.finally(() => {
        if (this.flights.get(key) === created) {
          this.flights.delete(key);
        }
      });
      created = {
        controller,
        promise,
        waiters: 0,
        cancelled: false,
      };
      this.flights.set(key, created);
      flight = created;
    }

    const active = flight;
    active.waiters += 1;

    if (!callerSignal) {
      try {
        return await active.promise;
      } finally {
        active.waiters = Math.max(0, active.waiters - 1);
      }
    }

    return await new Promise<V>((resolve, reject) => {
      let settled = false;
      const onCallerAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters = Math.max(0, active.waiters - 1);
        if (active.waiters === 0 && this.flights.get(key) === active) {
          active.cancelled = true;
          this.flights.delete(key);
          active.controller.abort(callerSignal.reason);
        }
        reject(makeAbortError(callerSignal));
      };

      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
      active.promise.then(
        (val) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener("abort", onCallerAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          callerSignal.removeEventListener("abort", onCallerAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          reject(err);
        },
      );
    });
  }
}
