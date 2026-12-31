import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import type { ActiveTurnAuth } from "../src/guard/pre-tool-hook.ts";
import { QqMcpService } from "../src/mcp/qq-mcp.ts";
import { CardInspector, extractWeChatArticleData } from "../src/qq/card-inspector.ts";

function makeSolidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf: Buffer): number => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer): Buffer => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([len, typeAndData, crc]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const rowBytes = 1 + width * 3;
  const raw = Buffer.alloc(rowBytes * height);
  for (let y = 0; y < height; y++) {
    const base = y * rowBytes;
    raw[base] = 0;
    for (let x = 0; x < width; x++) {
      raw[base + 1 + x * 3] = rgb[0];
      raw[base + 2 + x * 3] = rgb[1];
      raw[base + 3 + x * 3] = rgb[2];
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", Buffer.alloc(0))]);
}

test("v2.18.5-1: CardInspector parses >4.4MB WeChat Official Account HTML, extracts #js_content + msg_source_url, and persists full long Markdown", async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-wx-text-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const preInlineBundle = `var __INLINE_SCRIPT__ = "${"A".repeat(700_000)}";`;
  const postInlineBundle = `var __VUE_RUNTIME__ = "${"B".repeat(3_800_000)}";`;
  const clauses = Array.from(
    { length: 90 },
    (_, i) =>
      `<section><p><strong>第${i + 1}条</strong> 人工智能研发与提供者应当建立全生命周期风险监测、人工干预与透明告知机制，保障用户知情权与合法权益。</p></section>`,
  ).join("\n");

  const wechatHtml = `<!doctype html><html><head>
    <meta property="og:title" content="人工智能治理条例深度解读" />
    <script>${preInlineBundle}</script>
  </head><body>
    <h1 class="rich_media_title" id="activity-name"><span class="js_title_inner">人工智能治理条例深度解读（全文附条文）</span></h1>
    <a id="js_name">赛博法学观察</a>
    <script>
      var createTime = '2026-12-31 21:15';
      var msg_source_url = 'https://example.org/law/full-draft?chapter=1\\x26lang=zh#wechat_redirect';
    </script>
    <div class="rich_media_content" id="js_content" style="visibility: hidden; opacity: 0;">
      <div class="nested_box">${clauses}</div>
    </div>
    <div id="js_pc_qr_code">微信扫一扫关注该公众号（底部噪声不应混入正文）</div>
    <script>${postInlineBundle}</script>
  </body></html>`;

  assert.ok(Buffer.byteLength(wechatHtml, "utf8") > 4_400_000);

  const inspector = new CardInspector({
    agentHomeDir: tmpDir,
    hostLookup: async () => ["157.148.69.186"],
    fetchImpl: (async () =>
      new Response(wechatHtml, {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch,
  });

  const res = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://mp.weixin.qq.com/s/testLongTextArticle",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });

  assert.equal(res.ok, true, res.text);
  assert.match(res.text, /【微信公众号文章解析结果】/);
  assert.match(res.text, /标题：人工智能治理条例深度解读（全文附条文）/);
  assert.match(res.text, /公众号：赛博法学观察/);
  assert.match(res.text, /发布时间：2026-12-31 21:15/);
  assert.match(res.text, /「阅读原文」原链：https:\/\/example\.org\/law\/full-draft\?chapter=1&lang=zh/);
  assert.doesNotMatch(res.text, /微信扫一扫关注该公众号/);
  assert.ok(res.fullTextLocalPath && fs.existsSync(res.fullTextLocalPath));
  const savedMd = fs.readFileSync(res.fullTextLocalPath!, "utf8");
  assert.match(savedMd, /第1条/);
  assert.match(savedMd, /第90条/);
});

test("v2.18.5-2: Pure-image WeChat post filters thin banners, builds 2x2 sheets, registers session media_ids, and detects captcha/deleted states cleanly", async (t) => {
  // 1. Captcha & deleted states
  const captchaParsed = extractWeChatArticleData(
    `<html><body><div class="wappoc_appmsgcaptcha">环境异常，完成验证后即可继续访问</div></body></html>`,
    "mp.weixin.qq.com",
  );
  assert.equal(captchaParsed.isWeChatArticle, true);
  assert.match(captchaParsed.blockedReason ?? "", /环境安全验证页/);

  const deletedParsed = extractWeChatArticleData(
    `<html><body><div class="weui-msg">该内容已被发布者删除</div></body></html>`,
    "mp.weixin.qq.com",
  );
  assert.equal(deletedParsed.isWeChatArticle, true);
  assert.match(deletedParsed.blockedReason ?? "", /已被发布者删除/);

  // 2. Pure-image WeChat post (1 thin banner + 5 A4 document pages -> 5 substantial pages -> 2 sheets / registered media_ids)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-wx-imgpost-"));
  fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
  fs.cpSync(
    path.resolve("config", "config.example.toml"),
    path.join(tmpRoot, "config", "config.toml"),
  );
  fs.cpSync(
    path.resolve("config", "persona", "agent.example.md"),
    path.join(tmpRoot, "config", "persona", "agent.md"),
  );
  fs.cpSync(
    path.resolve("config", "persona", "attention_rules.example.md"),
    path.join(tmpRoot, "config", "persona", "attention_rules.md"),
  );

  const configMgr = new ConfigManager(tmpRoot, { skipAgentMirrorSync: true });
  const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
  t.after(() => {
    db.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  const pagePng = makeSolidPng(240, 340, [248, 250, 252]);
  const pageTags = [
    `<img data-ratio="0.13" data-w="1080" data-src="http://mmbiz.qpic.cn/mmbiz_png/banner/640?wx_fmt=png" />`,
    ...Array.from(
      { length: 9 },
      (_, i) =>
        `<img data-ratio="1.47" data-w="1080" data-src="https://mmbiz.qpic.cn/mmbiz_png/page_${i + 1}/640?wx_fmt=png&amp;from=appmsg" />`,
    ),
  ].join("\n");

  const pureImageHtml = `<!doctype html><html><body>
    <h1 id="activity-name">草案全文（纯图长文版）</h1>
    <a id="js_name">安远测试号</a>
    <script>${`var __BUNDLE__ = "${"X".repeat(900_000)}";`}</script>
    <div id="js_content">${pageTags}<p>点击阅读原文，查看草案原文</p></div>
  </body></html>`;

  const agentHomeDir = path.join(tmpRoot, "agent-home");
  let bannerFetched = false;
  const inspector = new CardInspector({
    agentHomeDir,
    rootDir: tmpRoot,
    getPythonBin: () => process.env.QQ_CORTEX_PYTHON_BIN || "python",
    hostLookup: async () => ["157.148.69.186"],
    fetchImpl: (async (urlInput: string | URL | Request) => {
      const u = String(urlInput);
      if (u.includes("mp.weixin.qq.com")) {
        return new Response(pureImageHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (u.includes("/banner/")) {
        bannerFetched = true;
      }
      return new Response(new Uint8Array(pagePng), {
        status: 200,
        headers: { "content-type": "image/png" },
      });
    }) as typeof fetch,
  });

  const qqMcp = new QqMcpService({
    configMgr,
    db,
    onebot: {} as never,
    mediaResolver: {} as never,
    stickersDir: path.join(tmpRoot, "stickers"),
    cardInspector: inspector,
  });
  qqMcp.setHeavyTaskManager({} as never);

  const turn: ActiveTurnAuth = {
    scopeKey: "group:200000001",
    turnId: "turn_wx_img_1",
    procGen: "pg_1",
    conversationId: "conv_1",
    isGroup: true,
    triggerMsgId: "101",
    triggeredByHumanAt: true,
    targetIsPeerBot: false,
    webSearchCount: 0,
    usedBrowserSubagent: false,
    outboundChars: 0,
    outboundBubbles: 0,
    configVersion: 1,
    cancelled: false,
  };

  const out = await qqMcp.inspectCard(turn, { url: "https://mp.weixin.qq.com/s/pureImageDraft" });
  assert.equal(out.ok, true, out.text);
  assert.equal(bannerFetched, false, "Thin decorative header banner (ratio 0.13) should be skipped");
  assert.match(out.text, /纯图版公众号页面已落盘（原帖共 9 张正文图/);
  assert.match(out.text, /多页长图防超时派单指引/);
  assert.match(out.text, /img_card_[0-9a-f]+_01/);
});
