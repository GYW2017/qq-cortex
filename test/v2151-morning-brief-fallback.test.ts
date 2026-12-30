import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { test } from "node:test";
import { ConfigManager } from "../src/config.ts";
import { RuntimeDB } from "../src/db.ts";
import {
  grokMorningDigestCommand,
  parseGrokMorningDigestResult,
} from "../src/drivers/grok-search.ts";
import {
  buildCompactMorningNews,
  GrokFeedSync,
  inspectTunnelLogHealth,
  splitLongDmChunks,
} from "../src/scheduler/grok-feed-sync.ts";

const SAMPLE_MORNING_DIGEST = `## 今日要闻

- **全国工业升级会议部署下一代超算集群与终端智能专项行动**：年度会议明确提出加快新一代通信与智算底座建设，推动人工智能赋能重点行业。
  - 为什么重要：明确了未来一年算力基础设施与行业应用落地的核心方向。
  - 来源：新华社 https://www.news.cn/tech/20261228/sample1.html
  - 时间：2026年12月28日
  - 确信度：已确认

- **欧洲能源监管机构发布冬季跨国电网韧性评估报告**：报告指出可再生能源并网比例创新高，但极端寒潮下仍需加强跨区调峰协同。
  - 为什么重要：直接影响欧洲制造业冬季电价与数据中心供电稳定性。
  - 来源：路透社 https://www.reuters.com/world/europe/grid-resilience-2026-12-28/
  - 时间：2026年12月28日
  - 确信度：多源

## AI 专题

- **开源社区发布新一代百万上下文多模态轻量推理框架**：新框架在单卡环境下实现长视频与复杂文档联合理解，推理吞吐提升显著。
  - 为什么重要：进一步降低了本地部署长上下文多模态智能体的硬件门槛。
  - 来源：Hugging Face https://huggingface.co/blog/multimodal-lite-2026
  - 时间：2026年12月28日
  - 确信度：已确认

- **国际标准组织发布生成式人工智能训练数据溯源指南**：指南提出了跨机构数据集授权标记与合规审计的技术参考规范。
  - 为什么重要：为大模型厂商与内容出版方提供了统一的合规对接标准。
  - 来源：未核实虚构源 https://unverified-fake-source.example.org/leak
  - 时间：2026年12月28日
  - 确信度：多源

## 值得继续看

- **全球云厂商明年资本开支节奏与推理芯片交付进展**（不确定度：中）：需持续观察一季度财报指引与供应链产能释放节奏。`;

test("inspectTunnelLogHealth detects prolonged edge disconnect and resets on recovery", () => {
  const baseMs = Date.parse("2026-12-28T01:45:00Z");
  const outageLog = [
    JSON.stringify({
      level: "info",
      connIndex: 0,
      time: "2026-12-27T15:58:05Z",
      message: "Registered tunnel connection",
    }),
    JSON.stringify({
      level: "info",
      connIndex: 0,
      time: "2026-12-27T19:15:50Z",
      message: "Lost connection with the edge",
    }),
    JSON.stringify({
      level: "error",
      connIndex: 0,
      error: "DialContext error: dial tcp 198.41.192.77:7844: i/o timeout",
      time: "2026-12-28T01:42:12Z",
      message: "Unable to establish connection with Cloudflare edge",
    }),
    JSON.stringify({
      level: "error",
      connIndex: 0,
      error: "DialContext error: dial tcp 198.41.192.77:7844: i/o timeout",
      time: "2026-12-28T01:42:37Z",
      message: "Connection terminated",
    }),
  ].join("\n");

  const health = inspectTunnelLogHealth(outageLog, baseMs);
  assert.equal(health.hasLogEntries, true);
  assert.equal(health.everRegistered, true);
  assert.equal(health.connected, false);
  assert.equal(health.activeConnections, 0);
  assert.ok(health.disconnectedDurationMs > 6 * 3600_000);
  assert.match(health.lastError, /7844: i\/o timeout/);

  const recoveredLog =
    outageLog +
    "\n" +
    JSON.stringify({
      level: "info",
      connIndex: 0,
      time: "2026-12-28T01:44:30Z",
      message: "Registered tunnel connection",
    });
  const recovered = inspectTunnelLogHealth(recoveredLog, baseMs);
  assert.equal(recovered.connected, true);
  assert.equal(recovered.activeConnections, 1);
  assert.equal(recovered.disconnectedDurationMs, 0);
  assert.equal(recovered.lastError, "");
});

test("parseGrokMorningDigestResult enforces backend WebSearch verification and scrubs unverified URLs", () => {
  const cmd = grokMorningDigestCommand("C:/tmp/demo", {
    proxy_url: "http://127.0.0.1:7890",
    no_proxy: "localhost,127.0.0.1",
  }, {
    excludeHeadlines: ["昨日旧闻标题A"],
    now: new Date("2026-12-28T00:20:00Z"),
  });
  assert.equal(cmd.env.HTTPS_PROXY, "http://127.0.0.1:7890");
  assert.ok(cmd.args.includes("web_search"));
  const userQueryArg = cmd.args[cmd.args.indexOf("-p") + 1]!;
  assert.match(userQueryArg, /## 今日要闻/);
  assert.match(userQueryArg, /## AI 专题/);
  assert.match(userQueryArg, /## 值得继续看/);
  assert.match(userQueryArg, /简讯：45~68字/);
  assert.match(userQueryArg, /Arabic numerals/);

  const streamStdout = [
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      tool_call: {
        function: {
          arguments: { variant: "WebSearch", backend: true },
          result: {
            success: {
              action: {
                type: "search",
                sources: [
                  { type: "url", url: "https://www.news.cn/tech/20261228/sample1.html" },
                  { type: "url", url: "https://www.reuters.com/world/europe/grid-resilience-2026-12-28/" },
                  { type: "url", url: "https://huggingface.co/blog/multimodal-lite-2026" },
                ],
              },
            },
          },
        },
      },
    }),
    JSON.stringify({
      type: "result",
      is_error: false,
      result:
        "我先按过去24至36小时检索国际与AI要闻，确认事实后再写入摘要。" + SAMPLE_MORNING_DIGEST,
    }),
  ].join("\n");

  const parsed = parseGrokMorningDigestResult(streamStdout);
  assert.equal(parsed.searchCount, 1);
  assert.equal(parsed.verifiedUrlCount, 3);
  assert.ok(parsed.digestMarkdown.startsWith("## 今日要闻"), parsed.digestMarkdown.slice(0, 80));
  assert.match(parsed.digestMarkdown, /https:\/\/www\.news\.cn\/tech\/20261228\/sample1\.html/);
  assert.doesNotMatch(parsed.digestMarkdown, /unverified-fake-source\.example\.org/);
  assert.doesNotMatch(parsed.digestMarkdown, /我先按过去24至36小时检索/);

  // Resilient fallback when xAI cloud overrides system prompt and model uses alternative section titles + bold-period bullets
  const altDigest = [
    "**核实早报 · 北京时间 2026年12月30日**",
    "",
    "### 政策与市场",
    "",
    "1. **四类贷款贴息政策明确延续实施至2027年底。** 财政部等部门联合发布通知扩大经办机构范围并覆盖生活性服务业。 来源：新华社 https://www.news.cn/tech/20261228/sample1.html",
    "2. **欧洲跨境电网互联韧性升级计划正式获批推进。** 多国能源监管机构签署联合备忘录以提升冬季极端天气跨区调峰能力。 来源：路透社 https://www.reuters.com/world/europe/grid-resilience-2026-12-28/",
    "3. **全国算力骨干网绿电直供试点扩容至十二个枢纽节点。** 新增节点统一执行可再生能源消纳比例考核与低时延互联标准。",
    "",
    "### 人工智能与前沿科技",
    "",
    "4. **轻量化多模态视觉语言模型开源发布并支持端侧实时推理。** 新架构显著降低显存占用并在文档图表理解基准测试取得突破。 来源：HuggingFace https://huggingface.co/blog/multimodal-lite-2026",
    "5. **主流开源推理引擎新增原生异步投机解码与前缀缓存复用优化。** 在高并发长上下文问答场景下吞吐率提升超过四成。",
  ].join("\n");
  const altStdout = [
    JSON.stringify({
      type: "tool_call",
      subtype: "completed",
      tool_call: {
        function: {
          arguments: { variant: "WebSearch", backend: true },
          result: {
            success: {
              action: {
                type: "search",
                sources: [
                  { type: "url", url: "https://www.news.cn/tech/20261228/sample1.html" },
                  { type: "url", url: "https://www.reuters.com/world/europe/grid-resilience-2026-12-28/" },
                  { type: "url", url: "https://huggingface.co/blog/multimodal-lite-2026" },
                ],
              },
            },
          },
        },
      },
    }),
    JSON.stringify({
      type: "result",
      is_error: false,
      result: altDigest,
    }),
  ].join("\n");
  const altParsed = parseGrokMorningDigestResult(altStdout);
  assert.ok(altParsed.digestMarkdown.startsWith("### 政策与市场"));

  const noSearchStdout = JSON.stringify({
    type: "result",
    is_error: false,
    result: SAMPLE_MORNING_DIGEST,
  });
  assert.throws(() => parseGrokMorningDigestResult(noSearchStdout), /未完成实时新闻检索/);
});

test("GrokFeedSync sends tunnel outage alert and runs local morning brief fallback once per day", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2151-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
    fs.copyFileSync(
      path.resolve("config/persona/agent.example.md"),
      path.join(tmpRoot, "config", "persona", "agent.example.md"),
    );
    fs.copyFileSync(
      path.resolve("config/persona/attention_rules.example.md"),
      path.join(tmpRoot, "config", "persona", "attention_rules.example.md"),
    );

    const feedPath = path.join(tmpRoot, "feed.json");
    const tunnelLogPath = path.join(tmpRoot, "tunnel.log");
    // 昨天 2026-12-27 07:54 北京时间的旧热讯
    const yesterdayTsSec = Date.parse("2026-12-26T23:54:00Z") / 1000;
    fs.writeFileSync(
      feedPath,
      JSON.stringify({
        surfing: [
          {
            ts: yesterdayTsSec,
            category: "今日热讯",
            title: "每日热讯播报",
            summary: "昨日摘要",
            full_content: "## 今日要闻\n- **昨日旧闻标题**：昨日详情。\n",
          },
        ],
        deliveries: [],
      }),
      "utf8",
    );
    fs.writeFileSync(
      tunnelLogPath,
      [
        JSON.stringify({
          level: "info",
          connIndex: 0,
          time: "2026-12-27T15:58:05Z",
          message: "Registered tunnel connection",
        }),
        JSON.stringify({
          level: "error",
          connIndex: 0,
          error: "DialContext error: dial tcp 198.41.192.77:7844: i/o timeout",
          time: "2026-12-27T19:16:09Z",
          message: "Connection terminated",
        }),
      ].join("\n"),
      "utf8",
    );

    const exampleToml = fs
      .readFileSync(path.resolve("config/config.example.toml"), "utf8")
      .replace("outbound_enabled = false", "outbound_enabled = true")
      .replace(/\[grok_sync\]\r?\nenabled = false/, "[grok_sync]\nenabled = true")
      .replace('feed_json_path = ""', `feed_json_path = "${feedPath.replace(/\\/g, "/")}"`)
      .replace(
        'tunnel_log_path = ""',
        `tunnel_log_path = "${tunnelLogPath.replace(/\\/g, "/")}"`,
      );
    fs.writeFileSync(path.join(tmpRoot, "config", "config.example.toml"), exampleToml, "utf8");

    const configMgr = new ConfigManager(tmpRoot, { preferExample: true, skipAgentMirrorSync: true });
    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const privateSent: Array<{ userId: string; text: string }> = [];
    const groupSent: Array<{ groupId: string; text: string }> = [];

    const mockOnebot = {
      async sendPrivateSegments(userId: string, segs: Array<{ type: string; data: { text?: string } }>) {
        privateSent.push({ userId, text: segs.map((s) => s.data.text ?? "").join("") });
        return { ok: true, messageId: "dm_1" };
      },
      async sendGroupSegments(groupId: string, segs: Array<{ type: string; data: { text?: string } }>) {
        groupSent.push({ groupId, text: segs.map((s) => s.data.text ?? "").join("") });
        return { ok: true, messageId: `grp_${groupSent.length}` };
      },
      async fetchGroupHistory() {
        return [];
      },
    };

    const mockDriver = {
      backend: "agy" as const,
      activeChatModel: "test-model",
      targetChatModel: "test-model",
      getQuotaSnapshot: () => null,
      pollQuota: async () => null,
      runTurn: async () => ({ replied: false, contextTokens: 0 }),
      runOneShotJson: async () => null,
      onConfigOrPersonaUpdated: () => {},
      shutdown: async () => {},
    };

    // 2026-12-28 08:25 北京时间 (00:25 UTC)
    let nowMs = Date.parse("2026-12-28T00:25:00Z");
    let generatorCalls = 0;

    const sync = new GrokFeedSync({
      configMgr,
      db,
      onebot: mockOnebot as never,
      driver: mockDriver as never,
      memoryRoot: path.join(tmpRoot, "memory"),
      stateDir: path.join(tmpRoot, "state"),
      nowFn: () => nowMs,
      generateMorningDigest: async () => {
        generatorCalls += 1;
        return {
          digestMarkdown: SAMPLE_MORNING_DIGEST,
          searchCount: 3,
          verifiedUrlCount: 4,
        };
      },
    });

    // 先同步一次旧 feed（不应推送昨日旧早报作为今日早报）
    await sync.syncFeedOnce();
    assert.equal(groupSent.length, 0);

    // 触发本机早报自动兜底
    const ranFirst = await sync.maybeRunLocalMorningBriefFallback();
    assert.equal(ranFirst, true);
    assert.equal(generatorCalls, 1);

    // 验证主人收到单屏精简版早报私聊，且两个目标群各收到 1 次精简版早报
    assert.ok(privateSent.some((m) => m.text.includes("【今日要闻】")));
    assert.equal(groupSent.length, 2);
    assert.deepEqual(
      groupSent.map((g) => g.groupId),
      ["200000001", "200000002"],
    );
    assert.ok(groupSent[0]!.text.includes("【今日要闻】"));
    assert.ok(fs.existsSync(path.join(tmpRoot, "memory", "public", "surfing", "group_brief_2026-12-28.md")));

    // 同一天再次轮询调用兜底，必须严格幂等跳过
    nowMs += 60_000;
    const ranSecond = await sync.maybeRunLocalMorningBriefFallback();
    assert.equal(ranSecond, false);
    assert.equal(generatorCalls, 1);
    assert.equal(groupSent.length, 2);

    // 验证长私聊分段工具
    const longChunks = splitLongDmChunks("段落一\n\n" + "甲".repeat(2000) + "\n\n" + "乙".repeat(2000), 2800);
    assert.equal(longChunks.length, 2);

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("GrokFeedSync supports pure-local Grok CLI morning brief mode with empty bridge_health_url and tunnel_log_path", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-pure-local-"));
  try {
    fs.mkdirSync(path.join(tmpRoot, "config", "persona"), { recursive: true });
    fs.copyFileSync(
      path.resolve("config/persona/agent.example.md"),
      path.join(tmpRoot, "config", "persona", "agent.example.md"),
    );
    fs.copyFileSync(
      path.resolve("config/persona/attention_rules.example.md"),
      path.join(tmpRoot, "config", "persona", "attention_rules.example.md"),
    );

    const exampleToml = fs
      .readFileSync(path.resolve("config/config.example.toml"), "utf8")
      .replace("outbound_enabled = false", "outbound_enabled = true")
      .replace(/\[grok_sync\]\r?\nenabled = false/, "[grok_sync]\nenabled = true");
    fs.writeFileSync(path.join(tmpRoot, "config", "config.example.toml"), exampleToml, "utf8");

    const configMgr = new ConfigManager(tmpRoot, { preferExample: true, skipAgentMirrorSync: true });
    assert.equal(configMgr.snapshot.config.grok_sync.bridge_health_url, "");
    assert.equal(configMgr.snapshot.config.grok_sync.tunnel_log_path, "");
    assert.equal(configMgr.snapshot.config.grok_sync.feed_json_path, "");
    assert.equal(configMgr.snapshot.config.grok_sync.local_brief_fallback_time, "08:00");

    const db = new RuntimeDB(path.join(tmpRoot, "runtime.sqlite"));
    const privateSent: string[] = [];
    const groupSent: string[] = [];
    const sync = new GrokFeedSync({
      configMgr,
      db,
      onebot: {
        async sendPrivateSegments(_uid: string, segs: Array<{ type: string; data: { text?: string } }>) {
          privateSent.push(segs.map((s) => s.data.text ?? "").join(""));
          return { ok: true, messageId: "dm_pure" };
        },
        async sendGroupSegments(gid: string) {
          groupSent.push(gid);
          return { ok: true, messageId: "grp_pure" };
        },
        async fetchGroupHistory() {
          return [];
        },
      } as never,
      driver: {
        backend: "agy" as const,
        activeChatModel: "test-model",
        targetChatModel: "test-model",
        getQuotaSnapshot: () => null,
        pollQuota: async () => null,
        runTurn: async () => ({ replied: false, contextTokens: 0 }),
        runOneShotJson: async () => null,
        onConfigOrPersonaUpdated: () => {},
        shutdown: async () => {},
      } as never,
      memoryRoot: path.join(tmpRoot, "memory"),
      stateDir: path.join(tmpRoot, "state"),
      nowFn: () => Date.parse("2026-12-28T00:05:00Z"), // 08:05 北京时间
      generateMorningDigest: async () => ({
        digestMarkdown: SAMPLE_MORNING_DIGEST,
        searchCount: 2,
        verifiedUrlCount: 3,
      }),
    });

    const ran = await sync.maybeRunLocalMorningBriefFallback();
    assert.equal(ran, true);
    assert.equal(privateSent.length, 1);
    assert.deepEqual(groupSent, ["200000001", "200000002"]);
    assert.ok(
      fs
        .readFileSync(path.join(tmpRoot, "memory", "public", "surfing", "today_index.md"), "utf8")
        .includes("2026-12-28 动态索引"),
    );

    db.close();
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("buildCompactMorningNews prefers Grok native - 简讯 lines (45-70 chars) and never glues orphan tail comma-fragments in fallback mode", () => {
  const nativeDigest = [
    "## 今日要闻",
    "- **乌兰巴托寺庙为 11 岁蒙古男童举行坐床仪式，中方敦促反对外部干涉**：乌兰巴托甘丹寺为一名在美国出生的 11 岁蒙古男童举行第十世哲布尊丹巴坐床仪式，中国外交部敦促蒙方恪守立场。",
    "  - 简讯：乌兰巴托甘丹寺为达赖认定的 11 岁美籍蒙古男童举行哲布尊丹巴坐床仪式（蒙政府官员未出席）；中方敦促蒙方认真对待中方立场，坚决反对外部干涉。",
    "  - 为什么重要：宗教仪式牵动地缘政治关系。",
    "  - 来源：路透社 https://www.reuters.com/world/china/sample",
    "",
    "## AI 专题",
    "- **谷歌披露两款 Gemini 4 模型代码在独立云测试环境被窃**：攻击者圣诞期间利用员工凭证漏洞侵入独立测试环境复制代码，未波及客户数据。",
    "  - 简讯：谷歌向美证监会披露：攻击者圣诞期间利用员工凭证漏洞侵入独立云测试环境，复制了 Gemini 4 Hydrogen 与 Carbon 代码，未波及用户或训练数据。",
    "  - 来源：路透社 https://www.reuters.com/technology/sample",
    "",
    "## 值得继续看",
    "- **也门穆哈空袭伤亡与曼德海峡航运**（不确定度：高）：胡塞方面称红海港口穆哈遇袭死亡人数已升至至少 28 人且仍在搜寻，各方说法尚未获独立核实。",
    "  - 简讯：胡塞方面称红海港口穆哈遇袭已致至少 28 人死亡，联军否认针对平民且伤亡尚未获独立核实，后续是否波及曼德海峡商船航运仍待观察。",
  ].join("\n");

  const compactNative = buildCompactMorningNews(nativeDigest);
  assert.match(compactNative, /1\. 乌兰巴托甘丹寺为达赖认定的 11 岁美籍蒙古男童举行哲布尊丹巴坐床仪式/);
  assert.match(compactNative, /1\. 谷歌向美证监会披露：攻击者圣诞期间利用员工凭证漏洞侵入独立云测试环境/);
  assert.match(compactNative, /1\. 胡塞方面称红海港口穆哈遇袭已致至少 28 人死亡/);
  assert.doesNotMatch(compactNative, /https?:\/\//);

  // Legacy/fallback digest without `- 简讯：` must NOT glue orphan tail fragments like "坚决反对外部势力干涉" or "未能独立核实"
  const legacyDigest = [
    "## 今日要闻",
    "- **蒙古坐床十一岁佛教领袖中方敦促反对外部干涉**：乌兰巴托甘丹寺为一在美国出生的11岁蒙古男童举行第十世哲布尊丹巴坐床仪式，该男童2023年获达赖喇嘛认定为转世。中国外交部29日敦促蒙古认真对待中方在达赖喇嘛问题上的立场，坚决反对外部势力干涉。",
    "## 值得继续看",
    "- **也门穆哈空袭伤亡与曼德海峡航运**（不确定度：高）：胡塞方面称红海港口穆哈遇袭死亡人数已升至至少28人且仍在搜寻，沙特支持的官员称打击对象是武装人员并否认针对平民，路透社表示未能独立核实，死亡数字与航运影响仍会变化。",
  ].join("\n");

  const compactLegacy = buildCompactMorningNews(legacyDigest);
  assert.doesNotMatch(compactLegacy, /反对外部干涉，坚决反对外部势力干涉/);
  assert.doesNotMatch(compactLegacy, /曼德海峡航运[，：]未能独立核实/);
  assert.match(compactLegacy, /也门穆哈空袭伤亡与曼德海峡航运：胡塞方面称红海港口穆哈遇袭死亡人数已升至至少28人/);
});

test("WebUI classic script src/webui/ui/app.js parses cleanly without top-level/sync await SyntaxError", () => {
  const appJs = fs.readFileSync(path.resolve("src/webui/ui/app.js"), "utf8");
  assert.doesNotThrow(() => new vm.Script(appJs, { filename: "app.js" }));
});
