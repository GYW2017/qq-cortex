import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CardInspector,
  fetchViaLocalHttpProxy,
  normalizeCardTargetUrl,
  parseGitHubTarget,
  PINNED_FOREIGN_PROXY_DOMAINS,
} from "../src/qq/card-inspector.ts";

test("v2.18.9-1: Overseas proxy domain allowlist routes GitHub/Reddit/HuggingFace/arXiv via local proxy, keeps unlisted domains direct-only, and sanitizes proxy socket errors", async (t) => {
  for (const host of [
    "github.com",
    "githubusercontent.com",
    "huggingface.co",
    "reddit.com",
    "arxiv.org",
    "wikipedia.org",
    "stackoverflow.com",
    "npmjs.com",
    "pypi.org",
    "crates.io",
  ]) {
    assert.ok(
      PINNED_FOREIGN_PROXY_DOMAINS.includes(host as never),
      `Expected ${host} in PINNED_FOREIGN_PROXY_DOMAINS`,
    );
  }

  // Trailing CJK punctuation glued to pasted URLs must be stripped cleanly
  assert.equal(
    normalizeCardTargetUrl("看看这个https://github.com/example/demo-repo，挺有意思！"),
    "https://github.com/example/demo-repo",
  );

  // Proxy connection failure must NOT leak configured proxy IP or port in error text
  const closedSrv = net.createServer();
  await new Promise<void>((r) => closedSrv.listen(0, "127.0.0.1", r));
  const closedPort = (closedSrv.address() as net.AddressInfo).port;
  await new Promise<void>((r) => closedSrv.close(() => r()));

  await assert.rejects(
    () =>
      fetchViaLocalHttpProxy(
        "https://github.com/example/demo",
        `http://127.0.0.1:${closedPort}`,
        { signal: AbortSignal.timeout(3000) },
      ),
    (err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      assert.ok(msg.includes("本地代理连接失败"), `Unexpected message: ${msg}`);
      assert.ok(!msg.includes(String(closedPort)), `Must not leak proxy port in error: ${msg}`);
      return true;
    },
  );

  // Verify HTTP proxy routing is invoked for whitelisted overseas domains (e.g. reddit.com),
  // while unlisted domains strictly attempt pinned direct lookup (never proxy fallback).
  const proxiedRequests: string[] = [];
  const mockHttpProxy = http.createServer((req, res) => {
    proxiedRequests.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end("<html><head><title>Reddit Thread</title></head><body><main><p>Overseas community discussion content loaded cleanly via local proxy.</p></main></body></html>");
  });
  await new Promise<void>((r) => mockHttpProxy.listen(0, "127.0.0.1", r));
  const proxyPort = (mockHttpProxy.address() as net.AddressInfo).port;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2189-proxy-"));
  t.after(async () => {
    await new Promise<void>((r) => mockHttpProxy.close(() => r()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const directLookups: string[] = [];
  const inspector = new CardInspector({
    agentHomeDir: tmpDir,
    getProxyUrl: () => `http://127.0.0.1:${proxyPort}`,
    hostLookup: async (hostname: string) => {
      directLookups.push(hostname);
      if (hostname === "reddit.com") {
        // Fake-IP benchmark range allowed ONLY for pinned foreign proxy domains
        return ["198.18.0.55"];
      }
      throw new Error(`ENOTFOUND_DIRECT_ONLY:${hostname}`);
    },
  });

  const redditRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "http://reddit.com/r/LocalLLaMA/comments/abc123/test/",
    maxWatchDurationSec: 120,
    maxWatchBytes: 5 * 1024 * 1024,
  });
  assert.equal(redditRes.ok, true, redditRes.text);
  assert.ok(redditRes.text.includes("Overseas community discussion content"));
  assert.equal(proxiedRequests.length, 1);

  // Unlisted long-tail domain MUST NOT route through proxy!
  const unlistedRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "http://unlisted-longtail-domain.invalid/post/1",
    maxWatchDurationSec: 120,
    maxWatchBytes: 5 * 1024 * 1024,
  });
  assert.equal(unlistedRes.ok, false);
  assert.ok(unlistedRes.text.includes("ENOTFOUND_DIRECT_ONLY:unlisted-longtail-domain.invalid"));
  assert.equal(proxiedRequests.length, 1, "Unlisted domain must never touch local proxy");
});

test("v2.18.9-2: GitHub deep inspector parses repo README+tree, survives 403 API rate-limit via raw+HTML fallback, extracts blob #L anchors, commit .patch diffs, PRs, and guides SPA empty shells to qq_browser_game", async (t) => {
  assert.equal(parseGitHubTarget("https://github.com/trending"), null);
  assert.deepEqual(parseGitHubTarget("https://github.com/acme/workbench"), {
    kind: "repo",
    owner: "acme",
    repo: "workbench",
    refAndPath: "",
    canonicalUrl: "https://github.com/acme/workbench",
  });
  const blobTarget = parseGitHubTarget("https://github.com/acme/workbench/blob/main/src/core.ts#L2-L4");
  assert.equal(blobTarget?.kind, "blob");
  if (blobTarget?.kind === "blob") {
    assert.deepEqual(blobTarget.lineRange, { start: 2, end: 4 });
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "qq-cortex-v2189-gh-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const longArchitectureReadme =
    "# Multi-Agent Workbench\n\nA modular multi-agent orchestration workbench.\n\n" +
    Array.from({ length: 140 }, (_, i) => `## Module ${i + 1}\nDetailed architecture specification line for module ${i + 1}.`).join("\n\n");

  let simulateApiRateLimit = false;
  const inspector = new CardInspector({
    agentHomeDir: tmpDir,
    hostLookup: async () => ["93.184.216.34"],
    fetchImpl: (async (urlInput: string | URL | Request) => {
      const u = String(urlInput);

      if (u === "https://api.github.com/repos/acme/workbench") {
        if (simulateApiRateLimit) {
          return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
            status: 403,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(
          JSON.stringify({
            full_name: "acme/workbench",
            description: "Visual orchestration workbench for multi-agent pipelines",
            stargazers_count: 1280,
            forks_count: 96,
            open_issues_count: 7,
            language: "TypeScript",
            license: { spdx_id: "MIT" },
            default_branch: "main",
            pushed_at: "2027-01-02T15:00:00Z",
            topics: ["multi-agent", "orchestration"],
            homepage: "https://workbench.example.org",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (u.startsWith("https://api.github.com/repos/acme/workbench/contents")) {
        return new Response(
          JSON.stringify([
            { name: "package.json", type: "file", size: 1200 },
            { name: "src", type: "dir" },
            { name: "README.md", type: "file", size: 6800 },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (u.startsWith("https://api.github.com/repos/acme/workbench/readme")) {
        if (simulateApiRateLimit) {
          return new Response("rate limit", { status: 403 });
        }
        return new Response(longArchitectureReadme, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      if (u === "https://raw.githubusercontent.com/acme/workbench/HEAD/README.md") {
        return new Response(longArchitectureReadme, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      if (u === "https://github.com/acme/workbench") {
        return new Response(
          `<html><head><title>GitHub - acme/workbench: Fallback HTML description</title><meta property="og:description" content="Fallback HTML description"/></head><body><article class="markdown-body"><h1>Multi-Agent Workbench</h1></article></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      if (u === "https://github.com/acme/workbench/raw/main/src/core.ts") {
        const code = [
          "import { EventEmitter } from 'node:events';",
          "export function runCoordinator() {",
          "  return 'COORDINATOR_READY_42';",
          "}",
          "export const VERSION = '1.0.0';",
        ].join("\n");
        return new Response(code, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      if (u === "https://github.com/acme/workbench/commit/a1b2c3d4e5.patch") {
        const patch = [
          "From a1b2c3d4e5f60000000000000000000000000000 Mon Sep 17 00:00:00 2001",
          "From: Dev Author <dev@example.org>",
          "Subject: [PATCH] fix: guard task scheduler deadlock",
          "",
          "diff --git a/src/core.ts b/src/core.ts",
          "--- a/src/core.ts",
          "+++ b/src/core.ts",
          "@@ -1,3 +1,4 @@",
          "+const MAX_CONCURRENCY = 4;",
        ].join("\n");
        return new Response(patch, {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        });
      }

      if (u === "https://api.github.com/repos/acme/workbench/issues/18") {
        return new Response(
          JSON.stringify({
            number: 18,
            title: "feat: support DAG parallel fan-out",
            state: "open",
            user: { login: "alice" },
            created_at: "2027-01-01T10:00:00Z",
            comments: 1,
            labels: [{ name: "enhancement" }],
            body: "Implements parallel DAG worker fan-out with cancellation.",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://api.github.com/repos/acme/workbench/issues/18/comments?per_page=8") {
        return new Response(
          JSON.stringify([
            {
              user: { login: "bob" },
              created_at: "2027-01-01T12:00:00Z",
              body: "LGTM, benchmarks show 3.2x speedup!",
            },
          ]),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (u === "https://api.github.com/repos/acme/workbench/pulls/18") {
        return new Response(
          JSON.stringify({
            merged: false,
            draft: false,
            changed_files: 5,
            additions: 240,
            deletions: 31,
            head: { label: "alice:dag-fanout" },
            base: { label: "acme:main" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }

      if (u === "https://spa-demo.example.org/") {
        return new Response(
          `<!doctype html><html><head><title>Pure SPA App</title></head><body><div id="root"></div><script type="module" src="/assets/index.js"></script></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }

      return new Response("Not Found", { status: 404 });
    }) as typeof fetch,
  });

  // 1) Repo full inspection + full README persistence
  const repoRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://github.com/acme/workbench",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });
  assert.equal(repoRes.ok, true);
  assert.ok(repoRes.text.includes("【GitHub 仓库深度解析结果】"));
  assert.ok(repoRes.text.includes("⭐ 1280 Stars"));
  assert.ok(repoRes.text.includes("📁 src/"));
  assert.ok(repoRes.text.includes("📄 package.json"));
  assert.ok(repoRes.fullTextLocalPath && fs.existsSync(repoRes.fullTextLocalPath));
  const persistedMd = fs.readFileSync(repoRes.fullTextLocalPath!, "utf8");
  assert.ok(persistedMd.includes("## Module 140"));

  // 2) API 403 rate-limit graceful fallback via raw.githubusercontent.com + HTML
  simulateApiRateLimit = true;
  const fallbackRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://github.com/acme/workbench",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });
  simulateApiRateLimit = false;
  assert.equal(fallbackRes.ok, true);
  assert.ok(fallbackRes.text.includes("Fallback HTML description"));
  assert.ok(fallbackRes.text.includes("Multi-Agent Workbench"));

  // 3) Blob source file with #L2-L4 anchor
  const blobRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://github.com/acme/workbench/blob/main/src/core.ts#L2-L4",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });
  assert.equal(blobRes.ok, true);
  assert.ok(blobRes.text.includes("【链接锚点指定代码段 L2-L4】"));
  assert.ok(blobRes.text.includes("COORDINATOR_READY_42"));

  // 4) Commit .patch unified diff
  const commitRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://github.com/acme/workbench/commit/a1b2c3d4e5",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });
  assert.equal(commitRes.ok, true);
  assert.ok(commitRes.text.includes("【GitHub Commit 补丁解析结果】"));
  assert.ok(commitRes.text.includes("+const MAX_CONCURRENCY = 4;"));

  // 5) Pull Request metadata + comments
  const prRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://github.com/acme/workbench/pull/18",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });
  assert.equal(prRes.ok, true);
  assert.ok(prRes.text.includes("【GitHub Pull Request 解析结果】"));
  assert.ok(prRes.text.includes("alice:dag-fanout -> acme:main"));
  assert.ok(prRes.text.includes("benchmarks show 3.2x speedup!"));

  // 6) SPA empty shell proactively guides model to invoke qq_browser_game
  const spaRes = await inspector.inspect({
    scopeKey: "group:200000001",
    url: "https://spa-demo.example.org/",
    maxWatchDurationSec: 120,
    maxWatchBytes: 10 * 1024 * 1024,
  });
  assert.equal(spaRes.ok, true);
  assert.ok(spaRes.text.includes("qq_browser_game"));
});
