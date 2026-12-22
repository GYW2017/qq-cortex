import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { searchImages } from "../src/drivers/image-search.ts";

const endpoint = "https://api.openverse.org/v1/images/";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const hit = (n: number) => ({
  id: "20000000-0000-4000-8000-" + String(n).padStart(12, "0"),
  title: "小熊猫 " + n, creator: "摄影师", license: "by-sa", license_version: "4.0",
  mature: false, unstable__sensitivity: [],
  thumbnail: "https://localhost/admin", foreign_landing_url: "https://example.test/unsafe",
});
const photo = () => new Response(png, { headers: { "content-type": "image/png" } });

function setup(t: TestContext, fetchImpl: typeof fetch) {
  const dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), "bot-image-search-"));
  t.after(() => dir.remove());
  const controller = new AbortController();
  const requests: { url: string; options?: RequestInit }[] = [];
  t.mock.method(globalThis, "fetch", (url: string, options?: RequestInit) => {
    requests.push({ url, options });
    return fetchImpl(url, options);
  });
  return {
    requests, root: dir.path, controller,
    run: (scope = "group:123", query = "小熊猫") => searchImages(dir.path, scope, query, controller.signal),
  };
}

test("image search uses only Openverse, keeps credit metadata and deduplicates safe results in scope", async t => {
  const results = [
    { ...hit(1), id: "../unsafe" }, { ...hit(2), mature: true },
    { ...hit(3), unstable__sensitivity: ["sensitive_image"] },
    { ...hit(4), title: "NSFW" }, hit(5), hit(5), hit(6),
  ];
  const { root, requests, run } = setup(t, async url => String(url).includes("?")
    ? Response.json({ results }) : photo());
  const { files, text, credits } = await run();
  assert.deepEqual(credits, ["摄影师 · CC BY-SA 4.0 · https://openverse.org/image/" + hit(5).id]);
  assert.equal(files.length, 1);
  assert.equal(path.dirname(files[0]), path.join(fs.realpathSync(root), "media_cache", "group_123"));
  assert.match(path.basename(files[0]), /^search_[a-f0-9-]+\.png$/);
  assert.deepEqual(fs.readFileSync(files[0]), png);
  assert.deepEqual(JSON.parse(text), { provider: "Openverse", images: [{
    title: "小熊猫 5", creator: "摄影师", license: "CC BY-SA 4.0", source: "https://openverse.org/image/" + hit(5).id,
  }] });
  assert.deepEqual(requests.map(r => r.url), [
    endpoint + "?q=" + encodeURIComponent("小熊猫") + "&mature=false&page_size=12",
    endpoint + hit(5).id + "/thumb/", endpoint + hit(6).id + "/thumb/",
  ]);
  for (const { options } of requests) {
    assert.equal(options?.redirect, "error");
    assert.equal(options?.credentials, "omit");
    assert.ok(options?.signal);
  }
});

test("image search bounds the number of downloads and files", async t => {
  let n = 0;
  const { requests, run } = setup(t, async url => String(url).includes("?")
    ? Response.json({ results: Array.from({length: 12}, (_, i) => hit(i)) })
    : new Response(Buffer.concat([png, Buffer.from([++n])]), { headers: { "content-type": "image/png" } }));
  const { files, text } = await run("private:123");
  assert.equal(new Set(files).size, 3);
  assert.equal(JSON.parse(text).images.length, 3);
  assert.equal(requests.length, 4);
});

test("image search rejects redirection, oversized streams and spoofed content without exposing HTTP errors", async t => {
  const responses = [
    Response.redirect("https://localhost/secret"),
    new Response(png, { headers: { "Content-Type": "image/jpeg" } }),
    new Response(png, { headers: { "Content-Type": "text/html" } }),
    new Response(png, { headers: { "Content-Type": "image/png", "Content-Length": "999999999" } }),
    new Response(new Uint8Array(4 * 1024 * 1024 + 1), { headers: { "Content-Type": "image/png" } }),
  ];
  const { requests, run, root } = setup(t, async url => {
    if (String(url).includes("?")) return Response.json({ results: Array.from({length: 8}, (_, i) => hit(i)) });
    const response = responses.shift();
    if (!response) throw new Error("provider secret");
    return response;
  });
  await assert.rejects(run(), { message: "本次未从公开图库取得可用图片" });
  assert.equal(requests.length, 7);
  assert.deepEqual(fs.readdirSync(root), []);
});

test("cancelling a partially completed search removes its files and stops all later fetches", async t => {
  const { requests, run, root, controller } = setup(t, async input => {
    if (String(input).includes("?")) return Response.json({ results: [hit(1), hit(2), hit(3)] });
    if (String(input).includes(hit(2).id)) controller.abort(new Error("internal details"));
    return photo();
  });
  await assert.rejects(run(), { name: "AbortError", message: "搜图已取消" });
  assert.deepEqual(fs.readdirSync(path.join(root, "media_cache", "group_123")), []);
  await assert.rejects(run(), { name: "AbortError" });
  assert.equal(requests.length, 3);
});

test("image search blocks restricted keywords, malformed scopes and cache junctions", async t => {
  const { requests, run, root } = setup(t, async url => String(url).includes("?")
    ? Response.json({ results: [hit(1)] }) : photo());
  await assert.rejects(run("group:123", "NSFW"));
  await assert.rejects(run("group:123/../group_456"));
  assert.equal(requests.length, 0);
  const other = path.join(root, "other");
  fs.mkdirSync(other);
  fs.symlinkSync(other, path.join(root, "media_cache"), "junction");
  await assert.rejects(run(), { message: "本次未从公开图库取得可用图片" });
  assert.deepEqual(fs.readdirSync(other), []);
});
