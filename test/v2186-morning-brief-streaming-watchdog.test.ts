import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  grokMorningDigestCommand,
  grokQuotaResetWatchCommand,
  grokSearchCommand,
  grokXSearchCommand,
  parseGrokMorningDigestResult,
  runStreamingGrokCliProcess,
} from "../src/drivers/grok-search.ts";

test("v2.18.6-1: Grok CLI command builders resolve absolute --cwd on relative rootDir and include morning brief search budget rule", () => {
  const net = { proxy_url: "http://127.0.0.1:18080", no_proxy: "localhost,127.0.0.1" };
  const c1 = grokMorningDigestCommand(".", net);
  const c2 = grokSearchCommand(".", net, "test");
  const c3 = grokXSearchCommand(".", net, { query: "test" });
  const c4 = grokQuotaResetWatchCommand(".", net);

  for (const c of [c1, c2, c3, c4]) {
    assert.equal(path.isAbsolute(c.cwd), true, `Expected absolute cwd, got: ${c.cwd}`);
    const cwdIdx = c.args.indexOf("--cwd");
    assert.ok(cwdIdx >= 0);
    assert.equal(c.args[cwdIdx + 1], c.cwd);
  }

  const pIdx = c1.args.indexOf("-p");
  assert.ok(pIdx >= 0);
  assert.match(c1.args[pIdx + 1]!, /SEARCH BUDGET & SPEED RULE/);
});

test("v2.18.6-2: runStreamingGrokCliProcess resets idle watchdog on active stream chunks, counts tool events, and salvages completed assistant digest before total cap", async () => {
  // 1. Active stream chunks every 120ms across 420ms MUST succeed even with idleTimeoutMs = 240ms
  const activeScript = [
    `const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`,
    `console.log(JSON.stringify({ type: "tool_call", subtype: "completed", tool_call: { function: { arguments: { variant: "WebSearch", backend: true }, result: { success: { action: { type: "search", sources: [{ type: "url", url: "https://example.com/a" }] } } } } } }));`,
    `await sleep(120);`,
    `console.log(JSON.stringify({ type: "tool_call", subtype: "completed", tool_call: { function: { arguments: { variant: "WebSearch", backend: true }, result: { success: { action: { type: "search", sources: [{ type: "url", url: "https://example.com/b" }] } } } } } }));`,
    `await sleep(120);`,
    `console.log(JSON.stringify({ type: "result", is_error: false, result: "ok" }));`,
  ].join("\n");

  const okRes = await runStreamingGrokCliProcess({
    bin: process.execPath,
    args: ["--input-type=module", "-e", activeScript],
    cwd: os.tmpdir(),
    env: process.env,
    idleTimeoutMs: 260,
    maxTotalTimeoutMs: 2000,
  });
  assert.equal(okRes.timedOutKind, "none");
  assert.equal(okRes.exitCode, 0);
  assert.equal(okRes.observedToolEvents, 2);

  // 2. Genuinely stalled process after 1 tool event triggers idle timeout cleanly and preserves observedToolEvents
  const stalledScript = [
    `console.log(JSON.stringify({ type: "tool_call", subtype: "completed" }));`,
    `setTimeout(() => {}, 10000);`,
  ].join("\n");

  const idleRes = await runStreamingGrokCliProcess({
    bin: process.execPath,
    args: ["--input-type=module", "-e", stalledScript],
    cwd: os.tmpdir(),
    env: process.env,
    idleTimeoutMs: 220,
    maxTotalTimeoutMs: 2000,
  });
  assert.equal(idleRes.timedOutKind, "idle");
  assert.equal(idleRes.observedToolEvents, 1);

  // 3. Complete assistant digest streamed just before total ceiling can still be parsed without loss
  const fullAssistantDigest = [
    "## 今日要闻",
    "- **全球多国算力基础设施投资创年度新高，清洁能源配套同步提速**：多国能源与科技部门联合发布最新年度基建进展报告，新型数据中心绿电直供比例显著提升。",
    "  - 简讯：多国联合发布年度算力基建进展报告，新型数据中心清洁能源直供比例显著提升，配套电网投资创下新高。",
    "  - 为什么重要：缓解大规模算力扩张的能耗瓶颈。",
    "  - 来源：ExampleNews https://example.com/news-1",
    "  - 时间：2027年01月02日",
    "  - 确信度：已确认",
    "",
    "## AI 专题",
    "- **新一代开源多模态推理模型发布并开放完整评测基准**：研发团队同步公布技术报告与权重下载，在长文档与视觉推理评测中表现亮眼。",
    "  - 简讯：新一代开源多模态推理模型正式开放权重下载与完整评测基准，在长文档和多图视觉理解任务中表现亮眼。",
    "  - 为什么重要：降低本地与私有化多模态部署门槛。",
    "  - 来源：ExampleAI https://example.com/news-2",
    "  - 时间：2027年01月02日",
    "  - 确信度：多源",
    "",
    "## 值得继续看",
    "- **主要经济体人工智能立法草案进入公开征求意见阶段**（不确定度：中）：草案聚焦分级分类监管与高风险场景人工接管机制，细则落地节奏仍待观察。",
    "  - 简讯：主要经济体人工智能立法草案进入公开征求意见阶段，聚焦分级监管与人工干预机制，实施细则有待后续明确。",
  ].join("\n");

  const salvageScript = [
    `console.log(JSON.stringify({ type: "tool_call", subtype: "completed", tool_call: { function: { arguments: { variant: "WebSearch", backend: true }, result: { success: { action: { type: "search", sources: [{ type: "url", url: "https://example.com/news-1" }, { type: "url", url: "https://example.com/news-2" }] } } } } } }));`,
    `console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: ${JSON.stringify(fullAssistantDigest)} }] } }));`,
    `setTimeout(() => {}, 10000);`,
  ].join("\n");

  const salvageRes = await runStreamingGrokCliProcess({
    bin: process.execPath,
    args: ["--input-type=module", "-e", salvageScript],
    cwd: os.tmpdir(),
    env: process.env,
    idleTimeoutMs: 2000,
    maxTotalTimeoutMs: 280,
  });
  assert.equal(salvageRes.timedOutKind, "total");
  const parsed = parseGrokMorningDigestResult(salvageRes.stdout);
  assert.equal(parsed.searchCount, 1);
  assert.equal(parsed.verifiedUrlCount, 2);
  assert.match(parsed.digestMarkdown, /## 今日要闻/);
});
