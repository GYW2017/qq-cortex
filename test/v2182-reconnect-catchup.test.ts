import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { AgentDriver, TurnExecutionResult } from "../src/drivers/types.ts";
import { HardGuard } from "../src/gate/hard-guard.ts";
import { Local4BGate } from "../src/gate/local-4b-gate.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { MediaResolver } from "../src/qq/media-resolver.ts";
import { OneBotClient } from "../src/qq/onebot-client.ts";
import { TurnQueue } from "../src/scheduler/turn-queue.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

function cleanupTmp(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  } catch {
    // ignore
  }
}

test("v2.18.2-1: Startup & WS reconnect 60s catch-up recovers missed @ / quoted image questions, backfills gap context, and enforces stale/peer-bot/recall/idempotency guards", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2182-catchup-"));
  const db = new RuntimeDB(path.join(tmp, "runtime.sqlite"));
  try {
    const cfgMgr = new ConfigManager(PROJECT_ROOT, { preferExample: true, skipAgentMirrorSync: true });
    cfgMgr.snapshot.config.gate.p1_merge_ms = 20;
    const cfg = cfgMgr.snapshot.config;
    const selfQq = cfg.bot.self_qq; // "100000002"
    const ownerQq = cfg.bot.owner_qq; // "100000001"
    const peerBotQq = cfg.gate.peer_bots[0]!; // "300000001"
    const activeGroup = "200000001";
    const blockedGroup = cfg.gate.blocked_groups[0]!; // "200000009"

    const agentHome = path.join(tmp, "agent-home");
    const memRoot = path.join(tmp, "memory");
    const stateDir = path.join(tmp, "state");
    const mediaResolver = new MediaResolver({ configMgr: cfgMgr, db, agentHomeDir: agentHome });
    const onebot = new OneBotClient({ configMgr: cfgMgr, db, mediaResolver });

    const nowSec = 1_798_616_000;
    const nowMs = nowSec * 1000;

    // Pre-mark msg "99004" as recalled so catch-up must skip it
    db.markMessageRecalled(`group:${activeGroup}`, "99004", nowMs - 5_000);

    onebot.callApi = (async (endpoint: string, payload: Record<string, unknown>) => {
      if (endpoint === "/get_group_list") {
        return {
          ok: true,
          data: [
            { group_id: Number(activeGroup), group_name: "测试活跃群" },
            { group_id: Number(blockedGroup), group_name: "黑名单群" },
          ],
        };
      }
      if (endpoint === "/get_group_msg_history") {
        const gid = String(payload.group_id ?? "");
        if (gid === blockedGroup) {
          throw new Error("Blocked group history must never be queried during catch-up");
        }
        if (gid === activeGroup) {
          return {
            ok: true,
            data: {
              messages: [
                // (a) Stale @ message (> 60s old, T - 95s) -> MUST NOT trigger
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99000,
                  time: nowSec - 95,
                  user_id: 300000088,
                  sender: { user_id: 300000088, nickname: "路人甲" },
                  message: [
                    { type: "at", data: { qq: selfQq } },
                    { type: "text", data: { text: " 95秒前的老消息不应被重放" } },
                  ],
                },
                // (b) Already answered @ message within 60s (T - 40s, followed by self reply at T - 35s) -> MUST NOT re-trigger
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99001,
                  time: nowSec - 40,
                  user_id: 300000088,
                  sender: { user_id: 300000088, nickname: "路人甲" },
                  message: [
                    { type: "at", data: { qq: selfQq } },
                    { type: "text", data: { text: " 刚才已经回过的问题" } },
                  ],
                },
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99002,
                  time: nowSec - 35,
                  user_id: Number(selfQq),
                  sender: { user_id: Number(selfQq), nickname: cfg.bot.primary_name },
                  message: [
                    { type: "reply", data: { id: "99001" } },
                    { type: "text", data: { text: "重启前已经答完啦" } },
                  ],
                },
                // (c) Peer-bot @ message during offline gap (T - 15s) -> backfill as context only, MUST NOT wake
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99003,
                  time: nowSec - 15,
                  user_id: Number(peerBotQq),
                  sender: { user_id: Number(peerBotQq), nickname: "隔壁机器人" },
                  message: [
                    { type: "at", data: { qq: selfQq } },
                    { type: "text", data: { text: " 同群Bot呼叫不该在重连时唤醒" } },
                  ],
                },
                // (d) Recalled @ message during offline gap (T - 10s) -> MUST NOT wake
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99004,
                  time: nowSec - 10,
                  user_id: 300000077,
                  sender: { user_id: 300000077, nickname: "撤回群友" },
                  message: [
                    { type: "at", data: { qq: selfQq } },
                    { type: "text", data: { text: " 这条已经被撤回了" } },
                  ],
                },
                // (e) Un-@ image posted 8s before reconnect (T - 8s) -> silently backfilled with img_xxx
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99005,
                  time: nowSec - 8,
                  user_id: 300000066,
                  sender: { user_id: 300000066, nickname: "发图群友" },
                  message: [
                    {
                      type: "image",
                      data: {
                        file: "gap_pic.png",
                        url: "https://multimedia.nt.qq.com.cn/download?fileid=demo_gap_pic",
                      },
                    },
                  ],
                },
                // (f) Owner @ quoting image 99005 just 2s before WS reconnect (T - 2s) -> MUST RECOVER & WAKE with img_xxx quote!
                {
                  post_type: "message",
                  message_type: "group",
                  group_id: Number(activeGroup),
                  message_id: 99006,
                  time: nowSec - 2,
                  user_id: Number(ownerQq),
                  sender: { user_id: Number(ownerQq), nickname: "Owner" },
                  message: [
                    { type: "reply", data: { id: "99005" } },
                    { type: "at", data: { qq: selfQq } },
                    { type: "text", data: { text: " 这张图在说什么？" } },
                  ],
                },
              ],
            },
          };
        }
      }
      if (endpoint === "/get_friend_msg_history") {
        return {
          ok: true,
          data: {
            messages: [
              // Missed owner private DM 4s before reconnect
              {
                post_type: "message",
                message_type: "private",
                message_id: 88001,
                time: nowSec - 4,
                user_id: Number(ownerQq),
                sender: { user_id: Number(ownerQq), nickname: "Owner" },
                message: [{ type: "text", data: { text: "在吗，刚才私聊你了" } }],
              },
            ],
          },
        };
      }
      return { ok: false, error: `unhandled endpoint ${endpoint}` };
    }) as typeof onebot.callApi;

    const executedTurns: Array<{ scopeKey: string; prompt: string; triggerMsgId: string }> = [];
    const mockDriver: AgentDriver = {
      backend: "agy",
      targetChatModel: "gemini-4-neon-high",
      async executeTurn(
        scopeKey: string,
        promptText: string,
        turnAuth: ActiveTurnAuth,
      ): Promise<TurnExecutionResult> {
        executedTurns.push({
          scopeKey,
          prompt: promptText,
          triggerMsgId: turnAuth.triggerMsgId,
        });
        return {
          conversationId: `conv_${scopeKey}`,
          monologueText: "ok",
          lastStepContextTokens: 600,
          cumulativeInputTokens: 600,
          durationMs: 8,
          timedOut: false,
        };
      },
      async runOneShotJson<T>(): Promise<T> {
        throw new Error("unused");
      },
      async invalidateScopeConversation(): Promise<void> {},
      getCurrentQuota: () => null,
      async pollQuota() {
        return null;
      },
      onConfigOrPersonaUpdated() {},
      async shutdown() {},
    };

    const turnQueue = new TurnQueue({
      configMgr: cfgMgr,
      db,
      driver: mockDriver,
      hardGuard: new HardGuard(),
      gate4b: new Local4BGate(cfgMgr, stateDir, memRoot),
      memoryRoot: memRoot,
    });
    onebot.on("inboundMessage", (m) => turnQueue.handleInbound(m));

    // 1. Run 60s reconnect catch-up
    const res1 = await onebot.catchUpMissedRecentDirectMessages({ nowMs });
    assert.equal(res1.recoveredDirect, 2);
    assert.deepEqual(res1.recoveredScopes.sort(), [`group:${activeGroup}`, `private:${ownerQq}`].sort());

    for (let i = 0; i < 60 && executedTurns.length < 2; i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(executedTurns.length, 2);

    const groupTurn = executedTurns.find((t) => t.scopeKey === `group:${activeGroup}`)!;
    assert.ok(groupTurn);
    assert.equal(groupTurn.triggerMsgId, "99006");
    // Must contain both the question AND the resolved img_xxx reference from backfilled gap message 99005!
    assert.match(groupTurn.prompt, /这张图在说什么/);
    assert.match(groupTurn.prompt, /img_[a-zA-Z0-9_-]+/);

    const privTurn = executedTurns.find((t) => t.scopeKey === `private:${ownerQq}`)!;
    assert.ok(privTurn);
    assert.equal(privTurn.triggerMsgId, "88001");
    assert.match(privTurn.prompt, /刚才私聊你了/);

    // 2. Re-running catch-up immediately after is 100% idempotent (0 duplicate triggers)
    const res2 = await onebot.catchUpMissedRecentDirectMessages({ nowMs: nowMs + 2_000 });
    assert.equal(res2.recoveredDirect, 0);
    assert.equal(res2.backfilledContext, 0);

    turnQueue.stop();
  } finally {
    db.close();
    cleanupTmp(tmp);
  }
});
