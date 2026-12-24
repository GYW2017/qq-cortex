import crypto from "node:crypto";

export interface RetainedDrawingEntry {
  id: string;
  scopeKey: string;
  senderId: string;
  triggerMsgId: string;
  genId: string;
  provider: string;
  ext: string;
  caption: string;
  imageBuffer: Buffer;
  createdMs: number;
  expiresMs: number;
}

const DEFAULT_MAX_TOTAL_BYTES = 32 * 1024 * 1024; // 32 MiB 内存上限
const DEFAULT_MAX_ENTRIES = 32;
const DEFAULT_TTL_MS = 60 * 60_000; // 1 小时补领有效期

/**
 * 生图/脚本图已渲染完成但 QQ 协议端投递失败时的「零算力免重画补领暂存箱」（借鉴 Pot `DrawingResults`）：
 * - 严格限制总内存 <= 32 MiB、最多 32 条、单条有效期 1 小时；
 * - 按 `(scopeKey, senderId)` 绑定原请求发起人：仅原发起人本人（或主人 `owner_qq`）在同会话可触发秒级免重画补发；
 * - 原提问消息被撤回或补发确认送达后立即销毁对应缓存。
 */
export class PendingDrawDeliveryStore {
  private entries: RetainedDrawingEntry[] = [];
  private readonly maxTotalBytes: number;
  private readonly maxEntries: number;
  private readonly ttlMs: number;

  constructor(opts?: { maxTotalBytes?: number; maxEntries?: number; ttlMs?: number }) {
    this.maxTotalBytes = opts?.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
    this.maxEntries = opts?.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.ttlMs = opts?.ttlMs ?? DEFAULT_TTL_MS;
  }

  private prune(nowMs = Date.now()): void {
    this.entries = this.entries.filter((e) => e.expiresMs > nowMs);
    let totalBytes = this.entries.reduce((acc, e) => acc + e.imageBuffer.length, 0);
    while (
      this.entries.length > 0 &&
      (this.entries.length > this.maxEntries || totalBytes > this.maxTotalBytes)
    ) {
      const removed = this.entries.shift()!;
      totalBytes -= removed.imageBuffer.length;
    }
  }

  get size(): number {
    this.prune();
    return this.entries.length;
  }

  get totalBytes(): number {
    this.prune();
    return this.entries.reduce((acc, e) => acc + e.imageBuffer.length, 0);
  }

  retain(opts: {
    scopeKey: string;
    senderId: string;
    triggerMsgId?: string;
    genId?: string;
    provider: string;
    ext: string;
    caption?: string;
    imageBuffer: Buffer;
    nowMs?: number;
  }): RetainedDrawingEntry | null {
    const nowMs = opts.nowMs ?? Date.now();
    if (
      !opts.scopeKey ||
      !opts.imageBuffer ||
      opts.imageBuffer.length < 16 ||
      opts.imageBuffer.length > this.maxTotalBytes
    ) {
      return null;
    }
    const cleanSender = String(opts.senderId ?? "").trim();
    const id = `pdraw_${crypto
      .createHash("sha256")
      .update(`${opts.scopeKey}|${cleanSender}|${opts.genId || nowMs}`)
      .digest("hex")
      .slice(0, 10)}`;

    // 同一会话同一用户仅保留最新一张待补发成品，避免连续失败挤占其他群友配额
    if (cleanSender) {
      this.entries = this.entries.filter(
        (e) => !(e.scopeKey === opts.scopeKey && e.senderId === cleanSender),
      );
    }

    const entry: RetainedDrawingEntry = {
      id,
      scopeKey: opts.scopeKey,
      senderId: cleanSender,
      triggerMsgId: String(opts.triggerMsgId ?? "").trim(),
      genId: String(opts.genId ?? "").trim(),
      provider: String(opts.provider || "drawing"),
      ext: String(opts.ext || "png"),
      caption: String(opts.caption ?? "").trim().slice(0, 240),
      imageBuffer: Buffer.from(opts.imageBuffer),
      createdMs: nowMs,
      expiresMs: nowMs + this.ttlMs,
    };
    this.entries.push(entry);
    this.prune(nowMs);
    return this.entries.includes(entry) ? entry : null;
  }

  findForRequester(opts: {
    scopeKey: string;
    requesterId?: string;
    ownerQq?: string;
    pendingId?: string;
    nowMs?: number;
  }): RetainedDrawingEntry | undefined {
    const nowMs = opts.nowMs ?? Date.now();
    this.prune(nowMs);
    const reqId = String(opts.requesterId ?? "").trim();
    const isOwner = Boolean(reqId && opts.ownerQq && reqId === opts.ownerQq);
    const targetId = String(opts.pendingId ?? "").trim();

    const candidates = [...this.entries]
      .reverse()
      .filter((e) => e.scopeKey === opts.scopeKey);

    for (const c of candidates) {
      if (targetId && c.id !== targetId && c.genId !== targetId) {
        continue;
      }
      if (isOwner || (reqId && c.senderId === reqId) || (!c.senderId && isOwner)) {
        return c;
      }
    }
    return undefined;
  }

  removeById(id: string): boolean {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    return this.entries.length < before;
  }

  forgetByTriggerMsg(scopeKey: string, triggerMsgId: string): number {
    const cleanMsg = String(triggerMsgId ?? "").trim();
    if (!scopeKey || !cleanMsg) return 0;
    const before = this.entries.length;
    this.entries = this.entries.filter(
      (e) => !(e.scopeKey === scopeKey && e.triggerMsgId === cleanMsg),
    );
    return before - this.entries.length;
  }

  forgetScope(scopeKey: string): void {
    this.entries = this.entries.filter((e) => e.scopeKey !== scopeKey);
  }
}
