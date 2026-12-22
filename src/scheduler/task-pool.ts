import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type TaskKind = "search_web" | "search_images" | "qq_draw_fallback" | "qq_draw_local";

export interface TaskInfo {
  id: string;
  scopeKey: string;
  senderId: string;
  msgId: string;
  kind: TaskKind;
  requested: boolean;
  mustReply: boolean;
  createdAt: number;
}

export interface TaskOutput {
  text: string;
  files?: string[];
  credits?: string[];
  isError?: boolean;
  timedOut?: boolean;
}

interface Submission extends Omit<TaskInfo, "id" | "createdAt" | "mustReply"> {
  fingerprint: string;
  mustReply?: boolean;
  imageSources?: string[];
  onState?(task: TaskInfo, state: "accepted" | "canceled" | "replaced" | "recalled"): void;
  work(signal: AbortSignal): Promise<TaskOutput>;
  deliver(task: TaskInfo, result: TaskOutput, signal: AbortSignal): Promise<void>;
}

interface Job extends Pick<Submission, "work" | "deliver" | "onState" | "imageSources"> {
  digest: string;
  info: TaskInfo;
  stage: "pending" | "running" | "delivering";
  cancel: AbortController;
}

const defaults = { global: 4, perScope: 2, perUser: 2, maxPending: 20, dedupMs: 60_000 };
const deadlines: Record<TaskKind, number> = {
  search_web: 60_000, search_images: 90_000, qq_draw_fallback: 180_000, qq_draw_local: 180_000,
};
type Limits = typeof defaults & { timeoutMs?: number };

export class TaskPool {
  private readonly jobs = new Map<string, Job>();
  private readonly db: DatabaseSync;
  private readonly limits: Limits;
  private closed = false;

  constructor(db: DatabaseSync, limits: Partial<Limits> = {}) {
    this.db = db;
    this.limits = { ...defaults, ...limits };
    for (const [key, value] of Object.entries(this.limits)) {
      if (!Number.isSafeInteger(value) || value < (key === "dedupMs" ? 0 : 1)) {
        throw new RangeError("分身调度参数无效 " + key);
      }
    }
    // A single daemon owns the pool. NULL marks an in-flight reservation.
    // After a crash, retire it without replaying a possibly completed send.
    db.exec(`CREATE TABLE IF NOT EXISTS codex_task_dedup (
      digest TEXT PRIMARY KEY, expires_ms INTEGER
    )`);
    const now = Date.now();
    db.prepare("UPDATE codex_task_dedup SET expires_ms=? WHERE expires_ms IS NULL").run(now + this.limits.dedupMs);
    db.prepare("DELETE FROM codex_task_dedup WHERE expires_ms <= ?").run(now);
  }

  enqueue(input: Submission): "accepted" | "duplicate" | "full" {
    if (this.closed) return "full";
    const { scopeKey, senderId, msgId, kind, requested, fingerprint, work, deliver, onState } = input;
    // A required answer may take over an optional lookup, never the reverse.
    const mustReply = requested || input.mustReply === true;
    const digestFor = (required: boolean) => createHash("sha256")
      .update(JSON.stringify([scopeKey, senderId, kind, fingerprint, required])).digest("hex");
    const digest = digestFor(mustReply);
    const silent = mustReply && kind.startsWith("search_") ? this.jobs.get(digestFor(false)) : undefined;
    if (this.jobs.has(digest) || (!mustReply && this.jobs.has(digestFor(true)))) return "duplicate";
    // Bound retained closures and media even if the main conversation is busy.
    if (!silent && this.jobs.size >= this.limits.maxPending) return "full";
    const createdAt = Date.now();
    try {
      this.db.prepare("DELETE FROM codex_task_dedup WHERE expires_ms <= ?").run(createdAt);
      const reservation = this.db.prepare("INSERT OR IGNORE INTO codex_task_dedup(digest) VALUES(?)").run(digest);
      if (!reservation.changes) return "duplicate";
    } catch {
      return "full"; // Never run an untracked job.
    }
    const info = { id: randomUUID(), scopeKey, senderId, msgId, kind, requested, mustReply, createdAt };
    const imageSources = input.imageSources;
    onState?.(info, "accepted");
    if (silent) {
      // Reuse the work but bind recall and delivery to the new question.
      this.finish(silent);
      silent.onState?.(silent.info, "replaced");
      if (silent.stage !== "delivering") {
        Object.assign(silent, {digest, info, work, deliver, onState, imageSources});
        this.jobs.set(digest, silent);
        return "accepted";
      }
      silent.cancel.abort();
    }
    this.jobs.set(digest, { digest, info, work, deliver, onState, imageSources, stage: "pending", cancel: new AbortController() });
    this.pump();
    return "accepted";
  }

  list(scopeKey: string): TaskInfo[] {
    return [...this.jobs.values()].filter(job => job.info.scopeKey === scopeKey).map(job => ({ ...job.info }));
  }

  stats() {
    const counts = { pending: 0, running: 0, delivering: 0 };
    for (const job of this.jobs.values()) counts[job.stage]++;
    return counts;
  }

  cancel(scopeKey: string, msgId?: string, reason: "canceled" | "recalled" = "canceled"): void {
    for (const job of this.jobs.values()) {
      if (job.info.scopeKey === scopeKey && (msgId === undefined || job.info.msgId === msgId ||
          (reason === "recalled" && job.imageSources?.includes(msgId)))) {
        this.finish(job);
        job.cancel.abort();
        job.onState?.(job.info, reason);
      }
    }
    this.pump();
  }

  shutdown(): void {
    this.closed = true;
    for (const job of this.jobs.values()) {
      this.finish(job);
      job.cancel.abort();
      job.onState?.(job.info, "canceled");
    }
  }

  private finish(job: Job): void {
    this.jobs.delete(job.digest);
    try {
      this.db.prepare("UPDATE codex_task_dedup SET expires_ms=? WHERE digest=?")
        .run(Date.now() + this.limits.dedupMs, job.digest);
    } catch {
      // If storage fails, leave the reservation intact for recovery on restart.
    }
  }

  private pump(): void {
    if (this.closed) return;
    const running = [...this.jobs.values()].filter(job => job.stage === "running");
    // Scan in submission order, skipping busy scopes/users without blocking others.
    for (const job of this.jobs.values()) {
      if (running.length >= this.limits.global) break;
      if (job.stage !== "pending") continue;
      const { scopeKey, senderId } = job.info;
      if (running.filter(j => j.info.scopeKey === scopeKey).length >= this.limits.perScope ||
          running.filter(j => j.info.senderId === senderId).length >= this.limits.perUser) continue;
      job.stage = "running";
      running.push(job);
      queueMicrotask(() => void this.run(job));
    }
  }

  private async run(job: Job): Promise<void> {
    const signal = job.cancel.signal;
    if (signal.aborted) return;
    const deadline = new AbortController();
    const workSignal = AbortSignal.any([signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(), this.limits.timeoutMs ?? deadlines[job.info.kind]);
    let result: TaskOutput;
    try {
      // A provider may ignore abort or report a late success. Only the first
      // outcome can reach delivery, and cancellation always suppresses it.
      const interrupted = new Promise<TaskOutput>(resolve => {
        workSignal.addEventListener("abort", () => resolve({ text: "分身任务超时，未取得结果。", isError: true, timedOut: true }), { once: true });
      });
      result = await Promise.race([interrupted, job.work(workSignal)]);
    } catch {
      result = { text: "分身任务失败，未取得结果。", isError: true };
    } finally {
      clearTimeout(timer);
    }
    if (signal.aborted) return;
    job.stage = "delivering";
    this.pump();
    try {
      await job.deliver({ ...job.info }, result, signal);
    } catch {
      // A transport exception can occur after a successful send. Never retry.
    } finally {
      if (!signal.aborted) this.finish(job);
    }
  }
}
