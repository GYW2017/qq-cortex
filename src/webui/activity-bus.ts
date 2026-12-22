import { EventEmitter } from "node:events";

export type ActivityEventKind =
  | "inbound"
  | "outbound"
  | "gate4b"
  | "turn_done"
  | "config"
  | "sleep"
  | "system";

export interface ActivityEvent {
  id: number;
  tsMs: number;
  kind: ActivityEventKind;
  scopeKey?: string;
  summary: string;
  detail?: Record<string, unknown>;
}

export class ActivityBus extends EventEmitter {
  private readonly maxItems: number;
  private readonly buffer: ActivityEvent[] = [];
  private nextId = 1;

  constructor(maxItems = 300) {
    super();
    this.maxItems = maxItems;
  }

  push(evt: Omit<ActivityEvent, "id" | "tsMs"> & { tsMs?: number }): ActivityEvent {
    const full: ActivityEvent = {
      id: this.nextId++,
      tsMs: evt.tsMs ?? Date.now(),
      kind: evt.kind,
      scopeKey: evt.scopeKey,
      summary: evt.summary,
      detail: evt.detail,
    };
    this.buffer.push(full);
    if (this.buffer.length > this.maxItems) {
      this.buffer.splice(0, this.buffer.length - this.maxItems);
    }
    this.emit("activity", full);
    return full;
  }

  getRecent(limit = 120): ActivityEvent[] {
    const n = Math.max(1, Math.min(this.maxItems, limit));
    return this.buffer.slice(-n);
  }
}
