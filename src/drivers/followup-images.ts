import { createHash } from "node:crypto";
import type { RuntimeDB, StoredMessage } from "../db.ts";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import { readScopedCodexImage } from "../mcp/codex-tools.ts";

// Keep only identifiers and fingerprints while a worker waits. Never stash
// the main turn's inline images or a model-provided file path in a job.
export interface ViewedImage {
  scopeKey: string;
  mediaId: string;
  digest: string;
}

export interface FollowupImages {
  msgId: string;
  senderId: string;
  scopeKey: string;
  pictures: (ViewedImage & { ownerMsgId: string })[];
}

const MAX_IMAGES = 2;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024;
const digest = (url: string) => createHash("sha256").update(url).digest("hex");

/** Called only with the actual output of a successful qq_prepare_media. */
export function rememberViewedImage(turn: ActiveTurnAuth, id: unknown, url: string): void {
  if (turn.backend !== "codex" || turn.cancelled || typeof id !== "string" || !id.trim()) return;
  const mediaId = id.trim();
  const viewed = turn.viewedImages ??= [];
  if (viewed.length >= 8 || viewed.some(image => image.mediaId === mediaId)) return;
  viewed.push({ scopeKey: turn.scopeKey, mediaId, digest: digest(url) });
}

function mediaOf(message: StoredMessage): string[] {
  try {
    const ids = JSON.parse(message.media_json);
    return Array.isArray(ids) && ids.every(id => typeof id === "string") ? ids : [];
  } catch { return []; }
}

/** Select after the task source has been chosen, before discarding the batch.
 * Only OneBot's structured reply and the stored attachments establish ownership. */
export function bindFollowupImages(db: RuntimeDB, turn: ActiveTurnAuth, msgId: string):
  Pick<ActiveTurnAuth, "viewedImages" | "followupImages"> {
  const empty = { viewedImages: undefined, followupImages: undefined };
  if (!turn.viewedImages?.length || turn.cancelled || turn.backend !== "codex") return empty;
  const { scopeKey, taskSources } = turn;
  const index = taskSources?.findIndex(s => s.msgId === msgId) ?? -1;
  const entry = taskSources?.[index];
  if (taskSources ? !entry : turn.triggerMsgId !== msgId) return empty;
  const senderId = entry?.senderId ?? turn.triggerSenderId;
  const source = db.getMessageByPlatformId(scopeKey, msgId);
  if (!source || source.is_bot || source.is_self || !senderId || source.sender_id !== senderId) return empty;
  const owners = [source];
  if (entry?.replyToMsgId) {
    const quoted = db.getMessageByPlatformId(scopeKey, entry.replyToMsgId);
    if (quoted) owners.push(quoted);
  } else if (index > 0 && !mediaOf(source).length) {
    // A user can post one picture then immediately ask about it in the same batch.
    const prev = taskSources![index - 1]!;
    if (prev.senderId === senderId && !prev.replyToMsgId) {
      const before = db.getMessageByPlatformId(scopeKey, prev.msgId);
      if (before && !before.is_bot && !before.is_self && before.sender_id === senderId &&
          before.id < source.id && !before.raw_text.trim() && mediaOf(before).length === 1) owners.push(before);
    }
  }
  const pictures: FollowupImages["pictures"] = [];
  for (const owner of owners) {
    const media = mediaOf(owner);
    for (const image of turn.viewedImages) {
      if (image.scopeKey !== scopeKey || !media.includes(image.mediaId)) continue;
      const item = db.getMediaItem(image.mediaId, scopeKey);
      if (item?.kind !== "image" && item?.kind !== "sticker") continue;
      if (item.kind === "sticker" && owner !== source && !entry?.replyToMsgId) continue;
      pictures.push({ ...image, ownerMsgId: owner.platform_msg_id });
    }
  }
  return { viewedImages: undefined, followupImages: { scopeKey, msgId, senderId, pictures } };
}

export function followupImageSources(turn: ActiveTurnAuth): string[] {
  return [...new Set(turn.followupImages?.pictures.map(ref => ref.ownerMsgId))];
}

export function followupImagesValid(db: RuntimeDB, turn: ActiveTurnAuth): boolean {
  const bound = turn.followupImages;
  if (!bound) return true;
  if (turn.backend !== "codex" || turn.cancelled || turn.scopeKey !== bound.scopeKey ||
      turn.triggerMsgId !== bound.msgId || turn.triggerSenderId !== bound.senderId) return false;
  const source = db.getMessageByPlatformId(bound.scopeKey, bound.msgId);
  if (!source || source.is_self || source.is_bot || source.sender_id !== bound.senderId) return false;
  return bound.pictures.every(ref => {
    const owner = db.getMessageByPlatformId(bound.scopeKey, ref.ownerMsgId);
    return ref.scopeKey === bound.scopeKey && !!owner && mediaOf(owner).includes(ref.mediaId);
  });
}

/** Resolve again immediately before the ephemeral model request. No network fetch. */
export function followupInput(db: RuntimeDB, home: string, origin: ActiveTurnAuth, prompt: string) {
  const input: ({ type: "text"; text: string } | { type: "image"; url: string })[] = [{ type: "text", text: prompt }];
  const bound = origin.followupImages;
  if (!bound) return input;
  if (!followupImagesValid(db, origin)) {
    origin.trace?.event("看图信息", "图片来源已撤回或不再有效，停止整理");
    throw new Error("分身原图来源已失效");
  }
  let remaining = MAX_TOTAL_BYTES;
  for (const ref of bound.pictures) {
    if (input.length - 1 >= MAX_IMAGES) break;
    const item = db.getMediaItem(ref.mediaId, origin.scopeKey);
    if (!item?.local_path || (item.kind !== "image" && item.kind !== "sticker")) continue;
    const image = readScopedCodexImage(home, origin.scopeKey, item.local_path);
    if (!image || image.bytes.length > remaining) continue;
    const url = "data:" + image.mime + ";base64," + image.bytes.toString("base64");
    if (digest(url) !== ref.digest) continue;
    input.push({ type: "image", url });
    remaining -= image.bytes.length;
  }
  const count = input.length - 1;
  input[0] = {type:"text", text: (count ? `本次随问题附上了 ${count} 张原图，仅依据可见内容核对。\n` :
    "本次没有可用原图，不得声称看过画面，不得只凭图片编号或占位符猜测内容。\n") + prompt};
  origin.trace?.event("看图信息", !bound.pictures.length ? "没有能与本条提问关联的已查看图片，未附图" :
    "回传整理附带 " + count + " 张原图" + (count < bound.pictures.length ? "，其余图片不可用、超限或未通过校验" : ""));
  return input;
}
