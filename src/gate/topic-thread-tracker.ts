export type TopicProgressKind = "new" | "normal" | "repeat";

export interface TrackedTopicThread {
  replyIds: string[];
  turns: number;
  updatedMs: number;
  closed: boolean;
}

export interface TopicContinuationPlan {
  hasMatchedTopic: boolean;
  turns: number;
  topicProgress: TopicProgressKind;
  score: number;
  nextScore?: number;
  continuationThreshold: number;
  windDown: boolean;
  /** 非显式 @/点名的顺延回复命中了已自然收尾关闭的旧话题链 -> 建议静默放过不硬接 */
  shouldRestClosedThread: boolean;
  /** 当轮真正向 QQ 发出回复气泡后调用：同一轮发出的前置报信 + 正式结果共用 1 个 turn 计数并同时登记进 replyIds */
  noteDeliveredReplyIds: (platformMsgIds: readonly string[]) => void;
}

const TOPIC_TTL_MS = 30 * 60_000; // 30 分钟无新回复自然过期
const MAX_TOPICS_PER_GROUP = 24;
const MAX_REPLIES_PER_TOPIC = 32;
const BASE_TOPIC_INTEREST_SCORE = 8.0;
const CONTINUATION_THRESHOLD = 5.5;
const UNQUOTED_CONTINUATION_WINDOW_MS = 120_000; // P2 热群无引用紧接跟话匹配窗口 120s

const LOW_SUBSTANCE_REPEAT_RE =
  /^(?:哈+|笑死|确实|对的?|是的?|没毛病|好(?:的|嘞|吧|呀|喔|滴)?|收到|明白|懂了|了解|行(?:吧)?|嗯+|哦+|噢+|ok|okay|6+|牛+|赞|谢谢|多谢|感谢|辛苦(?:啦|了)?|[?？!！~～。.，,、\s]|\[表情包[^\]]*\]|\[QQ表情[^\]]*\])+$/iu;

const NEW_EVIDENCE_SIGNAL_RE =
  /(?:[?？]|为什么|怎么|如何|能不能|可不可以|帮我|请问|如果|那要是|报错|代码|链接|https?:\/\/|```|\b(?:why|how|what|error|exception)\b)/iu;

/**
 * 确定性阶梯兴趣衰减曲线（借鉴 Pot `topic-interest.ts:scoreAt`）：
 * 每顺延 3 轮累计衰减 2 分（第 1 轮不扣，第 2 轮 -1.5，第 3 轮微回血至 -1.0，第 4 轮 -2.0，第 5 轮 -3.5...），
 * 同一轮重试不会随机重掷停聊点。
 */
export function computeTopicScoreAtTurn(rawBase: number, turns: number): number {
  if (turns <= 0) return rawBase;
  const offset = turns - 1;
  const stepTable = [0, 1.5, 1] as const;
  const loss = 2 * Math.floor(offset / 3) + stepTable[offset % 3]!;
  return Math.max(0, Number((rawBase - loss).toFixed(2)));
}

export function classifyTopicProgress(
  text: string,
  hasMediaOrCard: boolean,
): TopicProgressKind {
  if (hasMediaOrCard) return "new";
  const cleaned = String(text ?? "").trim();
  if (!cleaned) return "repeat";
  if (LOW_SUBSTANCE_REPEAT_RE.test(cleaned)) return "repeat";
  if ([...cleaned].length >= 24 || NEW_EVIDENCE_SIGNAL_RE.test(cleaned)) {
    return "new";
  }
  return "normal";
}

/**
 * 按「单条机器人已确认消息引用链」独立追踪多话题兴趣衰减与 `windDown` 自然收尾（借鉴 Pot `TopicInterest`）：
 * - 一个群内可以同时并行多个互不干扰的话题分支（以机器人发出的真实 `platform_msg_id` 集合为锚点）；
 * - 前置“收到我去查”报信气泡与最终成果气泡挂在同一话题锚点下，但合计只消耗 1 轮对话深度；
 * - 当预测下一轮分数将跌破续聊阈值时，向主脑发出 `windDown = true`（顺势自然收尾）信号并在发完本轮后关闭该旧分支，
 *   防止群里顺着同一条引用链车轱辘接话停不下来，同时绝不妨碍群友显式 `@` 开启新问题。
 */
export class TopicThreadTracker {
  private readonly byScope = new Map<string, TrackedTopicThread[]>();

  private pruneScope(scopeKey: string, nowMs: number): TrackedTopicThread[] {
    const list = this.byScope.get(scopeKey);
    if (!list || list.length === 0) return [];
    const cutoff = nowMs - TOPIC_TTL_MS;
    const kept = list.filter((t) => t.updatedMs > cutoff && t.replyIds.length > 0);
    if (kept.length === 0) {
      this.byScope.delete(scopeKey);
      return [];
    }
    this.byScope.set(scopeKey, kept);
    return kept;
  }

  getSnapshot(scopeKey: string, nowMs = Date.now()): TrackedTopicThread[] {
    return this.pruneScope(scopeKey, nowMs).map((t) => ({
      replyIds: [...t.replyIds],
      turns: t.turns,
      updatedMs: t.updatedMs,
      closed: t.closed,
    }));
  }

  forgetMessage(scopeKey: string, platformMsgId: string): void {
    const cleanId = String(platformMsgId ?? "").trim();
    if (!cleanId) return;
    const list = this.byScope.get(scopeKey);
    if (!list) return;
    for (const t of list) {
      t.replyIds = t.replyIds.filter((id) => id !== cleanId);
    }
    const nonEmpty = list.filter((t) => t.replyIds.length > 0);
    if (nonEmpty.length === 0) this.byScope.delete(scopeKey);
    else this.byScope.set(scopeKey, nonEmpty);
  }

  clearScope(scopeKey: string): void {
    this.byScope.delete(scopeKey);
  }

  planTurn(opts: {
    scopeKey: string;
    isGroup: boolean;
    explicitHumanAtOrName: boolean;
    quotedMsgId?: string;
    combinedUserText: string;
    hasMediaOrCard: boolean;
    recentSelfMsgs: ReadonlyArray<{ id: string; tsMs: number }>;
    nowMs?: number;
  }): TopicContinuationPlan {
    const nowMs = opts.nowMs ?? Date.now();
    if (!opts.isGroup) {
      return {
        hasMatchedTopic: false,
        turns: 0,
        topicProgress: "normal",
        score: BASE_TOPIC_INTEREST_SCORE,
        continuationThreshold: CONTINUATION_THRESHOLD,
        windDown: false,
        shouldRestClosedThread: false,
        noteDeliveredReplyIds: () => {},
      };
    }

    const topics = this.pruneScope(opts.scopeKey, nowMs);
    const quotedId = String(opts.quotedMsgId ?? "").trim();
    const latestSelf = opts.recentSelfMsgs[opts.recentSelfMsgs.length - 1];

    let anchorSelfMsg = quotedId
      ? opts.recentSelfMsgs.find((m) => m.id === quotedId)
      : undefined;
    if (
      !anchorSelfMsg &&
      !quotedId &&
      !opts.explicitHumanAtOrName &&
      latestSelf &&
      nowMs - latestSelf.tsMs <= UNQUOTED_CONTINUATION_WINDOW_MS
    ) {
      anchorSelfMsg = latestSelf;
    }

    let matchedTopic: TrackedTopicThread | undefined;
    if (quotedId) {
      matchedTopic = topics.find((t) => t.replyIds.includes(quotedId));
    }
    if (!matchedTopic && anchorSelfMsg) {
      matchedTopic = topics.find((t) => t.replyIds.includes(anchorSelfMsg!.id));
      if (!matchedTopic && nowMs - anchorSelfMsg.tsMs < TOPIC_TTL_MS) {
        matchedTopic = {
          replyIds: [anchorSelfMsg.id],
          turns: 1,
          updatedMs: anchorSelfMsg.tsMs,
          closed: false,
        };
      }
    }

    const progress = classifyTopicProgress(opts.combinedUserText, opts.hasMediaOrCard);
    const turns = matchedTopic?.turns ?? 0;
    const adjustment = !matchedTopic
      ? 0
      : progress === "new"
        ? 1
        : progress === "repeat"
          ? -1
          : 0;
    const adjustedBase = Math.min(10, BASE_TOPIC_INTEREST_SCORE + adjustment);
    const score = computeTopicScoreAtTurn(adjustedBase, turns);
    const nextScore = matchedTopic
      ? computeTopicScoreAtTurn(BASE_TOPIC_INTEREST_SCORE, turns + 1)
      : undefined;

    const windDown = Boolean(
      matchedTopic &&
        (matchedTopic.closed ||
          (nextScore !== undefined && nextScore < CONTINUATION_THRESHOLD)),
    );

    // 若该话题分支已自然收尾关闭（或本轮已是无实质增量的车轱辘话跌破阈值），且群友并未显式 @/喊名字开新问，建议直接静默收住
    const shouldRestClosedThread = Boolean(
      matchedTopic &&
        !opts.explicitHumanAtOrName &&
        (matchedTopic.closed || (score < CONTINUATION_THRESHOLD && progress !== "new")),
    );

    let countedThisTurn = false;
    const targetTopic: TrackedTopicThread = matchedTopic ?? {
      replyIds: [],
      turns: 0,
      updatedMs: 0,
      closed: false,
    };

    const noteDeliveredReplyIds = (platformMsgIds: readonly string[]) => {
      const cleanIds = platformMsgIds
        .map((id) => String(id ?? "").trim())
        .filter((id) => Boolean(id) && !id.startsWith("self_"));
      if (cleanIds.length === 0) return;

      const currentTopics = this.pruneScope(opts.scopeKey, Date.now());
      if (!countedThisTurn) {
        targetTopic.turns += 1;
        // 若用户显式 @ 抛出了全新实质问题（progress === 'new'），允许继续保持活跃而不立刻锁死，否则按 windDown 自然关单
        if (windDown && !(opts.explicitHumanAtOrName && progress === "new")) {
          targetTopic.closed = true;
        }
        countedThisTurn = true;
      }
      targetTopic.updatedMs = Date.now();
      for (const id of cleanIds) {
        if (!targetTopic.replyIds.includes(id)) {
          targetTopic.replyIds.push(id);
        }
      }
      if (targetTopic.replyIds.length > MAX_REPLIES_PER_TOPIC) {
        targetTopic.replyIds = targetTopic.replyIds.slice(-MAX_REPLIES_PER_TOPIC);
      }

      const nextList = [
        ...currentTopics.filter((t) => t !== targetTopic),
        targetTopic,
      ].slice(-MAX_TOPICS_PER_GROUP);
      this.byScope.set(opts.scopeKey, nextList);
    };

    return {
      hasMatchedTopic: Boolean(matchedTopic),
      turns,
      topicProgress: progress,
      score,
      nextScore,
      continuationThreshold: CONTINUATION_THRESHOLD,
      windDown,
      shouldRestClosedThread,
      noteDeliveredReplyIds,
    };
  }
}
