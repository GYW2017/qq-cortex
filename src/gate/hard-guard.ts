import type { AppConfig } from "../config.ts";
import { extractCleanAuthorText } from "../qq/onebot-client.ts";

export interface InboundGateContext {
  scopeKey: string;
  isGroup: boolean;
  groupId: string;
  senderId: string;
  /** 仅发言人本人外层纯文本（剥离引用、合并转发与卡片标题，防他人嵌套文本误触发直呼唤醒） */
  authorText?: string;
  rawText: string;
  mentionsSelf: boolean;
  mentionedUserIds: string[];
  replyToSenderId: string;
  quotaMode: "normal" | "stepdown" | "emergency";
  nowMs?: number;
}

export interface HardGuardDecision {
  action: "drop" | "record_only" | "wake_direct" | "check_4b_gate";
  reason: string;
  isDirect: boolean;
  triggeredByHumanAt: boolean;
  targetIsPeerBot: boolean;
}

export class HardGuard {
  /** key: `${scopeKey}:${peerBotId}` -> last interaction timestamp ms */
  private readonly peerBotLastWakeMs = new Map<string, number>();
  /** key: `${scopeKey}:${userId}` -> raw direct trigger timestamps in window */
  private readonly userDirectTimestamps = new Map<string, number[]>();
  /** key: `${scopeKey}:${userId}` -> muted until timestamp ms */
  private readonly userMutedUntilMs = new Map<string, number>();

  private pruneCounter = 0;

  private pruneStaleEntries(now: number, cfg: AppConfig): void {
    const peerWindowMs = Math.max(60_000, cfg.gate.peer_bot_cooldown_sec * 2000);
    for (const [k, ts] of this.peerBotLastWakeMs) {
      if (now - ts > peerWindowMs) this.peerBotLastWakeMs.delete(k);
    }
    const burstWindowMs = Math.max(60_000, cfg.limits.user_burst_window_sec * 2000);
    for (const [k, arr] of this.userDirectTimestamps) {
      const kept = arr.filter((t) => now - t <= burstWindowMs);
      if (kept.length === 0) this.userDirectTimestamps.delete(k);
      else if (kept.length !== arr.length) this.userDirectTimestamps.set(k, kept);
    }
    for (const [k, untilMs] of this.userMutedUntilMs) {
      if (now > untilMs) this.userMutedUntilMs.delete(k);
    }
  }

  evaluate(ctx: InboundGateContext, cfg: AppConfig): HardGuardDecision {
    const now = ctx.nowMs ?? Date.now();
    this.pruneCounter += 1;
    if (
      this.pruneCounter >= 200 ||
      this.userDirectTimestamps.size > 256 ||
      this.peerBotLastWakeMs.size > 256 ||
      this.userMutedUntilMs.size > 256
    ) {
      this.pruneCounter = 0;
      this.pruneStaleEntries(now, cfg);
    }

    // 0. 自身消息绝不触发唤醒
    if (ctx.senderId === cfg.bot.self_qq) {
      return {
        action: "drop",
        reason: "self_message",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: false,
      };
    }

    // 1. 黑名单群直接丢弃
    if (ctx.isGroup && cfg.gate.blocked_groups.includes(ctx.groupId)) {
      return {
        action: "drop",
        reason: "blocked_group",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: false,
      };
    }

    // 2. 静默旁听群仅落库归档，绝不触发主脑
    if (ctx.isGroup && cfg.gate.silent_groups.includes(ctx.groupId)) {
      return {
        action: "record_only",
        reason: "silent_group",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: false,
      };
    }

    const isOwner = ctx.senderId === cfg.bot.owner_qq;
    const isPeerBot = cfg.gate.peer_bots.includes(ctx.senderId);

    // 3. 判定是否直达呼叫本机（私聊 / @本机 / 回复本机 / 发言人本人在 authorText 中提及机器人名字与别称）
    const speakerText =
      ctx.authorText !== undefined
        ? extractCleanAuthorText(ctx.authorText)
        : extractCleanAuthorText(ctx.rawText);
    const lowerText = speakerText.toLowerCase();
    const mentionsAlias = cfg.bot.aliases.some((alias) => lowerText.includes(alias.toLowerCase()));
    const replyToSelf = ctx.replyToSenderId !== "" && ctx.replyToSenderId === cfg.bot.self_qq;
    const isDirect = !ctx.isGroup || ctx.mentionsSelf || replyToSelf || mentionsAlias;
    const triggeredByHumanAt = ctx.isGroup && ctx.mentionsSelf && !isPeerBot;

    // 4. 反抢话铁律：若群消息明确 @ 了其他群友或其他 Bot 且未呼叫本机，绝不插嘴抢答
    const mentionedOthers = ctx.mentionedUserIds.filter((uid) => uid !== cfg.bot.self_qq);
    if (ctx.isGroup && !isDirect && mentionedOthers.length > 0) {
      return {
        action: "record_only",
        reason: "directed_at_other_member_or_bot",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: false,
      };
    }
    if (
      ctx.isGroup &&
      !isDirect &&
      ctx.replyToSenderId !== "" &&
      ctx.replyToSenderId !== cfg.bot.self_qq &&
      cfg.gate.peer_bots.includes(ctx.replyToSenderId)
    ) {
      return {
        action: "record_only",
        reason: "replying_to_peer_bot",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: false,
      };
    }

    // 5. 同群其他 Bot 防乒乓死循环：300s 窗口内最多接 1 轮，且对方没呼叫本龙时不主动去撩其他 Bot
    if (ctx.isGroup && isPeerBot) {
      if (!isDirect) {
        return {
          action: "record_only",
          reason: "peer_bot_unaddressed_chatter",
          isDirect: false,
          triggeredByHumanAt: false,
          targetIsPeerBot: true,
        };
      }
      const peerKey = `${ctx.scopeKey}:${ctx.senderId}`;
      const prevWake = this.peerBotLastWakeMs.get(peerKey) ?? 0;
      if (now - prevWake < cfg.gate.peer_bot_cooldown_sec * 1000) {
        return {
          action: "record_only",
          reason: "peer_bot_cooldown",
          isDirect,
          triggeredByHumanAt: false,
          targetIsPeerBot: true,
        };
      }
      this.peerBotLastWakeMs.set(peerKey, now);
    }

    // 6. 非主人高频刷屏熔断（按防抖合并前的原始直达触发事件计数）
    if (!isOwner) {
      const userKey = `${ctx.scopeKey}:${ctx.senderId}`;
      const mutedUntil = this.userMutedUntilMs.get(userKey) ?? 0;
      if (now < mutedUntil) {
        return {
          action: "record_only",
          reason: "user_burst_muted",
          isDirect,
          triggeredByHumanAt,
          targetIsPeerBot: isPeerBot,
        };
      }
      if (isDirect) {
        const windowMs = cfg.limits.user_burst_window_sec * 1000;
        const recent = (this.userDirectTimestamps.get(userKey) ?? []).filter((t) => now - t <= windowMs);
        recent.push(now);
        this.userDirectTimestamps.set(userKey, recent);
        if (recent.length > cfg.limits.user_burst_max_direct) {
          this.userMutedUntilMs.set(userKey, now + cfg.limits.user_burst_mute_sec * 1000);
          return {
            action: "record_only",
            reason: "user_burst_tripped",
            isDirect,
            triggeredByHumanAt,
            targetIsPeerBot: isPeerBot,
          };
        }
      }
    }

    // 7. 仅 @ 唤醒群
    if (ctx.isGroup && cfg.gate.at_only_groups.includes(ctx.groupId) && !isDirect) {
      return {
        action: "record_only",
        reason: "at_only_group",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: isPeerBot,
      };
    }

    // 8. 直达触发直接放行唤醒主脑
    if (isDirect) {
      return {
        action: "wake_direct",
        reason: !ctx.isGroup
          ? "private_chat"
          : ctx.mentionsSelf
            ? "at_self"
            : replyToSelf
              ? "reply_to_self"
              : "alias_mention",
        isDirect: true,
        triggeredByHumanAt,
        targetIsPeerBot: isPeerBot,
      };
    }

    // 9. 配额紧急保护态（< 5%）：暂停非直达水群唤醒，仅保留直达响应
    if (ctx.quotaMode === "emergency") {
      return {
        action: "record_only",
        reason: "quota_emergency_direct_only",
        isDirect: false,
        triggeredByHumanAt: false,
        targetIsPeerBot: false,
      };
    }

    return {
      action: "check_4b_gate",
      reason: "group_ambient_candidate",
      isDirect: false,
      triggeredByHumanAt: false,
      targetIsPeerBot: false,
    };
  }
}
