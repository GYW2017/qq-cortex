import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import type { CodexClient } from "./codex-client.ts";

type Fields = Record<string, unknown>;

/** Accept server events only for the thread AND turn returned by our own request. */
export class CodexTurn {
  readonly threadId: string;
  readonly auth?: ActiveTurnAuth;
  private readonly client: Pick<CodexClient, "request">;
  private readonly started = Promise.withResolvers<string>();
  private readonly ended = Promise.withResolvers<string | undefined>();
  private closed = false;
  private text = "";
  private context = 0;
  private total = 0;

  constructor(client: Pick<CodexClient, "request">, threadId: string, auth?: ActiveTurnAuth) {
    this.client = client;
    this.threadId = threadId;
    this.auth = auth;
  }

  async run(input: Fields, timeoutMs: number) {
    const timer = setTimeout(() => this.stop("Codex 轮次超时"), timeoutMs);
    try {
      const { turn } = await this.client.request<{turn: {id: string}}>(
        "turn/start", { ...input, threadId: this.threadId }, Math.min(20000, timeoutMs),
      );
      if (typeof turn?.id !== "string" || !turn.id) throw new Error("缺少 Codex 轮次编号");
      this.started.resolve(turn.id);
      const error = await this.ended.promise;
      if (error) throw new Error(error);
      return { monologueText: this.text, lastStepContextTokens: this.context, cumulativeInputTokens: this.total };
    } finally {
      clearTimeout(timer);
      this.started.resolve("");
      this.closed = true;
    }
  }

  stop(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    if (this.auth) this.auth.cancelled = true;
    this.ended.resolve(reason);
    void this.started.promise.then(turnId => {
      if (turnId) return this.client.request("turn/interrupt", { threadId: this.threadId, turnId }, 3000);
    }).catch(() => {});
  }

  async notify(method: string, p: Fields): Promise<void> {
    const id = await this.started.promise;
    if (!id || this.closed || p.threadId !== this.threadId) return;
    if (method === "turn/completed") {
      const turn = p.turn as {id?: string; status?: string; items?: Fields[]} | undefined;
      if (turn?.id !== id) return;
      this.closed = true;
      if (turn.status === "completed") {
        const answer = turn.items?.findLast(item => item.type === "agentMessage");
        if (typeof answer?.text === "string") this.text = answer.text;
        this.ended.resolve(undefined);
      } else {
        this.ended.resolve(turn.status === "interrupted" ? "Codex 轮次已取消" : "Codex 推理失败");
      }
      return;
    }
    if (p.turnId !== id) return;
    if (method === "item/completed") {
      const item = p.item as Fields | undefined;
      if (item?.type === "agentMessage" && typeof item.text === "string") this.text = item.text;
    } else if (method === "thread/tokenUsage/updated") {
      const usage = p.tokenUsage as {last?: Fields; total?: Fields} | undefined;
      this.context = Number(usage?.last?.inputTokens) || 0;
      this.total = Number(usage?.total?.inputTokens) || 0;
    }
  }
}
