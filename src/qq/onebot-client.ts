import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import WebSocket from "ws";
import type { ConfigManager } from "../config.ts";
import type { RuntimeDB } from "../db.ts";
import { normalizeCardTargetUrl, stripTrackingUrlParams } from "./card-inspector.ts";
import {
  classifyGroupFileMediaKind,
  formatHumanBytes,
  sanitizeSafeFileName,
  type MediaResolver,
} from "./media-resolver.ts";

export interface OneBotSegment {
  type: string;
  data: Record<string, unknown>;
}

export interface OneBotForwardNode {
  type: "node";
  data: {
    user_id: number;
    nickname: string;
    content: OneBotSegment[];
  };
}

export interface ForwardCardPreviewMeta {
  source?: string;
  summary?: string;
  prompt?: string;
  news?: Array<{ text: string }>;
}

export interface ParsedInboundMessage {
  scopeKey: string;
  isGroup: boolean;
  groupId: string;
  platformMsgId: string;
  senderId: string;
  senderName: string;
  /** 仅包含发言人本人外层敲击的纯文本（严格剥离引用原文、合并转发、分享卡片与 CQ 码，防他人嵌套文本误触发唤醒或指令） */
  authorText?: string;
  rawText: string;
  renderedText: string;
  mentionsSelf: boolean;
  mentionedUserIds: string[];
  replyToMsgId: string;
  replyToSenderId: string;
  mediaIds: string[];
  tsMs: number;
}

/**
 * 提取仅属于当前发言人本人的纯文本：
 * 剥离 CQ 码及内联的引用头、合并转发、分享卡片与媒体占位块，确保转发/卡片标题中的机器人名字或暗号不会伪装成本人呼叫。
 */
export function extractCleanAuthorText(raw: unknown): string {
  let s = String(raw ?? "");
  if (!s) return "";
  s = s.replace(/\[CQ:[^\]]*\]/gi, " ");
  s = s.replace(
    /\[(?:引用[^(\]\n]*?|回复[^(\]\n]*?)\(msg_id=[^)\s"]+\)(?::\s*"(?:(?!"\]).)*")?\]/g,
    " ",
  );
  s = s.replace(/\[引用消息已撤回\]/g, " ");
  s = s.replace(/\[(?:合并转发|嵌套转发|分享卡片)[\s\S]*?\]$/g, (m) =>
    m.startsWith("[合并转发") || m.startsWith("[嵌套转发") || m.startsWith("[分享卡片") ? " " : m,
  );
  s = s.replace(
    /\[(?:分享卡片|合并转发|嵌套转发|图片|表情包|短视频|语音|群文件|私聊文件)(?:[:(][^\]]*)?\]/g,
    " ",
  );
  return s.replace(/\s+/g, " ").trim();
}

export interface RecallNoticeEvent {
  scopeKey: string;
  isGroup: boolean;
  groupId: string;
  platformMsgId: string;
  userId: string;
  operatorId: string;
}

export interface SocialRequestEvent {
  kind: "friend" | "group_invite";
  subType: string;
  flag: string;
  userId: string;
  groupId: string;
  comment: string;
  tsMs: number;
}

const SIGNED_ATTACHMENT_PARAM_RE = /[?&](?:amp;)?(?:rkey|auth_token|access_token|skey|p_skey|filekey)=/i;

/**
 * 清洗入站聊天文本与合并转发记录中夹带的腾讯 CDN 临时鉴权长链（如 multimedia.nt.qq.com.cn/download?...&rkey=...）：
 * 既大幅节省无意义的长 URL Token，又防止模型在复述转发内容时将带临时签名的内链原样发回公群。普通公开网页链接保持原样不动。
 */
export function stripSignedAttachmentUrls(input: string): string {
  if (!input) return input;
  return input
    .replace(/https?:\/\/[^\s<>"')\]]+/gi, (url) =>
      SIGNED_ATTACHMENT_PARAM_RE.test(url) ? "〔签名附件链接已脱敏〕" : url,
    )
    .replace(/\b(?:rkey|auth_token|access_token|skey|p_skey)=[^\s&<>"')\]]+/gi, "〔临时签名已移除〕");
}

export function sanitizeSocialComment(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\[CQ:[^\]]*\]/gi, "")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/[<>]/g, "")
    .trim()
    .slice(0, 120);
}

export function extractUrlFromJsonCardData(rawData: string): string {
  try {
    const obj = JSON.parse(rawData) as Record<string, unknown>;
    const meta = (obj.meta ?? {}) as Record<string, Record<string, unknown>>;
    const detail = meta.detail_1 ?? meta.detail ?? meta.news ?? meta.music ?? meta.video ?? {};
    const rawUrl = String(
      detail.qqdocurl ?? detail.jumpUrl ?? detail.url ?? obj.qqdocurl ?? obj.jumpUrl ?? "",
    )
      .replace(/\\\//g, "/")
      .trim();
    if (!rawUrl) return "";
    if (!rawUrl.startsWith("http") && /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(rawUrl)) {
      return stripTrackingUrlParams(`https://${rawUrl}`);
    }
    return normalizeCardTargetUrl(rawUrl);
  } catch {
    return "";
  }
}

export function parseJsonCardSummary(rawData: string): string {
  try {
    const obj = JSON.parse(rawData) as Record<string, unknown>;
    const prompt = typeof obj.prompt === "string" ? obj.prompt.replace(/\\\//g, "/").trim() : "";
    const meta = (obj.meta ?? {}) as Record<string, Record<string, unknown>>;
    const detail = meta.detail_1 ?? meta.detail ?? meta.news ?? meta.music ?? meta.video ?? {};
    const title = String(detail.title ?? "").replace(/\\\//g, "/").trim();
    const desc = String(detail.desc ?? detail.preview ?? "").replace(/\\\//g, "/").trim();
    const rawUrl = String(detail.qqdocurl ?? detail.jumpUrl ?? detail.url ?? "")
      .replace(/\\\//g, "/")
      .trim();
    const rawCleanUrl =
      rawUrl && !rawUrl.startsWith("http") && /^[a-z0-9.-]+\.[a-z]{2,}\//i.test(rawUrl)
        ? `https://${rawUrl}`
        : rawUrl;
    const cleanUrl = rawCleanUrl ? stripTrackingUrlParams(rawCleanUrl) : "";
    const head = prompt || title;
    const extraTitle = title && title !== head && !head.includes(title) ? `[${title}]` : "";
    const extraDesc = desc && desc !== head && !head.includes(desc) ? desc : "";
    const parts = [
      [extraTitle, head].filter(Boolean).join(" "),
      extraDesc,
      cleanUrl ? `(${cleanUrl.slice(0, 160)})` : "",
    ].filter(Boolean);
    return parts.length > 0 ? `[分享卡片: ${parts.join(" - ").slice(0, 260)}]` : "[分享卡片]";
  } catch {
    return "[分享卡片]";
  }
}

/**
 * 清洗群名片/昵称以防利用换行或方括号伪造上下文行（如伪造 `[主人]` / `[你自己]` 标签或新消息头）。
 */
export function sanitizeSenderDisplayName(raw: unknown, fallback = "用户"): string {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\[/g, "［")
    .replace(/\]/g, "］")
    .replace(/\s+/g, " ")
    .trim();
  const safe = cleaned || String(fallback ?? "用户").trim() || "用户";
  return [...safe].slice(0, 48).join("");
}

function isAmbiguousTransportOrSilentDrop(errMsg: string | undefined): boolean {
  const msg = String(errMsg ?? "").toLowerCase();
  return (
    msg.includes("no message receipt") ||
    msg.includes("not confirmed") ||
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("aborted") ||
    msg.includes("econnreset") ||
    msg.includes("socket hang up")
  );
}

function unescapeCqEntities(raw: string): string {
  return raw
    .replace(/&#91;/g, "[")
    .replace(/&#93;/g, "]")
    .replace(/&#44;/g, ",")
    .replace(/&amp;/g, "&");
}

function extractRoamingPlainText(ev: Record<string, unknown>): string {
  if (Array.isArray(ev.message)) {
    return (ev.message as Array<{ type?: unknown; data?: Record<string, unknown> }>)
      .map((seg) => (seg?.type === "text" ? String(seg.data?.text ?? "") : ""))
      .join("")
      .replace(/\s+/g, " ")
      .trim();
  }
  const raw =
    typeof ev.message === "string"
      ? ev.message
      : typeof ev.raw_message === "string"
        ? ev.raw_message
        : "";
  if (!raw) return "";
  return unescapeCqEntities(raw.replace(/\[CQ:[^\]]+\]/g, ""))
    .replace(/\s+/g, " ")
    .trim();
}

export class OneBotClient extends EventEmitter {
  private readonly configMgr: ConfigManager;
  private readonly db: RuntimeDB;
  private readonly mediaResolver: MediaResolver;
  private ws: WebSocket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private heartbeatWatchdogTimer: NodeJS.Timeout | null = null;
  private lastWsActivityMs = 0;
  private reconnectAttempt = 0;
  private stopped = false;
  private wsConnected = false;
  private catchUpInFlight = false;

  constructor(opts: {
    configMgr: ConfigManager;
    db: RuntimeDB;
    mediaResolver: MediaResolver;
  }) {
    super();
    this.configMgr = opts.configMgr;
    this.db = opts.db;
    this.mediaResolver = opts.mediaResolver;
  }

  get isConnected(): boolean {
    return this.wsConnected;
  }

  start(): void {
    this.stopped = false;
    this.connectWs();
  }

  stop(): void {
    this.stopped = true;
    this.wsConnected = false;
    this.stopHeartbeatWatchdog();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private startHeartbeatWatchdog(ws: WebSocket): void {
    this.stopHeartbeatWatchdog();
    this.lastWsActivityMs = Date.now();
    this.heartbeatWatchdogTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws || !this.wsConnected) return;
      const idleMs = Date.now() - this.lastWsActivityMs;
      if (idleMs > 95_000) {
        this.emit("wsError", `OneBot WS heartbeat silent for ${Math.round(idleMs / 1000)}s; terminating half-open socket`);
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.ping();
      } catch {
        // ignore
      }
    }, 30_000);
    this.heartbeatWatchdogTimer.unref();
  }

  private stopHeartbeatWatchdog(): void {
    if (this.heartbeatWatchdogTimer) {
      clearInterval(this.heartbeatWatchdogTimer);
      this.heartbeatWatchdogTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delays = [1000, 2000, 5000, 10000];
    const delay = delays[Math.min(this.reconnectAttempt, delays.length - 1)]!;
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectWs();
    }, delay);
  }

  private connectWs(): void {
    if (this.stopped) return;
    const cfg = this.configMgr.snapshot.config;
    const token = this.configMgr.resolveSnowLumaToken();
    const headers: Record<string, string> = {};
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    const ws = new WebSocket(cfg.network.snowluma_ws, {
      headers,
      handshakeTimeout: 10_000,
    });
    this.ws = ws;

    ws.on("open", () => {
      this.wsConnected = true;
      this.reconnectAttempt = 0;
      this.startHeartbeatWatchdog(ws);
      this.emit("connected");
    });

    ws.on("pong", () => {
      this.lastWsActivityMs = Date.now();
    });

    ws.on("message", (raw) => {
      this.lastWsActivityMs = Date.now();
      const text = Buffer.isBuffer(raw) ? raw.toString("utf8") : String(raw);
      void this.handleRawEvent(text).catch((err) => {
        console.error(
          "[OneBot] Unhandled error in handleRawEvent:",
          err instanceof Error ? err.message : String(err),
        );
      });
    });

    ws.on("error", (err) => {
      this.emit("wsError", err instanceof Error ? err.message : String(err));
    });

    ws.on("close", () => {
      this.wsConnected = false;
      if (this.ws === ws) {
        this.stopHeartbeatWatchdog();
        this.ws = null;
      }
      this.emit("disconnected");
      this.scheduleReconnect();
    });
  }

  async callApi<T = Record<string, unknown>>(
    endpoint: string,
    payload: Record<string, unknown>,
    isOutboundAction = false,
    timeoutMs = 12_000,
  ): Promise<{ ok: boolean; data?: T; error?: string; definitiveReject?: boolean }> {
    const cfg = this.configMgr.snapshot.config;
    if (isOutboundAction && !cfg.network.outbound_enabled) {
      return {
        ok: false,
        definitiveReject: true,
        error: "全局发言总开关已关闭 (outbound_enabled=false)，出站请求已静默抑制",
      };
    }

    const token = this.configMgr.resolveSnowLumaToken();
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }

    try {
      const pathPart = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
      const resp = await fetch(`${cfg.network.snowluma_http}${pathPart}`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(Math.max(3_000, timeoutMs)),
      });
      if (!resp.ok) {
        return {
          ok: false,
          error: `SnowLuma HTTP ${resp.status}`,
          definitiveReject: resp.status >= 400 && resp.status < 500,
        };
      }
      const json = (await resp.json()) as {
        status?: string;
        retcode?: number;
        data?: T;
        message?: string;
        wording?: string;
      };
      if (json.status !== "ok") {
        const errMsg = json.wording || json.message || `retcode=${json.retcode ?? -1}`;
        return {
          ok: false,
          error: errMsg,
          definitiveReject: !isAmbiguousTransportOrSilentDrop(errMsg),
        };
      }
      return { ok: true, data: json.data };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        definitiveReject: false,
      };
    }
  }

  async sendGroupSegments(
    groupId: string,
    segments: OneBotSegment[],
  ): Promise<{ ok: boolean; messageId: string; error?: string; definitiveReject?: boolean }> {
    const res = await this.callApi<{ message_id?: number | string }>(
      "/send_group_msg",
      {
        group_id: Number(groupId),
        message: segments,
      },
      true,
    );
    return {
      ok: res.ok,
      messageId: String(res.data?.message_id ?? ""),
      error: res.error,
      definitiveReject: res.definitiveReject,
    };
  }

  async sendPrivateSegments(
    userId: string,
    segments: OneBotSegment[],
  ): Promise<{ ok: boolean; messageId: string; error?: string; definitiveReject?: boolean }> {
    const res = await this.callApi<{ message_id?: number | string }>(
      "/send_private_msg",
      {
        user_id: Number(userId),
        message: segments,
      },
      true,
    );
    return {
      ok: res.ok,
      messageId: String(res.data?.message_id ?? ""),
      error: res.error,
      definitiveReject: res.definitiveReject,
    };
  }

  /**
   * 撤回机器人自身已发出的消息（OneBot v11 `/delete_msg`）：
   * 兼容正负 32 位整型 `message_id`（NTQQ / SnowLuma / NapCat 常见有符号消息 ID）。
   */
  async deleteMsg(
    messageId: string | number,
  ): Promise<{ ok: boolean; error?: string; definitiveReject?: boolean }> {
    const cleanId = String(messageId ?? "").trim();
    if (!/^-?\d+$/.test(cleanId)) {
      return { ok: false, error: `无效的 OneBot message_id: ${cleanId}`, definitiveReject: true };
    }
    const numericId = Number(cleanId);
    if (!Number.isSafeInteger(numericId)) {
      return { ok: false, error: `超出安全整数范围的 message_id: ${cleanId}`, definitiveReject: true };
    }
    const res = await this.callApi<Record<string, unknown>>(
      "/delete_msg",
      { message_id: numericId },
      true,
      8_000,
    );
    return {
      ok: res.ok,
      error: res.error,
      definitiveReject: res.definitiveReject,
    };
  }

  async sendGroupForwardNodes(
    groupId: string,
    nodes: OneBotForwardNode[],
    meta?: ForwardCardPreviewMeta,
  ): Promise<{
    ok: boolean;
    messageId: string;
    forwardId: string;
    error?: string;
    definitiveReject?: boolean;
  }> {
    const res = await this.callApi<{
      message_id?: number | string;
      forward_id?: string;
      res_id?: string;
    }>(
      "/send_group_forward_msg",
      {
        group_id: Number(groupId),
        messages: nodes,
        ...(meta?.source ? { source: meta.source } : {}),
        ...(meta?.summary ? { summary: meta.summary } : {}),
        ...(meta?.prompt ? { prompt: meta.prompt } : {}),
        ...(meta?.news && meta.news.length > 0 ? { news: meta.news } : {}),
      },
      true,
      20_000,
    );
    return {
      ok: res.ok,
      messageId: String(res.data?.message_id ?? ""),
      forwardId: String(res.data?.forward_id ?? res.data?.res_id ?? ""),
      error: res.error,
      definitiveReject: res.definitiveReject,
    };
  }

  async sendPrivateForwardNodes(
    userId: string,
    nodes: OneBotForwardNode[],
    meta?: ForwardCardPreviewMeta,
  ): Promise<{
    ok: boolean;
    messageId: string;
    forwardId: string;
    error?: string;
    definitiveReject?: boolean;
  }> {
    const res = await this.callApi<{
      message_id?: number | string;
      forward_id?: string;
      res_id?: string;
    }>(
      "/send_private_forward_msg",
      {
        user_id: Number(userId),
        messages: nodes,
        ...(meta?.source ? { source: meta.source } : {}),
        ...(meta?.summary ? { summary: meta.summary } : {}),
        ...(meta?.prompt ? { prompt: meta.prompt } : {}),
        ...(meta?.news && meta.news.length > 0 ? { news: meta.news } : {}),
      },
      true,
      20_000,
    );
    return {
      ok: res.ok,
      messageId: String(res.data?.message_id ?? ""),
      forwardId: String(res.data?.forward_id ?? res.data?.res_id ?? ""),
      error: res.error,
      definitiveReject: res.definitiveReject,
    };
  }

  async uploadPrivateFile(opts: {
    userId: string;
    localPath: string;
    fileName: string;
  }): Promise<{ ok: boolean; fileId: string; error?: string; definitiveReject?: boolean }> {
    const uid = Number(opts.userId);
    if (!Number.isFinite(uid) || uid <= 0) {
      return { ok: false, fileId: "", error: "无效的私聊目标 QQ 号", definitiveReject: true };
    }
    let sizeBytes = 0;
    try {
      sizeBytes = fs.statSync(opts.localPath).size;
    } catch {
      sizeBytes = 0;
    }
    const dynamicTimeoutMs = Math.min(120_000, 15_000 + Math.ceil(sizeBytes / (1024 * 1024)) * 4_000);
    const safeName = sanitizeSafeFileName(opts.fileName, path.basename(opts.localPath) || "modified_file");
    const fileUri = pathToFileURL(opts.localPath).href;
    const res = await this.callApi<{ file_id?: string }>(
      "/upload_private_file",
      {
        user_id: uid,
        file: fileUri,
        name: safeName,
        upload_file: true,
      },
      true,
      dynamicTimeoutMs,
    );
    return {
      ok: res.ok,
      fileId: String(res.data?.file_id ?? ""),
      error: res.error,
      definitiveReject: res.definitiveReject,
    };
  }

  private groupNameCache: { fetchedAtMs: number; map: Map<string, string> } = {
    fetchedAtMs: 0,
    map: new Map(),
  };

  /** 只读拉取群名映射表（内存缓存 10 分钟，支持 forceRefresh 强制刷新；离线或测试未连 WS 时 0ms 降级返回已缓存表） */
  async getGroupNameMap(forceRefresh = false): Promise<Map<string, string>> {
    const now = Date.now();
    if (
      !forceRefresh &&
      now - this.groupNameCache.fetchedAtMs < 10 * 60_000 &&
      this.groupNameCache.map.size > 0
    ) {
      return this.groupNameCache.map;
    }
    if (!this.wsConnected && this.callApi === OneBotClient.prototype.callApi) {
      return this.groupNameCache.map;
    }
    const res = await this.callApi<Array<{ group_id?: number | string; group_name?: string }>>(
      "/get_group_list",
      forceRefresh ? { no_cache: true } : {},
      false,
    );
    if (res.ok && Array.isArray(res.data)) {
      const next = new Map<string, string>();
      for (const item of res.data) {
        const gid = String(item?.group_id ?? "").trim();
        const gname = String(item?.group_name ?? "").trim();
        if (gid && gname) {
          next.set(gid, gname);
        }
      }
      this.groupNameCache = { fetchedAtMs: now, map: next };
    }
    return this.groupNameCache.map;
  }

  private readonly groupMemberCache = new Map<
    string,
    { fetchedAtMs: number; members: Map<string, { card: string; nickname: string }> }
  >();
  private friendListCache: {
    fetchedAtMs: number;
    friends: Array<{ userId: string; nickname: string; remark: string }>;
  } = { fetchedAtMs: 0, friends: [] };

  /** 只读拉取当前账号好友列表（内存缓存 5 分钟，供主人私聊跨会话按昵称/备注查询历史） */
  async getFriendList(
    forceRefresh = false,
  ): Promise<Array<{ userId: string; nickname: string; remark: string }>> {
    const now = Date.now();
    if (
      !forceRefresh &&
      this.friendListCache.friends.length > 0 &&
      now - this.friendListCache.fetchedAtMs < 5 * 60_000
    ) {
      return this.friendListCache.friends;
    }
    if (!this.wsConnected && this.callApi === OneBotClient.prototype.callApi) {
      return this.friendListCache.friends;
    }
    const res = await this.callApi<
      Array<{ user_id?: number | string; nickname?: string; remark?: string }>
    >("/get_friend_list", {}, false);
    if (res.ok && Array.isArray(res.data)) {
      const friends: Array<{ userId: string; nickname: string; remark: string }> = [];
      for (const f of res.data) {
        const uid = String(f?.user_id ?? "").trim();
        if (!/^\d{4,20}$/.test(uid)) continue;
        friends.push({
          userId: uid,
          nickname: String(f?.nickname ?? "").trim(),
          remark: String(f?.remark ?? "").trim(),
        });
      }
      this.friendListCache = { fetchedAtMs: now, friends };
      return friends;
    }
    return this.friendListCache.friends;
  }

  /** 只读拉取指定群成员花名册（内存缓存 10 分钟，用于校验本群潜水族成员与昵称反查） */
  async getGroupMemberMap(
    groupId: string,
  ): Promise<Map<string, { card: string; nickname: string }>> {
    const gid = String(groupId ?? "").trim();
    if (!/^\d{4,20}$/.test(gid)) return new Map();
    const now = Date.now();
    const cached = this.groupMemberCache.get(gid);
    if (cached && now - cached.fetchedAtMs < 10 * 60_000 && cached.members.size > 0) {
      return cached.members;
    }

    const res = await this.callApi<
      Array<{ user_id?: number | string; card?: string; nickname?: string }>
    >("/get_group_member_list", { group_id: Number(gid) }, false);

    const members = new Map<string, { card: string; nickname: string }>();
    if (res.ok && Array.isArray(res.data)) {
      for (const m of res.data) {
        const uid = String(m?.user_id ?? "").trim();
        if (!uid) continue;
        members.set(uid, {
          card: String(m?.card ?? "").trim(),
          nickname: String(m?.nickname ?? "").trim(),
        });
      }
      this.groupMemberCache.set(gid, { fetchedAtMs: now, members });
      return members;
    }
    return cached?.members ?? members;
  }

  async sendPoke(
    opts: { isGroup: boolean; groupId?: string; userId: string },
    isCancelled?: () => boolean,
  ): Promise<{ ok: boolean; error?: string; definitiveReject?: boolean }> {
    if (opts.isGroup && opts.groupId) {
      const r = await this.callApi(
        "/group_poke",
        { group_id: Number(opts.groupId), user_id: Number(opts.userId) },
        true,
      );
      if (r.ok) return { ok: true };
      // 仅在接口明确不支持/被拒绝时才回退 /send_poke；若为超时未明 (definitiveReject === false) 绝不回退，防止重复戳两次
      if (r.definitiveReject === false) {
        return { ok: false, error: r.error, definitiveReject: false };
      }
      if (isCancelled?.()) return { ok: false, error: "当前轮次已取消，停止戳一戳回退" };
      const r2 = await this.callApi(
        "/send_poke",
        { group_id: Number(opts.groupId), user_id: Number(opts.userId) },
        true,
      );
      return { ok: r2.ok, error: r2.error, definitiveReject: r2.definitiveReject };
    }
    const r = await this.callApi("/friend_poke", { user_id: Number(opts.userId) }, true);
    if (r.ok) return { ok: true };
    if (r.definitiveReject === false) {
      return { ok: false, error: r.error, definitiveReject: false };
    }
    if (isCancelled?.()) return { ok: false, error: "当前轮次已取消，停止戳一戳回退" };
    const r2 = await this.callApi("/send_poke", { user_id: Number(opts.userId) }, true);
    return { ok: r2.ok, error: r2.error, definitiveReject: r2.definitiveReject };
  }

  async handleSocialRequestAction(opts: {
    kind: "friend" | "group_invite";
    subType?: string;
    flag: string;
    approve: boolean;
    reason?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const cleanFlag = String(opts.flag ?? "").trim();
    if (!cleanFlag) {
      return { ok: false, error: "缺少社交请求 flag" };
    }
    if (opts.kind === "friend") {
      const r = await this.callApi(
        "/set_friend_add_request",
        { flag: cleanFlag, approve: Boolean(opts.approve) },
        true,
      );
      return { ok: r.ok, error: r.error };
    }
    const cleanReason = sanitizeSocialComment(opts.reason ?? "").slice(0, 60);
    const r = await this.callApi(
      "/set_group_add_request",
      {
        flag: cleanFlag,
        sub_type: opts.subType || "invite",
        approve: Boolean(opts.approve),
        ...(cleanReason ? { reason: cleanReason } : {}),
      },
      true,
    );
    if (r.ok && opts.approve) {
      this.groupNameCache.fetchedAtMs = 0;
    }
    return { ok: r.ok, error: r.error };
  }

  async fetchGroupHistory(
    groupId: string,
    count = 20,
    anchorMessageId = 0,
    reverseOrder = true,
  ): Promise<Array<Record<string, unknown>>> {
    const safeCount = Math.min(200, Math.max(1, Math.trunc(count)));
    const payload: Record<string, unknown> = {
      group_id: Number(groupId),
      count: safeCount,
    };
    if (Number.isInteger(anchorMessageId) && anchorMessageId !== 0) {
      payload.message_id = anchorMessageId;
      payload.reverse_order = reverseOrder;
    }
    const res = await this.callApi<{ messages?: Array<Record<string, unknown>> }>(
      "/get_group_msg_history",
      payload,
    );
    return Array.isArray(res.data?.messages) ? res.data!.messages! : [];
  }

  /**
   * 群聊发生“无回执静默吞包” (`QQ returned no message receipt`) 时，向服务端拉取最新漫游记录做一次真伪核验：
   * - `status: "delivered"`：漫游记录中已存在机器人刚刚发出的同文消息（假阴性丢回执），返回真实 `messageId`，严禁重发；
   * - `status: "not_found"`：`/get_group_msg_history` 正常返回且确认无此消息（确证被腾讯群聊内容风控静默吞包），可安全释放同轮改写补发序号；
   * - `status: "unverified"`：漫游查询本身失败/超时/不可用，退回保守 `unknown` 宁漏勿重锁死。
   */
  async verifyGroupRecentSelfDelivery(opts: {
    groupId: string;
    selfQq: string;
    expectedText: string;
    notBeforeMs: number;
    excludeMessageIds?: ReadonlySet<string>;
    count?: number;
    timeoutMs?: number;
  }): Promise<
    | { status: "delivered"; messageId: string }
    | { status: "not_found" }
    | { status: "unverified"; error?: string }
  > {
    const gidNum = Number(opts.groupId);
    const selfQq = String(opts.selfQq ?? "").trim();
    const expectedNorm = String(opts.expectedText ?? "").replace(/\s+/g, " ").trim();
    if (!Number.isFinite(gidNum) || gidNum <= 0 || !selfQq || !expectedNorm) {
      return { status: "unverified", error: "invalid verification arguments" };
    }
    const safeCount = Math.min(30, Math.max(5, Math.trunc(opts.count ?? 12)));
    const res = await this.callApi<{ messages?: Array<Record<string, unknown>> }>(
      "/get_group_msg_history",
      {
        group_id: gidNum,
        count: safeCount,
      },
      false,
      opts.timeoutMs ?? 6_000,
    );
    if (!res.ok || !Array.isArray(res.data?.messages)) {
      return { status: "unverified", error: res.error ?? "roaming history unavailable" };
    }

    const list = [...res.data.messages].sort(
      (a, b) => Number(b?.time ?? 0) - Number(a?.time ?? 0),
    );
    const minTsMs = Math.max(0, opts.notBeforeMs - 15_000);
    for (const ev of list) {
      if (!ev || typeof ev !== "object") continue;
      const senderObj = ev.sender as Record<string, unknown> | undefined;
      const senderId = String(ev.user_id ?? senderObj?.user_id ?? "").trim();
      if (senderId !== selfQq) continue;

      const midStr = String(ev.message_id ?? ev.real_id ?? "").trim();
      if (!midStr) continue;
      if (opts.excludeMessageIds?.has(midStr)) continue;

      const evTimeSec = typeof ev.time === "number" ? ev.time : Number(ev.time ?? 0);
      if (Number.isFinite(evTimeSec) && evTimeSec > 0 && evTimeSec * 1000 < minTsMs) {
        continue;
      }

      const candNorm = extractRoamingPlainText(ev);
      if (!candNorm) continue;
      const textMatched =
        candNorm === expectedNorm ||
        (candNorm.length > expectedNorm.length &&
          candNorm.length - expectedNorm.length <= 48 &&
          candNorm.endsWith(expectedNorm));
      if (textMatched) {
        return { status: "delivered", messageId: midStr };
      }
    }

    return { status: "not_found" };
  }

  async fetchFriendHistory(
    userId: string,
    count = 20,
    anchorMessageId = 0,
    reverseOrder = true,
  ): Promise<Array<Record<string, unknown>>> {
    const safeCount = Math.min(200, Math.max(1, Math.trunc(count)));
    const payload: Record<string, unknown> = {
      user_id: Number(userId),
      count: safeCount,
    };
    if (Number.isInteger(anchorMessageId) && anchorMessageId !== 0) {
      payload.message_id = anchorMessageId;
      payload.reverse_order = reverseOrder;
    }
    const res = await this.callApi<{ messages?: Array<Record<string, unknown>> }>(
      "/get_friend_msg_history",
      payload,
    );
    return Array.isArray(res.data?.messages) ? res.data!.messages! : [];
  }

  /**
   * 守护进程启动或 OneBot WebSocket 闪断重连后，自动扫描最近 `reconnect_catchup_sec`（默认 60 秒）窗口内漏接的人类直达呼叫：
   * - 仅对未入库 (`!getMessageByPlatformId`)、未撤回 (`!isMessageRecalled`)、未被机器人自身引用回复过的人类直达消息（`@机器人` / 引用回复机器人 / 直呼名字别称，以及主人私聊）触发补接唤醒；
   * - 同窗口内前置漏接的普通群消息/附图先静默回填至 SQLite（不触发冷群闲聊），确保后续漏接的 `@` 引用提问能 100% 关联到刚发的原图 `img_xxx`；
   * - 严格过滤黑名单群、纯静默群与同群其他机器人 (`peer_bots`)，单会话单次重连最多补唤醒最新 3 条直达消息（由 `TurnQueue` 自动合并为单轮回复）。
   */
  async catchUpMissedRecentDirectMessages(opts?: {
    nowMs?: number;
    windowSec?: number;
  }): Promise<{
    scannedScopes: number;
    backfilledContext: number;
    recoveredDirect: number;
    recoveredScopes: string[];
  }> {
    const cfg = this.configMgr.snapshot.config;
    const windowSec = Math.min(
      300,
      Math.max(0, Math.trunc(opts?.windowSec ?? cfg.network.reconnect_catchup_sec ?? 60)),
    );
    if (windowSec <= 0 || this.stopped || this.catchUpInFlight || !cfg.network.outbound_enabled) {
      return {
        scannedScopes: 0,
        backfilledContext: 0,
        recoveredDirect: 0,
        recoveredScopes: [],
      };
    }

    this.catchUpInFlight = true;
    try {
      const nowMs = opts?.nowMs ?? Date.now();
      const minTsMs = nowMs - windowSec * 1000;
      const maxTsMs = nowMs + 15_000;
      const selfQq = String(cfg.bot.self_qq ?? "").trim();
      const ownerQq = String(cfg.bot.owner_qq ?? "").trim();
      const botNamesLower = [cfg.bot.primary_name, ...(cfg.bot.aliases ?? [])]
        .map((s) => String(s ?? "").trim().toLowerCase())
        .filter(Boolean);

      const groupMap = await this.getGroupNameMap(true);
      if (this.stopped || groupMap.size === 0) {
        return {
          scannedScopes: 0,
          backfilledContext: 0,
          recoveredDirect: 0,
          recoveredScopes: [],
        };
      }

      const activeGroupIds = [...groupMap.keys()].filter(
        (gid) =>
          /^\d{4,20}$/.test(gid) &&
          !cfg.gate.blocked_groups.includes(gid) &&
          !cfg.gate.silent_groups.includes(gid),
      );

      const targets: Array<{ scopeKey: string; isGroup: boolean; id: string }> = activeGroupIds.map(
        (gid) => ({
          scopeKey: `group:${gid}`,
          isGroup: true,
          id: gid,
        }),
      );
      if (/^\d{4,20}$/.test(ownerQq)) {
        targets.push({
          scopeKey: `private:${ownerQq}`,
          isGroup: false,
          id: ownerQq,
        });
      }

      let scannedScopes = 0;
      let backfilledContext = 0;
      let recoveredDirect = 0;
      const recoveredScopeSet = new Set<string>();

      const extractSelfReplyTargetIds = (ev: Record<string, unknown>): string[] => {
        const ids: string[] = [];
        if (Array.isArray(ev.message)) {
          for (const seg of ev.message as Array<{ type?: unknown; data?: Record<string, unknown> }>) {
            if (seg?.type === "reply") {
              const rid = String(seg.data?.id ?? "").trim();
              if (rid) ids.push(rid);
            }
          }
        } else if (typeof ev.raw_message === "string") {
          for (const m of ev.raw_message.matchAll(/\[CQ:reply,id=([^,\]]+)/g)) {
            if (m[1]) ids.push(m[1].trim());
          }
        }
        return ids;
      };

      const batchSize = 4;
      for (let i = 0; i < targets.length && !this.stopped; i += batchSize) {
        const slice = targets.slice(i, i + batchSize);
        await Promise.all(
          slice.map(async (target) => {
            if (this.stopped) return;
            const rawList = target.isGroup
              ? await this.fetchGroupHistory(target.id, 15)
              : await this.fetchFriendHistory(target.id, 8);
            scannedScopes += 1;
            if (rawList.length === 0) return;

            const sorted = [...rawList]
              .filter((ev): ev is Record<string, unknown> => Boolean(ev && typeof ev === "object"))
              .sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));

            const selfRepliedIds = new Set<string>();
            const selfTimestampsMs: number[] = [];
            for (const ev of sorted) {
              const senderObj = ev.sender as Record<string, unknown> | undefined;
              const sid = String(ev.user_id ?? senderObj?.user_id ?? "").trim();
              if (sid !== selfQq) continue;
              const tSec = Number(ev.time ?? 0);
              if (Number.isFinite(tSec) && tSec > 0) {
                selfTimestampsMs.push(tSec * 1000);
              }
              for (const rid of extractSelfReplyTargetIds(ev)) {
                selfRepliedIds.add(rid);
              }
            }

            const pendingDirects: ParsedInboundMessage[] = [];
            const seenInBatch = new Set<string>();

            for (const ev of sorted) {
              if (this.stopped) return;
              const midStr = String(ev.message_id ?? ev.real_id ?? "").trim();
              if (!midStr || seenInBatch.has(midStr)) continue;
              seenInBatch.add(midStr);

              const tSec = Number(ev.time ?? 0);
              const evTsMs = Number.isFinite(tSec) && tSec > 0 ? tSec * 1000 : 0;
              if (evTsMs < minTsMs || evTsMs > maxTsMs) continue;
              if (this.db.isMessageRecalled(target.scopeKey, midStr)) continue;
              if (this.db.getMessageByPlatformId(target.scopeKey, midStr)) continue;

              const parsed = await this.parseMessageEvent(ev, {
                overrideScopeKey: target.scopeKey,
              });
              if (!parsed) continue;

              const isSelf = parsed.senderId === selfQq;
              const isPeerBot = cfg.gate.peer_bots.includes(parsed.senderId);
              const parentRecalled = Boolean(
                parsed.replyToMsgId &&
                  this.db.isMessageRecalled(target.scopeKey, parsed.replyToMsgId),
              );
              const alreadyRepliedBySelf = target.isGroup
                ? selfRepliedIds.has(parsed.platformMsgId)
                : selfTimestampsMs.some((st) => st >= parsed.tsMs);

              let isRecoverableDirect = false;
              if (!isSelf && !isPeerBot && !parentRecalled && !alreadyRepliedBySelf) {
                if (!target.isGroup) {
                  isRecoverableDirect = parsed.senderId === ownerQq;
                } else {
                  const speakerLower = extractCleanAuthorText(
                    parsed.authorText ?? parsed.rawText,
                  ).toLowerCase();
                  const mentionsName = botNamesLower.some((n) => speakerLower.includes(n));
                  const replyToSelf =
                    parsed.replyToSenderId !== "" && parsed.replyToSenderId === selfQq;
                  const exclusivelyMentionsOthers =
                    parsed.mentionedUserIds.length > 0 && !parsed.mentionsSelf;
                  isRecoverableDirect =
                    parsed.mentionsSelf ||
                    (!exclusivelyMentionsOthers && (replyToSelf || mentionsName));
                }
              }

              if (isRecoverableDirect) {
                pendingDirects.push(parsed);
              } else {
                const inserted = this.db.insertBackfilledMessage({
                  scope_key: target.scopeKey,
                  platform_msg_id: parsed.platformMsgId,
                  sender_id: parsed.senderId,
                  sender_name:
                    isSelf && (!parsed.senderName || parsed.senderName === selfQq)
                      ? cfg.bot.primary_name
                      : parsed.senderName,
                  is_bot: isSelf || isPeerBot ? 1 : 0,
                  is_self: isSelf ? 1 : 0,
                  raw_text: parsed.rawText,
                  rendered_text: parsed.renderedText,
                  reply_to_msg_id: parsed.replyToMsgId,
                  media_json: JSON.stringify(parsed.mediaIds),
                  ts_ms: parsed.tsMs,
                });
                if (inserted) backfilledContext += 1;
              }
            }

            if (pendingDirects.length === 0) return;

            const overflow = pendingDirects.length > 3 ? pendingDirects.slice(0, -3) : [];
            for (const oldDirect of overflow) {
              const inserted = this.db.insertBackfilledMessage({
                scope_key: target.scopeKey,
                platform_msg_id: oldDirect.platformMsgId,
                sender_id: oldDirect.senderId,
                sender_name: oldDirect.senderName,
                is_bot: 0,
                is_self: 0,
                raw_text: oldDirect.rawText,
                rendered_text: oldDirect.renderedText,
                reply_to_msg_id: oldDirect.replyToMsgId,
                media_json: JSON.stringify(oldDirect.mediaIds),
                ts_ms: oldDirect.tsMs,
              });
              if (inserted) backfilledContext += 1;
            }

            const toTrigger = pendingDirects.slice(-3);
            for (const msg of toTrigger) {
              if (this.stopped) return;
              if (this.db.isMessageRecalled(target.scopeKey, msg.platformMsgId)) continue;
              if (this.db.getMessageByPlatformId(target.scopeKey, msg.platformMsgId)) continue;
              this.emit("inboundMessage", msg);
              recoveredDirect += 1;
              recoveredScopeSet.add(target.scopeKey);
            }
          }),
        );
      }

      return {
        scannedScopes,
        backfilledContext,
        recoveredDirect,
        recoveredScopes: [...recoveredScopeSet],
      };
    } finally {
      this.catchUpInFlight = false;
    }
  }

  /**
   * 通过 SnowLuma API 多页拉取指定会话（群聊或好友私聊）的线上双向漫游记录并安全回填到本地 SQLite：
   * - 自动处理 message_id 锚点去重防死循环；
   * - 双向私聊中机器人自身发出的消息自动归入 private:<friendUid> 且标记 is_self=1；
   * - 回填行默认 distilled=1 且保留本地已有撤回标记 (is_recalled=1)。
   */
  async syncRoamingHistoryPages(opts: {
    scopeKey: string;
    maxMessages?: number;
    startBeforeMsgId?: number;
    stopBeforeTsMs?: number;
  }): Promise<{
    ok: boolean;
    fetchedRaw: number;
    newlyInserted: number;
    oldestMsgId: string;
    oldestTsMs: number;
    reachedEnd: boolean;
    error?: string;
  }> {
    const isGroup = opts.scopeKey.startsWith("group:");
    const isPrivate = opts.scopeKey.startsWith("private:");
    if (!isGroup && !isPrivate) {
      return {
        ok: false,
        fetchedRaw: 0,
        newlyInserted: 0,
        oldestMsgId: "",
        oldestTsMs: 0,
        reachedEnd: true,
        error: `无效的 scopeKey "${opts.scopeKey}"`,
      };
    }
    const targetId = isGroup ? opts.scopeKey.slice(6) : opts.scopeKey.slice(8);
    if (!/^\d{4,20}$/.test(targetId)) {
      return {
        ok: false,
        fetchedRaw: 0,
        newlyInserted: 0,
        oldestMsgId: "",
        oldestTsMs: 0,
        reachedEnd: true,
        error: `无效的目标会话号码 "${targetId}"`,
      };
    }
    if (
      !this.wsConnected &&
      this.callApi === OneBotClient.prototype.callApi &&
      this.fetchGroupHistory === OneBotClient.prototype.fetchGroupHistory &&
      this.fetchFriendHistory === OneBotClient.prototype.fetchFriendHistory
    ) {
      return {
        ok: false,
        fetchedRaw: 0,
        newlyInserted: 0,
        oldestMsgId: "",
        oldestTsMs: 0,
        reachedEnd: true,
        error: "SnowLuma WS 未连接",
      };
    }

    const cfg = this.configMgr.snapshot.config;
    const totalWant = Math.min(600, Math.max(20, Math.trunc(opts.maxMessages ?? 120)));
    const maxPages = Math.min(5, Math.ceil(totalWant / 150) + 1);
    let anchor =
      typeof opts.startBeforeMsgId === "number" && Number.isInteger(opts.startBeforeMsgId)
        ? opts.startBeforeMsgId
        : 0;

    const seenMsgIds = new Set<string>();
    let fetchedRaw = 0;
    let newlyInserted = 0;
    let oldestMsgId = "";
    let oldestTsMs = 0;
    let reachedEnd = false;

    try {
      for (let page = 0; page < maxPages && fetchedRaw < totalWant; page++) {
        const remain = totalWant - fetchedRaw;
        // 多取 1 条补偿锚点自身重复
        const reqCount = Math.min(200, Math.max(20, remain + (anchor !== 0 ? 1 : 0)));
        const rawList = isGroup
          ? await this.fetchGroupHistory(targetId, reqCount, anchor, true)
          : await this.fetchFriendHistory(targetId, reqCount, anchor, true);

        if (rawList.length === 0) {
          reachedEnd = true;
          break;
        }

        // 去重并按时间从旧到新排序，确保同批次引用消息能命中刚入库的父消息
        const freshEvents: Array<Record<string, unknown>> = [];
        for (const ev of rawList) {
          const midStr = String(ev?.message_id ?? ev?.real_id ?? "").trim();
          if (!midStr) continue;
          if (anchor !== 0 && midStr === String(anchor)) continue;
          if (seenMsgIds.has(midStr)) continue;
          seenMsgIds.add(midStr);
          freshEvents.push(ev);
        }

        if (freshEvents.length === 0) {
          reachedEnd = true;
          break;
        }

        freshEvents.sort((a, b) => Number(a.time ?? 0) - Number(b.time ?? 0));

        // 记录本页最旧的一条作为下一页翻页锚点
        const earliestEv = freshEvents[0]!;
        const earliestIdStr = String(earliestEv.message_id ?? earliestEv.real_id ?? "").trim();
        const earliestIdNum = Number(earliestIdStr);
        const earliestTs =
          typeof earliestEv.time === "number" && earliestEv.time > 0
            ? earliestEv.time * 1000
            : 0;
        if (earliestIdStr) {
          oldestMsgId = earliestIdStr;
        }
        if (earliestTs > 0 && (oldestTsMs === 0 || earliestTs < oldestTsMs)) {
          oldestTsMs = earliestTs;
        }

        for (const ev of freshEvents) {
          const parsed = await this.parseMessageEvent(ev, {
            overrideScopeKey: opts.scopeKey,
            skipHeavyRpc: true,
          });
          if (!parsed) continue;
          fetchedRaw += 1;
          const isSelf = parsed.senderId === cfg.bot.self_qq ? 1 : 0;
          const isBot = isSelf || cfg.gate.peer_bots.includes(parsed.senderId) ? 1 : 0;
          const senderName =
            isSelf && (!parsed.senderName || parsed.senderName === cfg.bot.self_qq)
              ? cfg.bot.primary_name
              : parsed.senderName;
          const inserted = this.db.insertBackfilledMessage({
            scope_key: opts.scopeKey,
            platform_msg_id: parsed.platformMsgId,
            sender_id: parsed.senderId,
            sender_name: senderName,
            is_bot: isBot,
            is_self: isSelf,
            raw_text: parsed.rawText,
            rendered_text: parsed.renderedText,
            reply_to_msg_id: parsed.replyToMsgId,
            media_json: JSON.stringify(parsed.mediaIds),
            ts_ms: parsed.tsMs,
          });
          if (inserted) newlyInserted += 1;
        }

        if (
          typeof opts.stopBeforeTsMs === "number" &&
          opts.stopBeforeTsMs > 0 &&
          earliestTs > 0 &&
          earliestTs <= opts.stopBeforeTsMs
        ) {
          break;
        }
        if (!Number.isInteger(earliestIdNum) || earliestIdNum === 0 || earliestIdNum === anchor) {
          reachedEnd = true;
          break;
        }
        anchor = earliestIdNum;
      }

      return {
        ok: true,
        fetchedRaw,
        newlyInserted,
        oldestMsgId,
        oldestTsMs,
        reachedEnd,
      };
    } catch (err) {
      return {
        ok: false,
        fetchedRaw,
        newlyInserted,
        oldestMsgId,
        oldestTsMs,
        reachedEnd,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /**
   * 严格校验 OneBot `/get_msg` 返回的消息归属是否匹配当前 `scopeKey`：
   * - 群聊：必须 `message_type === "group"` 且 `group_id` 完全一致；
   * - 私聊：必须 `message_type === "private"` 且参与方必须包含当前会话对端 `expectedUid`（绝不能因包含机器人自身 `selfQq` 而放行其他私聊的消息）。
   */
  private matchesRemoteMsgScope(
    scopeKey: string,
    d: {
      message_type?: unknown;
      group_id?: unknown;
      user_id?: unknown;
      target_id?: unknown;
      sender?: { user_id?: unknown };
    },
  ): boolean {
    const msgType = String(d.message_type ?? "");
    if (scopeKey.startsWith("group:")) {
      const expectedGid = scopeKey.slice("group:".length);
      return Boolean(expectedGid) && msgType === "group" && String(d.group_id ?? "") === expectedGid;
    }
    if (scopeKey.startsWith("private:")) {
      const expectedUid = scopeKey.slice("private:".length);
      if (!expectedUid || msgType !== "private") return false;
      const participants = new Set(
        [
          String(d.user_id ?? "").trim(),
          String(d.target_id ?? "").trim(),
          String(d.sender?.user_id ?? "").trim(),
        ].filter(Boolean),
      );
      return participants.has(expectedUid);
    }
    return false;
  }

  private async resolveReplyTarget(
    scopeKey: string,
    replyMsgId: string,
    skipRemoteLookup = false,
  ): Promise<{ senderId: string; senderName: string; snippet: string; recalled?: boolean }> {
    if (this.db.isMessageRecalled(scopeKey, replyMsgId)) {
      return { senderId: "", senderName: "", snippet: "", recalled: true };
    }
    const localHit = this.db.getMessageByPlatformId(scopeKey, replyMsgId);
    const hasLegacyUnindexedGroupMediaFile =
      Boolean(localHit) &&
      !skipRemoteLookup &&
      /\[群文件:\s*"[^"]+\.(?:mp4|mov|m4v|webm|mkv|png|jpe?g|webp|gif)"/i.test(
        localHit!.rendered_text,
      ) &&
      !/\bid=(?:vid|img)_/.test(localHit!.rendered_text);
    if (localHit && !hasLegacyUnindexedGroupMediaFile) {
      let snip = localHit.rendered_text.slice(0, 240).replace(/"\]/g, "”］");
      const hasLegacyUnexpandedFwd =
        localHit.rendered_text.includes("[合并转发") &&
        (/:\s*\[(?:image|json|forward)\]/.test(localHit.rendered_text) ||
          localHit.rendered_text.includes("…(共"));
      if (hasLegacyUnexpandedFwd) {
        snip += ` (可调 qq_read_forward 传入 msg_id="${replyMsgId}" 完整展开转发内的文字、卡片与图片ID)`;
      }
      return {
        senderId: localHit.sender_id,
        senderName: localHit.sender_name,
        snippet: snip,
      };
    }
    if (skipRemoteLookup) {
      return { senderId: "", senderName: "", snippet: "" };
    }

    const remote = await this.callApi<{
      message_type?: string;
      group_id?: number | string;
      user_id?: number | string;
      target_id?: number | string;
      sender?: { user_id?: number | string; card?: string; nickname?: string };
      raw_message?: string;
      message?: unknown;
    }>("/get_msg", { message_id: Number(replyMsgId) || replyMsgId });
    if (remote.ok && remote.data) {
      if (!this.matchesRemoteMsgScope(scopeKey, remote.data)) {
        return { senderId: "", senderName: "", snippet: "" };
      }
      const sid = String(remote.data.sender?.user_id ?? "");
      const sname = String(remote.data.sender?.card || remote.data.sender?.nickname || sid);
      let snip = "";
      if (Array.isArray(remote.data.message)) {
        const segs = remote.data.message as OneBotSegment[];
        const hasFwd = segs.some((s) => s.type === "forward");
        snip = segs
          .map((s) => {
            if (s.type === "text") return String(s.data?.text ?? "");
            if (s.type === "json") return parseJsonCardSummary(String(s.data?.data ?? ""));
            if (s.type === "forward") return `[合并转发]`;
            if (s.type === "file") {
              const rawName = String(s.data?.name ?? s.data?.file ?? "file.bin");
              const safeName = sanitizeSafeFileName(rawName, "file.bin");
              const fileSize = Number(s.data?.file_size ?? s.data?.size ?? 0);
              const groupMediaKind = scopeKey.startsWith("group:")
                ? classifyGroupFileMediaKind(safeName)
                : null;
              if (groupMediaKind) {
                const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
                  kind: groupMediaKind,
                  fileRef: String(s.data?.file_id ?? s.data?.id ?? "").trim(),
                  fileName: safeName,
                  fileHash: String(s.data?.file_hash ?? "").trim(),
                  url: String(s.data?.url ?? "").trim(),
                  sizeBytes: fileSize,
                  sourceMsgId: replyMsgId,
                });
                return reg.placeholderText;
              }
              return `[群文件: "${safeName}" (${formatHumanBytes(fileSize)})]`;
            }
            return `[${s.type}]`;
          })
          .join("")
          .slice(0, 220);
        if (hasFwd) {
          snip += ` (可调 qq_read_forward 传入 msg_id="${replyMsgId}" 完整展开转发内的文字、卡片与图片ID)`;
        }
      } else {
        snip = String(remote.data.raw_message ?? "").slice(0, 220);
      }
      return { senderId: sid, senderName: sname, snippet: snip.replace(/"\]/g, "”］") };
    }
    return { senderId: "", senderName: "", snippet: "" };
  }

  private async renderContainedSegments(
    scopeKey: string,
    segments: OneBotSegment[],
    mediaIdsOut: string[],
    opts: {
      depth: number;
      maxDepth: number;
      budget: { count: number; maxItems: number };
      maxLineChars: number;
      multiline: boolean;
      visitedFwdIds: Set<string>;
      sourceMsgId?: string;
      sourceForwardId?: string;
    },
  ): Promise<string> {
    const parts: string[] = [];
    for (const seg of segments) {
      const t = String(seg.type ?? "");
      const d = (seg.data ?? {}) as Record<string, unknown>;

      if (t === "text") {
        parts.push(stripSignedAttachmentUrls(String(d.text ?? "")));
        continue;
      }
      if (t === "at") {
        const qq = String(d.qq ?? "");
        const atName = String(d.name ?? "").trim();
        parts.push(qq === "all" ? "@全体成员 " : `@${atName || qq} `);
        continue;
      }
      if (t === "reply") {
        parts.push("[回复] ");
        continue;
      }
      if (t === "face") {
        parts.push(`[QQ表情:${String(d.id ?? "")}]`);
        continue;
      }
      if (t === "image") {
        const subType = Number(d.subType ?? d.sub_type ?? 0);
        const summary = String(d.summary ?? "").trim();
        const isSticker = subType === 1 || summary.includes("动画表情") || summary.includes("表情");
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: isSticker ? "sticker" : "image",
          fileRef: String(d.file ?? ""),
          url: String(d.url ?? ""),
          md5: String(d.file_unique ?? d.file ?? ""),
          summary,
          subType,
          sizeBytes: Number(d.file_size ?? 0),
          sourceMsgId: opts.sourceMsgId,
          sourceForwardId: opts.sourceForwardId,
        });
        mediaIdsOut.push(reg.mediaId);
        parts.push(reg.placeholderText);
        continue;
      }
      if (t === "mface") {
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: "sticker",
          url: String(d.url ?? ""),
          summary: String(d.summary ?? ""),
          packageId: String(d.emoji_package_id ?? ""),
          emojiId: String(d.emoji_id ?? ""),
        });
        mediaIdsOut.push(reg.mediaId);
        parts.push(reg.placeholderText);
        continue;
      }
      if (t === "record") {
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: "voice",
          fileRef: String(d.file ?? ""),
          url: String(d.url ?? ""),
          sizeBytes: Number(d.file_size ?? 0),
          sourceMsgId: opts.sourceMsgId,
          sourceForwardId: opts.sourceForwardId,
        });
        mediaIdsOut.push(reg.mediaId);
        parts.push(reg.placeholderText);
        continue;
      }
      if (t === "video") {
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: "video",
          fileRef: String(d.file ?? ""),
          url: String(d.url ?? ""),
          sizeBytes: Number(d.file_size ?? 0),
          sourceMsgId: opts.sourceMsgId,
          sourceForwardId: opts.sourceForwardId,
        });
        mediaIdsOut.push(reg.mediaId);
        parts.push(reg.placeholderText);
        continue;
      }
      if (t === "json") {
        parts.push(parseJsonCardSummary(String(d.data ?? "")));
        continue;
      }
      if (t === "file") {
        const rawName = String(d.name ?? d.file ?? "file.bin");
        const safeName = sanitizeSafeFileName(rawName, "file.bin");
        const fileSize = Number(d.file_size ?? d.size ?? 0);
        const fileId = String(d.file_id ?? d.id ?? "").trim();
        const fileHash = String(d.file_hash ?? "").trim();
        const url = String(d.url ?? "").trim();
        if (!scopeKey.startsWith("group:")) {
          const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
            kind: "file",
            fileRef: fileId,
            fileName: safeName,
            fileHash,
            url,
            sizeBytes: fileSize,
            sourceMsgId: opts.sourceMsgId,
            sourceForwardId: opts.sourceForwardId,
          });
          mediaIdsOut.push(reg.mediaId);
          parts.push(reg.placeholderText);
        } else {
          const groupMediaKind = classifyGroupFileMediaKind(safeName);
          if (groupMediaKind) {
            const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
              kind: groupMediaKind,
              fileRef: fileId,
              fileName: safeName,
              fileHash,
              url,
              sizeBytes: fileSize,
              sourceMsgId: opts.sourceMsgId,
              sourceForwardId: opts.sourceForwardId,
            });
            mediaIdsOut.push(reg.mediaId);
            parts.push(reg.placeholderText);
          } else {
            parts.push(`[群文件: "${safeName}" (${formatHumanBytes(fileSize)})]`);
          }
        }
        continue;
      }
      if (t === "forward") {
        const nestedId = String(d.id ?? "").trim();
        if (!nestedId || opts.depth >= opts.maxDepth) {
          parts.push("[嵌套合并转发]");
        } else {
          const nested = await this.expandForwardInternal(scopeKey, nestedId, mediaIdsOut, {
            ...opts,
            depth: opts.depth + 1,
          });
          parts.push(nested);
        }
        continue;
      }
      parts.push(`[${t}]`);
    }

    const joined = parts.join("").replace(/\r\n/g, "\n").trim();
    if (!joined) return "";
    return [...joined].length > opts.maxLineChars
      ? `${[...joined].slice(0, opts.maxLineChars).join("")}…`
      : joined;
  }

  private async expandForwardInternal(
    scopeKey: string,
    forwardId: string,
    mediaIdsOut: string[],
    opts: {
      depth: number;
      maxDepth: number;
      budget: { count: number; maxItems: number };
      maxLineChars: number;
      multiline: boolean;
      visitedFwdIds: Set<string>;
      sourceMsgId?: string;
      sourceForwardId?: string;
    },
  ): Promise<string> {
    if (!forwardId || opts.visitedFwdIds.has(forwardId)) {
      return "[合并转发消息]";
    }
    opts.visitedFwdIds.add(forwardId);

    const res = await this.callApi<{ messages?: Array<Record<string, unknown>> }>("/get_forward_msg", {
      id: forwardId,
      message_id: forwardId,
    });
    const list = Array.isArray(res.data?.messages) ? res.data!.messages! : [];
    if (list.length === 0) return "[合并转发消息（空或已过期）]";

    const lines: string[] = [];
    let truncatedByCap = false;

    for (let idx = 0; idx < list.length; idx++) {
      if (opts.budget.count >= opts.budget.maxItems) {
        truncatedByCap = true;
        break;
      }
      opts.budget.count += 1;
      const item = list[idx]!;
      const sender = (item.sender ?? {}) as Record<string, unknown>;
      const name =
        String(sender.card ?? "").trim() ||
        String(sender.nickname ?? "").trim() ||
        String(sender.user_id ?? "群友");
      const content = item.message ?? item.content;
      let text = "";
      if (Array.isArray(content)) {
        text = await this.renderContainedSegments(
          scopeKey,
          content as OneBotSegment[],
          mediaIdsOut,
          {
            ...opts,
            sourceForwardId: forwardId,
          },
        );
      } else if (Array.isArray((item as { messages?: unknown }).messages)) {
        // 兼容部分实现直接内联嵌套 messages 数组
        text = "[内联转发组]";
      } else {
        text = stripSignedAttachmentUrls(String(content ?? item.raw_message ?? "").trim());
        if ([...text].length > opts.maxLineChars) {
          text = `${[...text].slice(0, opts.maxLineChars).join("")}…`;
        }
      }
      if (text) {
        const prefix = opts.multiline ? `${"  ".repeat(opts.depth)}[${idx + 1}] ${name}: ` : `${name}: `;
        lines.push(`${prefix}${text}`);
      }
    }

    const label = opts.depth === 0 ? "合并转发" : "嵌套转发";
    const moreHint = truncatedByCap
      ? opts.multiline
        ? `\n${"  ".repeat(opts.depth)}…(该层共 ${list.length} 条，已达单次展开上限)`
        : ` …(共${list.length}条，可调 qq_read_forward 传入该条 msg_id 查看完整全文)`
      : "";

    if (opts.multiline) {
      return `【${label}（共 ${list.length} 条）】\n${lines.join("\n")}${moreHint}`;
    }
    return `[${label}(共${list.length}条): ${lines.join(" | ")}${moreHint}]`;
  }

  /** 入站消息内联预览合并转发：自动登记内部图片为可读 img_xxx、解码 JSON 卡片并展开嵌套转发 */
  private async resolveForwardPreview(
    scopeKey: string,
    forwardId: string,
    mediaIdsOut: string[],
    sourceMsgId?: string,
  ): Promise<string> {
    if (!forwardId) return "[合并转发消息]";
    return this.expandForwardInternal(scopeKey, forwardId, mediaIdsOut, {
      depth: 0,
      maxDepth: 3,
      budget: { count: 0, maxItems: 15 },
      maxLineChars: 240,
      multiline: false,
      visitedFwdIds: new Set<string>(),
      sourceMsgId,
      sourceForwardId: forwardId,
    });
  }

  /** 按 msg_id 深度完整展开当前会话内的合并转发消息（严格校验消息归属作用域，防越权读取其他会话） */
  async expandForwardByMsgId(
    scopeKey: string,
    msgId: string,
  ): Promise<{ ok: boolean; text: string }> {
    const cleanMsgId = String(msgId ?? "").trim();
    if (!cleanMsgId) {
      return { ok: false, text: "缺少目标消息 msg_id" };
    }

    const remote = await this.callApi<{
      message_type?: string;
      group_id?: number | string;
      user_id?: number | string;
      target_id?: number | string;
      sender?: { user_id?: number | string; card?: string; nickname?: string };
      message?: unknown;
      raw_message?: string;
    }>("/get_msg", { message_id: Number(cleanMsgId) || cleanMsgId });

    if (!remote.ok || !remote.data) {
      const localFallback = this.db.getMessageByPlatformId(scopeKey, cleanMsgId);
      if (localFallback) {
        return {
          ok: true,
          text: `未能从客户端重新拉取原始转发节点，本地归档记录为：\n${localFallback.rendered_text}`,
        };
      }
      return { ok: false, text: `无法读取 msg_id=${cleanMsgId}：${remote.error ?? "消息不存在或已过期"}` };
    }

    const d = remote.data;
    if (!this.matchesRemoteMsgScope(scopeKey, d)) {
      const kindLabel = scopeKey.startsWith("group:") ? "群聊" : "私聊";
      return { ok: false, text: `安全边界拦截：该 msg_id 不属于当前${kindLabel}会话，拒绝跨会话读取` };
    }

    const segs: OneBotSegment[] = Array.isArray(d.message) ? (d.message as OneBotSegment[]) : [];
    const mediaIds: string[] = [];
    const expanded = await this.renderContainedSegments(scopeKey, segs, mediaIds, {
      depth: 0,
      maxDepth: 4,
      budget: { count: 0, maxItems: 60 },
      maxLineChars: 1000,
      multiline: true,
      visitedFwdIds: new Set<string>(),
      sourceMsgId: cleanMsgId,
    });

    if (!expanded) {
      return { ok: false, text: `msg_id=${cleanMsgId} 中未解析出可展示的合并转发或文本内容` };
    }

    // 顺手将最新解析出的带 img_xxx 预览回写更新本地 SQLite 旧空壳记录
    const inlinePreview = expanded.replace(/\s*\n\s*/g, " | ").slice(0, 1600);
    this.db.updateMessageRenderedText(
      scopeKey,
      cleanMsgId,
      inlinePreview,
      mediaIds.length > 0 ? JSON.stringify(mediaIds) : undefined,
    );

    const mediaGuide =
      mediaIds.length > 0
        ? `\n\n[提示] 转发消息内共包含 ${mediaIds.length} 个媒体项（${mediaIds.slice(0, 12).join(", ")}${mediaIds.length > 12 ? "…" : ""}）；如需查看其中具体图片/截图画面，请对相应 id 调用 qq_prepare_media 后再用 read_file 查看。`
        : "";
    return {
      ok: true,
      text: `msg_id=${cleanMsgId} 完整展开内容：\n${expanded}${mediaGuide}`,
    };
  }

  /** 按 msg_id 从当前会话消息（或引用消息）中安全提取分享卡片/小程序的完整跳转链接（严格防跨会话越权） */
  async extractCardUrlByMsgId(
    scopeKey: string,
    msgId: string,
  ): Promise<{ ok: boolean; url?: string; error?: string }> {
    const cleanMsgId = String(msgId ?? "").trim();
    if (!cleanMsgId) {
      return { ok: false, error: "缺少目标消息 msg_id" };
    }

    // 1. 优先向 SnowLuma 拉取未截断的原始 JSON 卡片结构并严格核验会话归属
    const remote = await this.callApi<{
      message_type?: string;
      group_id?: number | string;
      user_id?: number | string;
      target_id?: number | string;
      sender?: { user_id?: number | string };
      message?: unknown;
    }>("/get_msg", { message_id: Number(cleanMsgId) || cleanMsgId });

    if (remote.ok && remote.data) {
      const d = remote.data;
      if (!this.matchesRemoteMsgScope(scopeKey, d)) {
        const kindLabel = scopeKey.startsWith("group:") ? "群聊" : "私聊";
        return { ok: false, error: `安全边界拦截：该 msg_id 不属于当前${kindLabel}会话，拒绝跨会话读取` };
      }

      const segs: OneBotSegment[] = Array.isArray(d.message) ? (d.message as OneBotSegment[]) : [];
      for (const seg of segs) {
        if (seg.type === "json") {
          const cardUrl = extractUrlFromJsonCardData(String(seg.data?.data ?? ""));
          if (cardUrl) return { ok: true, url: cardUrl };
        }
        if (seg.type === "text") {
          const txtUrl = normalizeCardTargetUrl(String(seg.data?.text ?? ""));
          if (txtUrl) return { ok: true, url: txtUrl };
        }
      }
      // 若传入的是带 [引用] 的提问消息本身，顺着 reply 节点再查被引用卡片的原始 URL
      const replySeg = segs.find((s) => s.type === "reply");
      const quotedId = String(replySeg?.data?.id ?? "").trim();
      if (quotedId && quotedId !== cleanMsgId) {
        return this.extractCardUrlByMsgId(scopeKey, quotedId);
      }
    }

    // 2. 本地归档消息回退（严格按 scopeKey 查询）
    const localHit = this.db.getMessageByPlatformId(scopeKey, cleanMsgId);
    if (localHit) {
      const hitUrl =
        normalizeCardTargetUrl(localHit.rendered_text) || normalizeCardTargetUrl(localHit.raw_text);
      if (hitUrl) {
        return { ok: true, url: hitUrl };
      }
    }

    return { ok: false, error: `未能在 msg_id=${cleanMsgId} 中提取到分享卡片链接或 BV 号` };
  }

  async parseMessageEvent(
    evt: Record<string, unknown>,
    opts?: { overrideScopeKey?: string; skipHeavyRpc?: boolean },
  ): Promise<ParsedInboundMessage | null> {
    const cfg = this.configMgr.snapshot.config;
    const msgType = String(evt.message_type ?? "");
    if (msgType !== "group" && msgType !== "private") return null;

    const overrideScope = opts?.overrideScopeKey?.trim() ?? "";
    const isGroup = overrideScope
      ? overrideScope.startsWith("group:")
      : msgType === "group";
    const groupId = isGroup
      ? overrideScope
        ? overrideScope.slice("group:".length)
        : String(evt.group_id ?? "")
      : "";
    const senderObj = (evt.sender ?? {}) as Record<string, unknown>;
    const senderId = String(evt.user_id ?? senderObj.user_id ?? "");
    if (!senderId) return null;
    if (isGroup && !groupId) return null;

    const scopeKey = overrideScope || (isGroup ? `group:${groupId}` : `private:${senderId}`);
    const platformMsgId = String(evt.message_id ?? `${Date.now()}_${Math.random()}`);
    const senderName = sanitizeSenderDisplayName(
      String(senderObj.card ?? "").trim() ||
        String(senderObj.nickname ?? "").trim() ||
        senderId,
      senderId,
    );
    const tsMs = typeof evt.time === "number" ? evt.time * 1000 : Date.now();

    const segments: OneBotSegment[] = Array.isArray(evt.message)
      ? (evt.message as OneBotSegment[])
      : [{ type: "text", data: { text: String(evt.raw_message ?? "") } }];

    const rawParts: string[] = [];
    const renderedParts: string[] = [];
    const mentionedUserIds: string[] = [];
    const mediaIds: string[] = [];
    let mentionsSelf = false;
    let replyToMsgId = "";
    let replyToSenderId = "";

    for (const seg of segments) {
      const t = String(seg.type ?? "");
      const d = (seg.data ?? {}) as Record<string, unknown>;

      if (t === "text") {
        const txt = String(d.text ?? "");
        rawParts.push(txt);
        renderedParts.push(stripSignedAttachmentUrls(txt));
        continue;
      }

      if (t === "at") {
        const qq = String(d.qq ?? "");
        const atName = String(d.name ?? "").trim();
        if (qq === cfg.bot.self_qq) {
          mentionsSelf = true;
          renderedParts.push(`@${cfg.bot.primary_name} `);
        } else if (qq === "all") {
          renderedParts.push("@全体成员 ");
        } else if (qq) {
          mentionedUserIds.push(qq);
          renderedParts.push(`@${atName || qq} `);
        }
        continue;
      }

      if (t === "reply") {
        replyToMsgId = String(d.id ?? "");
        if (replyToMsgId) {
          const target = await this.resolveReplyTarget(
            scopeKey,
            replyToMsgId,
            Boolean(opts?.skipHeavyRpc),
          );
          replyToSenderId = target.senderId;
          if (target.recalled) {
            renderedParts.push(`[引用消息已撤回] `);
          } else if (target.senderId === cfg.bot.self_qq) {
            renderedParts.push(`[回复${cfg.bot.primary_name} (msg_id=${replyToMsgId}): "${target.snippet}"] `);
          } else if (target.senderName || target.snippet) {
            renderedParts.push(`[引用 ${target.senderName || target.senderId} (msg_id=${replyToMsgId}): "${target.snippet}"] `);
          } else {
            renderedParts.push(`[引用消息 (msg_id=${replyToMsgId})] `);
          }
        }
        continue;
      }

      if (t === "face") {
        renderedParts.push(`[QQ表情:${String(d.id ?? "")}]`);
        continue;
      }

      if (t === "image") {
        const subType = Number(d.subType ?? d.sub_type ?? 0);
        const summary = String(d.summary ?? "").trim();
        const isSticker = subType === 1 || summary.includes("动画表情") || summary.includes("表情");
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: isSticker ? "sticker" : "image",
          fileRef: String(d.file ?? ""),
          url: String(d.url ?? ""),
          md5: String(d.file_unique ?? d.file ?? ""),
          summary,
          subType,
          sizeBytes: Number(d.file_size ?? 0),
          sourceMsgId: platformMsgId,
        });
        mediaIds.push(reg.mediaId);
        renderedParts.push(reg.placeholderText);
        continue;
      }

      if (t === "mface") {
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: "sticker",
          url: String(d.url ?? ""),
          summary: String(d.summary ?? ""),
          packageId: String(d.emoji_package_id ?? ""),
          emojiId: String(d.emoji_id ?? ""),
        });
        mediaIds.push(reg.mediaId);
        renderedParts.push(reg.placeholderText);
        continue;
      }

      if (t === "record") {
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: "voice",
          fileRef: String(d.file ?? ""),
          url: String(d.url ?? ""),
          sizeBytes: Number(d.file_size ?? 0),
          sourceMsgId: platformMsgId,
        });
        mediaIds.push(reg.mediaId);
        renderedParts.push(reg.placeholderText);
        continue;
      }

      if (t === "video") {
        const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
          kind: "video",
          fileRef: String(d.file ?? ""),
          url: String(d.url ?? ""),
          sizeBytes: Number(d.file_size ?? 0),
          sourceMsgId: platformMsgId,
        });
        mediaIds.push(reg.mediaId);
        renderedParts.push(reg.placeholderText);
        continue;
      }

      if (t === "forward") {
        const fwdId = String(d.id ?? "");
        if (opts?.skipHeavyRpc) {
          renderedParts.push(
            fwdId
              ? `[合并转发(id=${fwdId}，如需查看详情请调 qq_read_forward)]`
              : `[合并转发]`,
          );
        } else {
          renderedParts.push(await this.resolveForwardPreview(scopeKey, fwdId, mediaIds, platformMsgId));
        }
        continue;
      }

      if (t === "json") {
        renderedParts.push(parseJsonCardSummary(String(d.data ?? "")));
        continue;
      }

      if (t === "file") {
        const rawName = String(d.name ?? d.file ?? "file.bin");
        const safeName = sanitizeSafeFileName(rawName, "file.bin");
        const fileSize = Number(d.file_size ?? d.size ?? 0);
        const fileId = String(d.file_id ?? d.id ?? "").trim();
        const fileHash = String(d.file_hash ?? "").trim();
        const url = String(d.url ?? "").trim();
        if (!isGroup) {
          const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
            kind: "file",
            fileRef: fileId,
            fileName: safeName,
            fileHash,
            url,
            sizeBytes: fileSize,
            sourceMsgId: platformMsgId,
          });
          mediaIds.push(reg.mediaId);
          renderedParts.push(reg.placeholderText);
        } else {
          const groupMediaKind = classifyGroupFileMediaKind(safeName);
          if (groupMediaKind) {
            const reg = this.mediaResolver.registerInboundMedia(scopeKey, {
              kind: groupMediaKind,
              fileRef: fileId,
              fileName: safeName,
              fileHash,
              url,
              sizeBytes: fileSize,
              sourceMsgId: platformMsgId,
            });
            mediaIds.push(reg.mediaId);
            renderedParts.push(reg.placeholderText);
          } else {
            renderedParts.push(`[群文件: "${safeName}" (${formatHumanBytes(fileSize)})]`);
          }
        }
        continue;
      }

      renderedParts.push(`[${t}]`);
    }

    const joinedRaw = rawParts.join("").trim();
    const authorText = Array.isArray(evt.message) ? joinedRaw : extractCleanAuthorText(joinedRaw);
    return {
      scopeKey,
      isGroup,
      groupId,
      platformMsgId,
      senderId,
      senderName,
      authorText,
      rawText: authorText,
      renderedText: renderedParts.join("").trim() || "[空消息]",
      mentionsSelf,
      mentionedUserIds: [...new Set(mentionedUserIds)],
      replyToMsgId,
      replyToSenderId,
      mediaIds,
      tsMs,
    };
  }

  private async handleRawEvent(rawJson: string): Promise<void> {
    let evt: Record<string, unknown>;
    try {
      evt = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      return;
    }

    const postType = String(evt.post_type ?? "");
    if (postType === "meta_event") {
      return;
    }

    if (postType === "message") {
      const parsed = await this.parseMessageEvent(evt);
      if (parsed) {
        this.emit("inboundMessage", parsed);
      }
      return;
    }

    // 社交申请事件（加好友申请 / 邀请本龙进新群）：仅提取纯净元数据上报主人私聊，绝不直接拼入群聊或自动唤醒执行留言指令
    if (postType === "request") {
      const reqType = String(evt.request_type ?? "");
      const subType = String(evt.sub_type ?? "");
      const flag = String(evt.flag ?? "").trim();
      const userId = String(evt.user_id ?? "").replace(/\D/g, "");
      const tsMs = typeof evt.time === "number" ? evt.time * 1000 : Date.now();
      const comment = sanitizeSocialComment(evt.comment);
      const selfQq = this.configMgr.snapshot.config.bot.self_qq;

      if (reqType === "friend" && flag && userId && userId !== selfQq) {
        const socialEvt: SocialRequestEvent = {
          kind: "friend",
          subType: "friend",
          flag,
          userId,
          groupId: "",
          comment,
          tsMs,
        };
        this.emit("socialRequest", socialEvt);
        return;
      }

      if (reqType === "group" && subType === "invite" && flag && userId) {
        const groupId = String(evt.group_id ?? "").replace(/\D/g, "");
        const invitedId = evt.invited_id !== undefined ? String(evt.invited_id ?? "").replace(/\D/g, "") : "";
        if (groupId && (!invitedId || invitedId === selfQq)) {
          const socialEvt: SocialRequestEvent = {
            kind: "group_invite",
            subType: "invite",
            flag,
            userId,
            groupId,
            comment,
            tsMs,
          };
          this.emit("socialRequest", socialEvt);
        }
        return;
      }
      return;
    }

    if (postType === "notice") {
      const noticeType = String(evt.notice_type ?? "");
      const subType = String(evt.sub_type ?? "");

      // 0. 群成员/进退群变动事件：立即失效群列表与对应群成员缓存，确保新进群秒级同步到列表
      if (noticeType === "group_increase" || noticeType === "group_decrease") {
        this.groupNameCache.fetchedAtMs = 0;
        const gid = String(evt.group_id ?? "").trim();
        if (gid) {
          this.groupMemberCache.delete(gid);
        }
      }

      // 1. 消息撤回事件：群撤回 & 私聊撤回
      if (noticeType === "group_recall") {
        const groupId = String(evt.group_id ?? "");
        const msgId = String(evt.message_id ?? "");
        if (groupId && msgId) {
          const recallEvt: RecallNoticeEvent = {
            scopeKey: `group:${groupId}`,
            isGroup: true,
            groupId,
            platformMsgId: msgId,
            userId: String(evt.user_id ?? ""),
            operatorId: String(evt.operator_id ?? ""),
          };
          this.emit("recall", recallEvt);
        }
        return;
      }

      if (noticeType === "friend_recall") {
        const userId = String(evt.user_id ?? "");
        const msgId = String(evt.message_id ?? "");
        if (userId && msgId) {
          const recallEvt: RecallNoticeEvent = {
            scopeKey: `private:${userId}`,
            isGroup: false,
            groupId: "",
            platformMsgId: msgId,
            userId,
            operatorId: userId,
          };
          this.emit("recall", recallEvt);
        }
        return;
      }

      // 2. 戳一戳本龙事件：转为虚拟直达互动消息
      if (noticeType === "notify" && subType === "poke") {
        const botCfg = this.configMgr.snapshot.config.bot;
        const selfQq = botCfg.self_qq;
        const targetId = String(evt.target_id ?? "");
        const senderId = String(evt.user_id ?? "");
        if (targetId === selfQq && senderId && senderId !== selfQq) {
          const groupId = evt.group_id ? String(evt.group_id) : "";
          const isGroup = Boolean(groupId);
          const scopeKey = isGroup ? `group:${groupId}` : `private:${senderId}`;
          const pokeMsg: ParsedInboundMessage = {
            scopeKey,
            isGroup,
            groupId,
            platformMsgId: `poke_${Date.now()}_${senderId}`,
            senderId,
            senderName: senderId,
            rawText: `（戳了戳${botCfg.primary_name}）`,
            renderedText: `[${senderId} 戳了戳${botCfg.primary_name}]`,
            mentionsSelf: true,
            mentionedUserIds: [],
            replyToMsgId: "",
            replyToSenderId: "",
            mediaIds: [],
            tsMs: Date.now(),
          };
          this.emit("inboundMessage", pokeMsg);
        }
      }
    }
  }
}
