import fs from "node:fs";
import path from "node:path";
import {
  readMachineSealedOrMigratePlainStringSync,
  writeMachineSealedStringSync,
} from "../security/machine-seal.ts";

export interface QqMusicTrack {
  id: number;
  mid: string;
  mediaMid: string;
  title: string;
  subtitle: string;
  singer: string;
  singerMid: string;
  album: string;
  albumMid: string;
  isVip: boolean;
  jumpUrl: string;
  coverUrl: string;
}

export interface QqMusicResolvedCard {
  track: QqMusicTrack;
  audioUrl: string;
  hasDirectStream: boolean;
  usedAlternateFreeStream: boolean;
}

export interface QqMusicCookieStatus {
  configured: boolean;
  maskedUin: string;
  hasMusicKey: boolean;
  updatedAtMs: number;
}

const QQ_MUSICU_URL = "https://u.y.qq.com/cgi-bin/musicu.fcg";
const QQ_SMARTBOX_URL = "https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg";
const DEFAULT_COVER_URL = "https://y.gtimg.cn/mediastyle/global/img/album_300.png";
const DEFAULT_UA = "Mozilla/5.0";

function normalizeMatchText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[《》〈〉「」『』【】()（）[\]\s·.,，。!！?？'’"“”\-_/\\]+/g, "")
    .trim();
}

function maskUin(uin: string): string {
  const clean = uin.trim();
  if (!clean) return "";
  if (clean.length <= 4) return `${clean[0] ?? "*"}***`;
  return `${clean.slice(0, 3)}***${clean.slice(-2)}`;
}

function buildCoverUrl(albumMid: string, singerMid: string): string {
  if (albumMid && /^[a-zA-Z0-9]+$/.test(albumMid)) {
    return `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`;
  }
  if (singerMid && /^[a-zA-Z0-9]+$/.test(singerMid)) {
    return `https://y.gtimg.cn/music/photo_new/T001R300x300M000${singerMid}.jpg`;
  }
  return DEFAULT_COVER_URL;
}

function parseRawTrack(raw: Record<string, unknown>): QqMusicTrack | null {
  const mid = String(raw.mid ?? raw.songmid ?? "").trim();
  if (!mid || !/^[a-zA-Z0-9]+$/.test(mid)) return null;

  const id = Number(raw.id ?? raw.songid ?? 0) || 0;
  const title = String(raw.name ?? raw.title ?? raw.songname ?? "").trim();
  if (!title) return null;

  const subtitle = String(raw.subtitle ?? "").trim();
  const singersRaw = Array.isArray(raw.singer) ? (raw.singer as Array<Record<string, unknown>>) : [];
  const singer =
    singersRaw
      .map((s) => String(s?.name ?? "").trim())
      .filter(Boolean)
      .join("/") || String(raw.singer_name ?? "未知歌手").trim();
  const singerMid = String(singersRaw[0]?.mid ?? "").trim();

  const albumObj = (raw.album ?? {}) as Record<string, unknown>;
  const album = String(albumObj.name ?? raw.albumname ?? "").trim();
  const albumMid = String(albumObj.mid ?? raw.albummid ?? "").trim();

  const fileObj = (raw.file ?? {}) as Record<string, unknown>;
  const mediaMid = String(fileObj.media_mid ?? mid).trim() || mid;

  const payObj = (raw.pay ?? {}) as Record<string, unknown>;
  const isVip = Number(payObj.pay_play ?? raw.pay_play ?? 0) === 1;

  return {
    id,
    mid,
    mediaMid,
    title,
    subtitle,
    singer,
    singerMid,
    album,
    albumMid,
    isVip,
    jumpUrl: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
    coverUrl: buildCoverUrl(albumMid, singerMid),
  };
}

function parseCookiePairs(cookieStr: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of cookieStr.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k && v) {
      map.set(k, v);
    }
  }
  return map;
}

export class QqMusicService {
  private readonly cookieFilePath: string;
  private readonly fetchImpl: typeof fetch;

  constructor(stateDir: string, fetchImpl: typeof fetch = fetch) {
    this.cookieFilePath = path.join(path.resolve(stateDir), "qqmusic_cookie.secret");
    this.fetchImpl = fetchImpl;
  }

  getCookieStatus(): QqMusicCookieStatus {
    try {
      if (!fs.existsSync(this.cookieFilePath)) {
        return { configured: false, maskedUin: "", hasMusicKey: false, updatedAtMs: 0 };
      }
      const raw = readMachineSealedOrMigratePlainStringSync(
        this.cookieFilePath,
        "qqmusic-cookie",
      )?.trim();
      if (!raw) {
        return { configured: false, maskedUin: "", hasMusicKey: false, updatedAtMs: 0 };
      }
      const st = fs.statSync(this.cookieFilePath);
      const auth = this.extractAuthFromCookie(raw);
      return {
        configured: true,
        maskedUin: maskUin(auth.uin),
        hasMusicKey: Boolean(auth.authst),
        updatedAtMs: st.mtimeMs,
      };
    } catch {
      return { configured: false, maskedUin: "", hasMusicKey: false, updatedAtMs: 0 };
    }
  }

  saveCookie(input: string): { ok: boolean; status?: QqMusicCookieStatus; error?: string } {
    const cleaned = input
      .trim()
      .replace(/^cookie\s*:\s*/i, "")
      .replace(/[\r\n]+/g, " ")
      .trim();

    if (!cleaned) {
      return { ok: false, error: "Cookie 内容不能为空（如需清空请点击清除按钮）" };
    }
    if (cleaned.length > 16384) {
      return { ok: false, error: "Cookie 长度超出限制" };
    }
    const pairs = parseCookiePairs(cleaned);
    if (pairs.size === 0) {
      return { ok: false, error: "Cookie 格式无效，请粘贴 y.qq.com 请求头中的 key=value; 串" };
    }

    try {
      writeMachineSealedStringSync(this.cookieFilePath, cleaned, "qqmusic-cookie");
    } catch (err) {
      return {
        ok: false,
        error: `本机凭据加密密封失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return { ok: true, status: this.getCookieStatus() };
  }

  clearCookie(): void {
    try {
      if (fs.existsSync(this.cookieFilePath)) {
        fs.rmSync(this.cookieFilePath, { force: true });
      }
    } catch {
      // ignore
    }
  }

  private extractAuthFromCookie(rawCookie: string): {
    cookieHeader: string;
    uin: string;
    authst: string;
  } {
    const pairs = parseCookiePairs(rawCookie);
    const rawUin =
      pairs.get("uin") ||
      pairs.get("qqmusic_uin") ||
      pairs.get("o_cookie") ||
      pairs.get("wxuin") ||
      pairs.get("p_uin") ||
      "";
    const uin = rawUin.replace(/^[oO]+/, "").replace(/^0+/, "").replace(/\D/g, "") || "10000";
    const authst = pairs.get("qm_keyst") || pairs.get("qqmusic_key") || "";
    return {
      cookieHeader: rawCookie,
      uin,
      authst,
    };
  }

  private loadAuth(): { cookieHeader: string; uin: string; authst: string } {
    try {
      if (fs.existsSync(this.cookieFilePath)) {
        const raw = readMachineSealedOrMigratePlainStringSync(
          this.cookieFilePath,
          "qqmusic-cookie",
        )?.trim();
        if (raw) {
          return this.extractAuthFromCookie(raw);
        }
      }
    } catch {
      // ignore
    }
    return { cookieHeader: "", uin: "10000", authst: "" };
  }

  private buildHeaders(cookieHeader = ""): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Referer: "https://y.qq.com/",
      "User-Agent": DEFAULT_UA,
    };
    if (cookieHeader) {
      headers.Cookie = cookieHeader;
    }
    return headers;
  }

  /** 搜索 QQ 音乐官方曲库，返回去重后的候选歌曲列表 */
  async searchSongs(query: string, limit = 6): Promise<QqMusicTrack[]> {
    const cleanQuery = query.trim();
    if (!cleanQuery) return [];
    const pageSize = Math.min(15, Math.max(6, limit * 2));

    // 1. 主通道：u.y.qq.com Desktop Search CGI
    try {
      const body = {
        comm: { ct: "19", cv: "1859", uin: "0" },
        req: {
          module: "music.search.SearchCgiService",
          method: "DoSearchForQQMusicDesktop",
          param: {
            grp: 1,
            num_per_page: pageSize,
            page_num: 1,
            query: cleanQuery,
            search_type: 0,
          },
        },
      };
      const resp = await this.fetchImpl(QQ_MUSICU_URL, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
      if (resp.ok) {
        const json = (await resp.json()) as {
          req?: { data?: { body?: { song?: { list?: Array<Record<string, unknown>> } } } };
        };
        const rawList = json.req?.data?.body?.song?.list ?? [];
        const parsed: QqMusicTrack[] = [];
        const seenMids = new Set<string>();
        for (const item of rawList) {
          const track = parseRawTrack(item);
          if (track && !seenMids.has(track.mid)) {
            seenMids.add(track.mid);
            parsed.push(track);
          }
          if (Array.isArray(item.grp)) {
            for (const sub of item.grp as Array<Record<string, unknown>>) {
              const subTrack = parseRawTrack(sub);
              if (subTrack && !seenMids.has(subTrack.mid)) {
                seenMids.add(subTrack.mid);
                parsed.push(subTrack);
              }
            }
          }
        }
        if (parsed.length > 0) {
          return parsed.slice(0, Math.max(limit, 12));
        }
      }
    } catch {
      // fall through to smartbox fallback
    }

    // 2. 备用通道：smartbox_new.fcg + 单曲详情补全封面
    try {
      const url = `${QQ_SMARTBOX_URL}?format=json&inCharset=utf-8&outCharset=utf-8&key=${encodeURIComponent(cleanQuery)}`;
      const resp = await this.fetchImpl(url, {
        headers: {
          Referer: "https://y.qq.com/",
          "User-Agent": DEFAULT_UA,
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!resp.ok) return [];
      const json = (await resp.json()) as {
        data?: {
          song?: {
            itemlist?: Array<{ id?: string; mid?: string; name?: string; singer?: string }>;
          };
        };
      };
      const items = json.data?.song?.itemlist ?? [];
      const out: QqMusicTrack[] = [];
      for (const it of items.slice(0, limit)) {
        const mid = String(it.mid ?? "").trim();
        if (!mid) continue;
        const detailed = await this.getTrackByMid(mid);
        if (detailed) {
          out.push(detailed);
        } else if (it.name) {
          out.push({
            id: Number(it.id ?? 0) || 0,
            mid,
            mediaMid: mid,
            title: String(it.name).trim(),
            subtitle: "",
            singer: String(it.singer ?? "未知歌手").trim(),
            singerMid: "",
            album: "",
            albumMid: "",
            isVip: false,
            jumpUrl: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
            coverUrl: DEFAULT_COVER_URL,
          });
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  /** 按 songmid 查询单曲精确详情（含高清专辑封面与付费标记） */
  async getTrackByMid(mid: string): Promise<QqMusicTrack | null> {
    const cleanMid = mid.trim();
    if (!/^[a-zA-Z0-9]{8,24}$/.test(cleanMid)) return null;

    try {
      const body = {
        comm: { ct: 24, cv: 0 },
        songinfo: {
          module: "music.pf_song_detail_svr",
          method: "get_song_detail_yqq",
          param: { song_type: 0, song_mid: cleanMid },
        },
      };
      const resp = await this.fetchImpl(QQ_MUSICU_URL, {
        method: "POST",
        headers: this.buildHeaders(),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });
      if (!resp.ok) return null;
      const json = (await resp.json()) as {
        songinfo?: { data?: { track_info?: Record<string, unknown> } };
      };
      const trackInfo = json.songinfo?.data?.track_info;
      return trackInfo ? parseRawTrack(trackInfo) : null;
    } catch {
      return null;
    }
  }

  /** 从候选曲目中挑选最契合点歌意图的正版原曲（默认规避伴奏/DJ/铃声，除非用户明确点名） */
  pickBestTrack(
    candidates: QqMusicTrack[],
    rawQuery: string,
    preferredSinger?: string,
  ): QqMusicTrack | null {
    if (candidates.length === 0) return null;

    const qLower = rawQuery.toLowerCase();
    const wantsInst = /伴奏|纯音乐|inst|instrumental|消音|卡拉ok/i.test(qLower);
    const wantsDj = /\bdj\b|remix|慢摇|蹦迪|串烧/i.test(qLower);
    const wantsLive = /\blive\b|现场|演唱会/i.test(qLower);
    const normSingerHint = preferredSinger ? normalizeMatchText(preferredSinger) : "";
    const normQuery = normalizeMatchText(rawQuery);

    let best = candidates[0]!;
    let bestScore = -Infinity;

    candidates.forEach((t, idx) => {
      // 保留原始搜索相关性基础分
      let score = Math.max(0, 30 - idx * 4);
      const fullTitle = `${t.title} ${t.subtitle} ${t.album}`.toLowerCase();
      const normTitle = normalizeMatchText(t.title);
      const normSinger = normalizeMatchText(t.singer);

      if (!wantsInst && /伴奏|instrumental|消音版|纯音乐版|卡拉ok/i.test(fullTitle)) {
        score -= 60;
      }
      if (!wantsDj && /\bdj\b|remix|慢摇版|串烧/i.test(fullTitle)) {
        score -= 40;
      }
      if (!wantsLive && /\(live\)|（live）|现场版|演唱会版/i.test(fullTitle)) {
        score -= 15;
      }
      if (/铃声|片段|试听版/.test(fullTitle)) {
        score -= 45;
      }

      if (normSingerHint) {
        if (normSinger.includes(normSingerHint) || normSingerHint.includes(normSinger)) {
          score += 35;
        } else {
          score -= 20;
        }
      } else if (normSinger && normQuery.includes(normSinger)) {
        score += 22;
      }

      if (normTitle && (normQuery === normTitle || normQuery.includes(normTitle))) {
        score += 18;
      }

      // 优先挑选带正式专辑封面的版本作为卡片主体
      if (t.albumMid) {
        score += 12;
      }

      if (score > bestScore) {
        bestScore = score;
        best = t;
      }
    });

    return best;
  }

  /**
   * 为选定歌曲解析可在 QQ 聊天窗内点击 ▶ 直接播放的音频流：
   * 1. 若歌曲本身免费，或已配置绿钻 Cookie，直接取该 mid 的高可用音频流；
   * 2. 若歌曲本身为 VIP 且未配 Cookie，自动在同一批候选里查找同名同歌手的免费音源流作为播放源；
   * 3. 若均无直链，优雅回退至歌曲详情页 URL（SnowLuma 依然能签出正规官方 QQ 音乐卡片，点击卡片直达 QQ 音乐 App）。
   */
  async resolveCardPayload(
    primary: QqMusicTrack,
    candidates: QqMusicTrack[] = [],
  ): Promise<QqMusicResolvedCard> {
    const normPrimaryTitle = normalizeMatchText(primary.title);
    const normPrimarySinger = normalizeMatchText(primary.singer);

    const sameSongAlternates = candidates.filter((c) => {
      if (c.mid === primary.mid) return false;
      if (normalizeMatchText(c.title) !== normPrimaryTitle) return false;
      const cSinger = normalizeMatchText(c.singer);
      if (!cSinger || (!cSinger.includes(normPrimarySinger) && !normPrimarySinger.includes(cSinger))) {
        return false;
      }
      const combined = `${c.title} ${c.subtitle}`.toLowerCase();
      if (/伴奏|instrumental|\bdj\b|remix|铃声/i.test(combined)) {
        return false;
      }
      return true;
    });

    const tracksToProbe = [primary, ...sameSongAlternates.slice(0, 3)];
    const auth = this.loadAuth();

    try {
      const guid = "1000000000";
      const comm: Record<string, unknown> = {
        uin: Number(auth.uin) || 10000,
        format: "json",
        ct: 24,
        cv: 0,
      };
      if (auth.authst) {
        comm.authst = auth.authst;
      }

      const body = {
        req_0: {
          module: "vkey.GetVkeyServer",
          method: "CgiGetVkey",
          param: {
            guid,
            songmid: tracksToProbe.map((t) => t.mid),
            filename: tracksToProbe.map((t) => `C400${t.mediaMid || t.mid}.m4a`),
            songtype: tracksToProbe.map(() => 0),
            uin: auth.uin || "10000",
            loginflag: 1,
            platform: "20",
          },
        },
        comm,
      };

      const resp = await this.fetchImpl(QQ_MUSICU_URL, {
        method: "POST",
        headers: this.buildHeaders(auth.cookieHeader),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(8_000),
      });

      if (resp.ok) {
        const json = (await resp.json()) as {
          req_0?: {
            data?: {
              sip?: string[];
              midurlinfo?: Array<{ songmid?: string; purl?: string }>;
            };
          };
        };
        const sips = (json.req_0?.data?.sip ?? []).filter((s) => typeof s === "string" && s.startsWith("http"));
        const baseSip = sips[0] || "https://ws.stream.qqmusic.qq.com/";
        const prefix = baseSip.endsWith("/") ? baseSip : `${baseSip}/`;
        const infoList = json.req_0?.data?.midurlinfo ?? [];
        const purlByMid = new Map<string, string>();
        for (const item of infoList) {
          const m = String(item.songmid ?? "").trim();
          const p = String(item.purl ?? "").trim();
          if (m && p) {
            purlByMid.set(m, p.startsWith("http") ? p : `${prefix}${p.replace(/^\/+/, "")}`);
          }
        }

        const primaryStream = purlByMid.get(primary.mid);
        if (primaryStream) {
          return {
            track: primary,
            audioUrl: primaryStream,
            hasDirectStream: true,
            usedAlternateFreeStream: false,
          };
        }

        for (const alt of sameSongAlternates) {
          const altStream = purlByMid.get(alt.mid);
          if (altStream) {
            return {
              track: primary,
              audioUrl: altStream,
              hasDirectStream: true,
              usedAlternateFreeStream: true,
            };
          }
        }
      }
    } catch {
      // fall back cleanly to jumpUrl
    }

    return {
      track: primary,
      audioUrl: primary.jumpUrl,
      hasDirectStream: false,
      usedAlternateFreeStream: false,
    };
  }
}
