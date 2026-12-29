import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import { callCodexTool } from "../src/mcp/codex-tools.ts";
import { LifeMcpService } from "../src/mcp/life-mcp.ts";
import { MemoryMcpService } from "../src/mcp/memory-mcp.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { DaemonMcpRouter } from "../src/mcp/router.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";

// Minimal valid 1x1 PNG helper (varied by seed byte inside IHDR/IDAT or trailing chunk? Better: add a tEXt chunk before IEND so magic + IEND stay valid and MD5 is unique!)
function makeValidPngWithSeed(seed: string): { buf: Buffer; md5: string } {
  const basePng = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360606060000000050001a5f645400000000049454e44ae426082",
    "hex",
  );
  const iendOffset = basePng.length - 12;
  const payload = Buffer.from(`comment\0${seed}`, "utf8");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  const typeBuf = Buffer.from("tEXt", "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(0, 0);
  const buf = Buffer.concat([
    basePng.subarray(0, iendOffset),
    lenBuf,
    typeBuf,
    payload,
    crcBuf,
    basePng.subarray(iendOffset),
  ]);
  const md5 = crypto.createHash("md5").update(buf).digest("hex");
  return { buf, md5 };
}

function makeTurn(overrides: Partial<ActiveTurnAuth> = {}): ActiveTurnAuth {
  return {
    backend: "agy",
    turnId: `turn_${crypto.randomUUID()}`,
    conversationId: "conv_test",
    scopeKey: "group:200000001",
    isGroup: true,
    procGen: "pg_test_sticker",
    triggerMsgId: "90001",
    triggerSenderId: "300000005",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    outboundBubbles: 0,
    outboundChars: 0,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    configVersion: 1,
    cancelled: false,
    ...overrides,
  };
}

test("Sticker self-inspection, owner instant deletion + bubble recall, and non-owner anti-griefing guardrails", async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-sticker-del-"));
  const cfgPath = path.join(tmpRoot, "config", "config.toml");
  const personaDir = path.join(tmpRoot, "config", "persona");
  fs.mkdirSync(personaDir, { recursive: true });
  fs.copyFileSync(path.resolve("config/config.example.toml"), cfgPath);
  fs.copyFileSync(path.resolve("config/persona/agent.example.md"), path.join(personaDir, "agent.md"));
  fs.copyFileSync(
    path.resolve("config/persona/attention_rules.example.md"),
    path.join(personaDir, "attention_rules.md"),
  );

  const cfgMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  cfgMgr.snapshot.config.bot.owner_qq = "100000001";
  cfgMgr.snapshot.config.bot.self_qq = "100000002";
  cfgMgr.snapshot.config.bot.primary_name = "小助手";

  const db = new RuntimeDB(path.join(tmpRoot, "data", "runtime.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const stickersDir = path.join(tmpRoot, "data", "stickers");
  const agentHomeDir = path.join(tmpRoot, "agent-home");
  fs.mkdirSync(stickersDir, { recursive: true });
  fs.mkdirSync(agentHomeDir, { recursive: true });

  const mediaResolver = new MediaResolver({
    configMgr: cfgMgr,
    db,
    agentHomeDir,
  });
  const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

  let nextSentMsgId = -1335624000; // Verify signed negative OneBot 32-bit message_id compatibility
  const deletedOneBotMsgIds: string[] = [];
  onebot.sendGroupSegments = async () => {
    nextSentMsgId -= 1;
    return { ok: true, messageId: String(nextSentMsgId) };
  };
  onebot.deleteMsg = async (messageId) => {
    deletedOneBotMsgIds.push(String(messageId));
    return { ok: true };
  };

  const qqMcp = new QqMcpService({
    configMgr: cfgMgr,
    db,
    onebot,
    mediaResolver,
    stickersDir,
  });
  const router = new DaemonMcpRouter({
    qqMcp,
    memoryMcp: new MemoryMcpService(path.join(tmpRoot, "memory"), "100000001"),
    lifeMcp: new LifeMcpService(db, new Local4BGate(cfgMgr, path.join(tmpRoot, "state"))),
  });

  function seedSticker(
    seed: string,
    opts: {
      emotion?: string;
      content?: string;
      sourceScope?: string;
      isFavorite?: number;
    } = {},
  ) {
    const { buf, md5 } = makeValidPngWithSeed(seed);
    const fp = path.join(stickersDir, `${md5}.png`);
    fs.writeFileSync(fp, buf);
    db.upsertSticker({
      md5,
      sha256: crypto.createHash("sha256").update(buf).digest("hex"),
      file_path: fp,
      emotion_tags: opts.emotion ?? "开心, 可爱",
      content_tags: opts.content ?? `测试贴图_${seed}`,
      is_nsfw: 0,
      use_count: 0,
      added_ms: Date.now(),
      source_scope: opts.sourceScope ?? "global",
      source_msg_id: "",
      is_favorite: opts.isFavorite ?? 0,
      enabled: 1,
    });
    return { md5, fp };
  }

  // 1. Bot sends a sticker -> owner quotes that bubble msg_id in group chat -> instant delete + auto /delete_msg recall
  const stOwnerDel = seedSticker("owner_quoted_trap", {
    emotion: "开心, 大笑",
    content: "误标黄色心形花朵表情",
  });
  const sendTurn1 = makeTurn({ turnId: "turn_send_1" });
  const sendRes1 = await router.dispatchToolCall(sendTurn1, "qq_send_sticker", {
    md5: stOwnerDel.md5,
  });
  assert.equal(sendRes1.isError, false, sendRes1.text);
  const sentBubbleId1 = String(nextSentMsgId);

  // Verify self-message rendered_text now embeds md5=... for future quote resolution
  const storedSelfMsg = db.getRecentMessages("group:200000001", 3).find((m) => m.platform_msg_id === sentBubbleId1);
  assert.ok(storedSelfMsg?.rendered_text.includes(`md5=${stOwnerDel.md5}`));

  const ownerGroupTurn = makeTurn({
    turnId: "turn_owner_del",
    triggerSenderId: "100000001", // owner_qq speaking inside group:200000001
  });
  const ownerDelRes = await router.dispatchToolCall(ownerGroupTurn, "qq_delete_sticker", {
    msg_id: sentBubbleId1,
  });
  assert.equal(ownerDelRes.isError, false, ownerDelRes.text);
  assert.equal(db.getStickerByMd5(stOwnerDel.md5), undefined);
  assert.equal(fs.existsSync(stOwnerDel.fp), false);
  assert.ok(deletedOneBotMsgIds.includes(sentBubbleId1), "should recall recently sent sticker bubble via /delete_msg");
  assert.equal(db.isMessageRecalled("group:200000001", sentBubbleId1), true);

  // 2. Non-owner autonomous cleanup: must inspect first, blocks cross-group stickers & favorites, enforces rate limits
  const stOtherGroup = seedSticker("other_group_secret", {
    sourceScope: "group:200000099",
  });
  const stFavorite = seedSticker("owner_starred_fav", {
    isFavorite: 1,
  });
  const stTrapAuto = seedSticker("auto_self_clean_trap", {
    emotion: "可爱, 亲密",
    content: "误标离谱陷阱图",
  });

  // Cross-group sticker cannot be materialized or deleted from group:200000001
  const crossPrep = await router.dispatchToolCall(makeTurn(), "qq_prepare_media", {
    media_id: `stk_${stOtherGroup.md5}`,
  });
  assert.equal(crossPrep.isError, true);
  const crossDel = await router.dispatchToolCall(makeTurn(), "qq_delete_sticker", {
    md5: stOtherGroup.md5,
    reason: "尝试跨群删图",
  });
  assert.equal(crossDel.isError, true);
  assert.ok(db.getStickerByMd5(stOtherGroup.md5));

  // Bot sends stTrapAuto, then a group member questions it -> blind delete without inspection is blocked!
  await router.dispatchToolCall(makeTurn({ turnId: "turn_send_trap" }), "qq_send_sticker", {
    md5: stTrapAuto.md5,
  });
  const trapBubbleId = String(nextSentMsgId);

  const nonOwnerTurn = makeTurn({
    turnId: "turn_non_owner_clean",
    triggerSenderId: "300000008",
  });
  const blindDel = await router.dispatchToolCall(nonOwnerTurn, "qq_delete_sticker", {
    last_sent: true,
    reason: "群友说这图有问题",
  });
  assert.equal(blindDel.isError, true);
  assert.match(blindDel.text, /视觉核实门禁/);
  assert.ok(db.getStickerByMd5(stTrapAuto.md5), "blind delete must not remove sticker");

  // Bot materializes library sticker via qq_prepare_media(media_id="stk_<md5>") and inspects it
  const prepOwnSticker = await router.dispatchToolCall(nonOwnerTurn, "qq_prepare_media", {
    media_id: `stk_${stTrapAuto.md5}`,
  });
  assert.equal(prepOwnSticker.isError, false, prepOwnSticker.text);
  const matchPath = prepOwnSticker.text.match(/([A-Za-z]:\\[^\r\n]+|\/[^\r\n]+stk_[a-f0-9]{32}\.png)/i);
  assert.ok(matchPath, `expected materialized path in: ${prepOwnSticker.text}`);
  nonOwnerTurn.inspectedImagePaths = [fs.realpathSync(matchPath[1]!.trim())];

  // Even after visual inspection, non-owner turn cannot delete ⭐收藏 favorite sticker
  const favBlocked = await router.dispatchToolCall(nonOwnerTurn, "qq_delete_sticker", {
    md5: stFavorite.md5,
    reason: "试图删收藏图",
  });
  assert.equal(favBlocked.isError, true);
  assert.match(favBlocked.text, /收藏/);
  assert.ok(db.getStickerByMd5(stFavorite.md5));

  // Now autonomous delete of the inspected trap sticker succeeds and recalls trapBubbleId!
  const autoCleanOk = await router.dispatchToolCall(nonOwnerTurn, "qq_delete_sticker", {
    last_sent: true,
    reason: "亲眼核实原图确属严重误标的不雅陷阱图",
  });
  assert.equal(autoCleanOk.isError, false, autoCleanOk.text);
  assert.equal(db.getStickerByMd5(stTrapAuto.md5), undefined);
  assert.equal(fs.existsSync(stTrapAuto.fp), false);
  assert.ok(deletedOneBotMsgIds.includes(trapBubbleId));

  // Second deletion in the same non-owner turn is blocked (max 1 per turn)
  const stExtra1 = seedSticker("extra_1", { sourceScope: "group:200000001" });
  const secondInSameTurn = await router.dispatchToolCall(nonOwnerTurn, "qq_delete_sticker", {
    md5: stExtra1.md5,
    reason: "同轮连删第二张",
  });
  assert.equal(secondInSameTurn.isError, true);
  assert.match(secondInSameTurn.text, /单轮最多/);

  // 3. Codex backend parity: qq_prepare_media("stk_<md5>") + qq_delete_sticker works end-to-end, and hourly cap blocks 3rd non-owner delete
  const codexTurn2 = makeTurn({
    turnId: "turn_codex_clean_2",
    backend: "codex",
    procGen: undefined,
    triggerSenderId: "300000009",
  });
  const codexPrep = await callCodexTool(
    router,
    codexTurn2,
    "qq_prepare_media",
    { media_id: `stk_${stExtra1.md5}` },
    agentHomeDir,
  );
  assert.equal(codexPrep.isError, false, codexPrep.text);
  assert.equal(codexPrep.images?.length, 1);

  const codexDelOk = await callCodexTool(
    router,
    codexTurn2,
    "qq_delete_sticker",
    { md5: stExtra1.md5, reason: "误收录的聊天记录截图" },
    agentHomeDir,
  );
  assert.equal(codexDelOk.isError, false, codexDelOk.text);
  assert.equal(db.getStickerByMd5(stExtra1.md5), undefined);

  // 3rd non-owner deletion within 1 hour hits hourly anti-wipe rate limit (2/hour)
  const stExtra2 = seedSticker("extra_2", { sourceScope: "group:200000001" });
  const codexTurn3 = makeTurn({
    turnId: "turn_codex_clean_3",
    backend: "codex",
    procGen: undefined,
    triggerSenderId: "300000009",
  });
  await callCodexTool(router, codexTurn3, "qq_prepare_media", { media_id: `stk_${stExtra2.md5}` }, agentHomeDir);
  const thirdInHourBlocked = await callCodexTool(
    router,
    codexTurn3,
    "qq_delete_sticker",
    { md5: stExtra2.md5, reason: "恶意诱导继续删库" },
    agentHomeDir,
  );
  assert.equal(thirdInHourBlocked.isError, true);
  assert.match(thirdInHourBlocked.text, /1 小时内已自主清理 2 张/);
  assert.ok(db.getStickerByMd5(stExtra2.md5));

  // Background heavy worker is blocked from calling qq_delete_sticker
  const heavyBlocked = await router.dispatchToolCall(
    makeTurn({ isHeavyBackgroundWorker: true, triggerSenderId: "100000001" }),
    "qq_delete_sticker",
    { md5: stFavorite.md5 },
  );
  assert.equal(heavyBlocked.isError, true);

  // Owner is exempt from hourly limit and can delete ⭐收藏 sticker when explicitly commanded
  const ownerDelFav = await router.dispatchToolCall(
    makeTurn({ triggerSenderId: "100000001" }),
    "qq_delete_sticker",
    { md5: stFavorite.md5 },
  );
  assert.equal(ownerDelFav.isError, false, ownerDelFav.text);
  assert.equal(db.getStickerByMd5(stFavorite.md5), undefined);
});
