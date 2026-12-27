import type { StickerRow } from "../db.ts";

/**
 * 16 组中文常见聊天情绪同义词簇：
 * 仅用于本地选图检索召回扩展（例如搜“无奈/扶额”能命中标了“无语”的表情包），绝不触发额外回复。
 */
const MOOD_SYNONYM_CLUSTERS: readonly (readonly string[])[] = [
  ["开心", "高兴", "快乐", "兴奋", "雀跃", "欢呼", "好耶", "喜悦"],
  ["大笑", "哈哈", "笑死", "爆笑", "搞笑", "憋笑", "狂笑", "乐死"],
  ["无语", "无奈", "白眼", "嫌弃", "离谱", "扶额", "头疼", "叹气", "绷不住"],
  ["委屈", "哭", "哭泣", "流泪", "泪", "难过", "伤心", "悲伤", "可怜", "呜呜"],
  ["生气", "愤怒", "气愤", "怒", "暴躁", "气鼓鼓", "咬牙", "掀桌", "揍你"],
  ["惊讶", "震惊", "吃惊", "惊呆", "目瞪口呆", "瞳孔地震", "卧槽"],
  ["疑惑", "问号", "困惑", "懵", "发懵", "不解", "迷惑", "啥", "歪头"],
  ["喜欢", "贴贴", "抱抱", "亲亲", "比心", "爱心", "安慰", "摸摸", "蹭蹭"],
  ["害羞", "脸红", "腼腆", "不好意思", "捂脸"],
  ["赞", "支持", "同意", "鼓掌", "佩服", "厉害", "点赞", "强", "牛"],
  ["困", "晚安", "睡觉", "疲惫", "打哈欠", "犯困", "躺平", "摸鱼"],
  ["打招呼", "你好", "挥手", "招手", "早安", "早", "探头", "冒头"],
  ["收到", "好的", "明白", "ok", "没问题", "遵命", "敬礼", "搞定"],
  ["尴尬", "流汗", "汗颜", "窘迫", "社死"],
  ["得意", "调皮", "坏笑", "偷笑", "调侃", "叉腰", "骄傲", "嚣张", "墨镜"],
  ["吃瓜", "围观", "看戏", "好奇", "暗中观察", "盯"],
];

const NON_STICKER_PRIVACY_TAG_RE =
  /不是表情包|并非表情包|聊天记录|聊天截图|长截图|二维码|付款码|收款码|身份证|护照|驾驶证|证件|手机号|电话号码|联系方式|验证码|密码|口令|密钥|真人自拍|私密照|https?:\/\/|\b1[3-9]\d{9}\b/iu;

export function validateStickerCollectionTags(
  rawEmotion: string,
  rawContent: string,
): { ok: true; emotionTags: string; contentTags: string } | { ok: false; reason: string } {
  const emotionTags = String(rawEmotion ?? "")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, 120);
  const contentTags = String(rawContent ?? "")
    .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
    .trim()
    .slice(0, 200);

  if (!emotionTags || !contentTags) {
    return { ok: false, reason: "收藏表情包需要同时提供非空的情绪标签 (emotion_tags) 与画面描述 (content_tags)" };
  }
  const combined = `${emotionTags} · ${contentTags}`;
  if (NON_STICKER_PRIVACY_TAG_RE.test(combined)) {
    return {
      ok: false,
      reason: "隐私与素材门禁拦截：疑似聊天截图、二维码、证件、联系方式、自拍或非表情包素材，拒绝收入表情包库",
    };
  }
  return { ok: true, emotionTags, contentTags };
}

export interface ParsedStickerTokens {
  exactTerms: string[];
  moodKeys: string[];
  bigrams: string[];
}

export function extractStickerTokens(raw: string): ParsedStickerTokens {
  const norm = String(raw ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/表情包|梗图|反应图|动图|\bmeme\b/gu, " ")
    .trim();
  if (!norm) return { exactTerms: [], moodKeys: [], bigrams: [] };

  const moodKeys = new Set<string>();
  for (const cluster of MOOD_SYNONYM_CLUSTERS) {
    const hit = cluster.some((w) => (w === "ok" ? /\bok\b/u.test(norm) : norm.includes(w)));
    if (hit) {
      moodKeys.add(`@mood:${cluster[0]}`);
    }
  }

  const exactTerms = new Set<string>();
  const bigrams = new Set<string>();
  const parts = norm.match(/[a-z0-9]+|\p{Script=Han}+/gu) ?? [];
  for (const part of parts) {
    if (part.length <= 24) {
      exactTerms.add(part);
    }
    if (/\p{Script=Han}/u.test(part) && part.length >= 2) {
      for (let i = 0; i < part.length - 1; i++) {
        bigrams.add(part.slice(i, i + 2));
      }
    }
  }

  return {
    exactTerms: [...exactTerms].slice(0, 32),
    moodKeys: [...moodKeys],
    bigrams: [...bigrams].slice(0, 48),
  };
}

/**
 * 判断某张表情包是否允许在目标会话 (`scopeKey`) 中被检索或发送：
 * - `enabled === 0`（已停用）一律不可用；
 * - `source_scope === 'global'`（或旧库未填默认全局）在所有允许会话可用；
 * - `source_scope === 'group:<gid>'`（群聊自动收集）严格锁定仅在原收集群可用，绝不跨群或流入私聊！
 */
export function isStickerAllowedInScope(sticker: StickerRow, scopeKey?: string): boolean {
  if (sticker.enabled === 0) return false;
  const srcScope = (sticker.source_scope || "global").trim();
  if (srcScope === "global") return true;
  if (!scopeKey) return false;
  return srcScope === scopeKey;
}

export interface RankedStickerCandidate {
  sticker: StickerRow;
  score: number;
}

export function rankStickersForQuery(
  allStickers: readonly StickerRow[],
  query: string,
  opts: {
    allowNsfw: boolean;
    scopeKey?: string;
    includeAllScopes?: boolean;
    recentMd5s?: readonly string[];
    limit?: number;
  },
): RankedStickerCandidate[] {
  const limit = Math.max(1, Math.floor(opts.limit ?? 8));
  const recentSet = new Set((opts.recentMd5s ?? []).map((m) => m.toLowerCase()));

  const eligible = allStickers.filter((s) => {
    if (!opts.allowNsfw && s.is_nsfw !== 0) return false;
    if (opts.includeAllScopes) return s.enabled !== 0;
    return isStickerAllowedInScope(s, opts.scopeKey);
  });

  if (eligible.length === 0) return [];

  const qTokens = extractStickerTokens(query);
  const hasQuery =
    qTokens.exactTerms.length > 0 || qTokens.moodKeys.length > 0 || qTokens.bigrams.length > 0;

  if (!hasQuery) {
    // 无关键词随机抽选：依然遵循防连发重复降权与收藏加权
    return eligible
      .map((s) => {
        const favBoost = s.is_favorite ? 1.8 : 1.0;
        const scopeBoost = opts.scopeKey && s.source_scope === opts.scopeKey ? 1.25 : 1.0;
        const repeatPenalty = recentSet.has(s.md5.toLowerCase()) ? 0.1 : 1.0;
        const jitter = 0.85 + Math.random() * 0.3;
        return { sticker: s, score: favBoost * scopeBoost * repeatPenalty * jitter };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  const scored: RankedStickerCandidate[] = [];
  for (const s of eligible) {
    const hayRaw = `${s.emotion_tags} ${s.content_tags}`;
    const hayLower = hayRaw.normalize("NFKC").toLowerCase();
    const sTokens = extractStickerTokens(hayRaw);
    const sMoodSet = new Set(sTokens.moodKeys);

    let rawMatchScore = 0;
    for (const term of qTokens.exactTerms) {
      if (hayLower.includes(term)) {
        rawMatchScore += term.length >= 2 ? 4 : 2;
      }
    }
    for (const mk of qTokens.moodKeys) {
      if (sMoodSet.has(mk)) {
        rawMatchScore += 3.5;
      }
    }
    for (const bg of qTokens.bigrams) {
      if (hayLower.includes(bg)) {
        rawMatchScore += 1.5;
      }
    }

    if (rawMatchScore <= 0) continue;

    const hotBoost = 1 + Math.min(10, Math.max(0, s.use_count)) * 0.05;
    const favBoost = s.is_favorite ? 1.85 : 1.0;
    const scopeBoost = opts.scopeKey && s.source_scope === opts.scopeKey ? 1.25 : 1.0;
    const repeatPenalty = recentSet.has(s.md5.toLowerCase()) ? 0.1 : 1.0;

    scored.push({
      sticker: s,
      score: rawMatchScore * hotBoost * favBoost * scopeBoost * repeatPenalty,
    });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      (b.sticker.is_favorite ?? 0) - (a.sticker.is_favorite ?? 0) ||
      b.sticker.use_count - a.sticker.use_count,
  );
  return scored.slice(0, limit);
}

/**
 * 在前 4 名高分候选中按得分加权随机抽选一张，兼顾精准度与表达多样性。
 */
export function pickWeightedStickerCandidate(candidates: readonly RankedStickerCandidate[]): StickerRow | undefined {
  if (candidates.length === 0) return undefined;
  const top = candidates.slice(0, 4);
  if (top.length === 1) return top[0]!.sticker;
  const totalWeight = top.reduce((acc, c) => acc + Math.max(0.01, c.score), 0);
  let roll = Math.random() * totalWeight;
  for (const c of top) {
    roll -= Math.max(0.01, c.score);
    if (roll <= 0) return c.sticker;
  }
  return top[0]!.sticker;
}

/**
 * 汇总当前会话（`global` + 本群专属 `group:<gid>`）实际可用的高频表情包情绪标签列表：
 * 供唤醒快照与选图反馈动态透出真实库存情绪词，消除主模型盲猜空词。
 */
export function summarizeAvailableStickerMoods(
  allStickers: readonly StickerRow[],
  opts: {
    allowNsfw: boolean;
    scopeKey?: string;
    limit?: number;
  },
): string[] {
  const limit = Math.min(20, Math.max(1, Math.floor(opts.limit ?? 12)));
  const scores = new Map<string, { label: string; score: number }>();

  for (const s of allStickers) {
    if (!opts.allowNsfw && s.is_nsfw !== 0) continue;
    if (!isStickerAllowedInScope(s, opts.scopeKey)) continue;

    const weight =
      1 +
      (s.is_favorite ? 0.65 : 0) +
      (opts.scopeKey && s.source_scope === opts.scopeKey ? 0.35 : 0) +
      Math.min(6, Math.max(0, s.use_count)) * 0.08;

    const rawParts = String(s.emotion_tags ?? "")
      .split(/[,，、/·;；|\s]+/u)
      .map((t) => t.trim())
      .filter((t) => t.length >= 1 && [...t].length <= 8 && !NON_STICKER_PRIVACY_TAG_RE.test(t));

    const seenInSticker = new Set<string>();
    for (const tag of rawParts) {
      const key = tag.normalize("NFKC").toLowerCase();
      if (!key || seenInSticker.has(key)) continue;
      seenInSticker.add(key);
      const prev = scores.get(key);
      if (prev) {
        prev.score += weight;
      } else {
        scores.set(key, { label: tag, score: weight });
      }
    }
  }

  return [...scores.values()]
    .sort((a, b) => b.score - a.score || a.label.localeCompare(b.label, "zh-CN"))
    .slice(0, limit)
    .map((x) => x.label);
}
