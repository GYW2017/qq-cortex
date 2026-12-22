import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { scopeToSafeDir } from "../config.ts";
import { containsUnsafeImageTerms, detectValidImageBufferExt, extToMimeType } from "../drawing/image-provider.ts";

const ENDPOINT = "https://api.openverse.org/v1/images/";
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_IMAGES = 3;
const entrySchema = z.object({
  id: z.string().uuid(),
  mature: z.literal(false),
  unstable__sensitivity: z.array(z.string()).max(0).optional(),
  title: z.string().nullish(),
  creator: z.string().nullish(),
  license: z.string().regex(/^(?:by(?:-nc)?(?:-nd|-sa)?|cc0|pdm)$/),
  license_version: z.string().regex(/^\d\.\d$/).nullish(),
});

// Only construct requests from the fixed Openverse endpoint and a validated UUID.
// Never dereference a search hit's URL, thumbnail, landing page or creator link.
async function download(url: string, signal: AbortSignal, image: boolean) {
  const limit = image ? MAX_IMAGE_BYTES : 512 * 1024;
  const response = await fetch(url, {
    headers: { "User-Agent": "NeonDragonBot/2.0 (QQ chat bot image lookup, Node.js)" },
    redirect: "error", credentials: "omit",
    signal: AbortSignal.any([signal, AbortSignal.timeout(image ? 8000 : 15000)]),
  });
  const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() ?? "";
  const valid = image ? ["image/jpeg", "image/png", "image/webp"].includes(mime) : mime === "application/json";
  if (!response.ok || !response.body || !valid || Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error("无效的图库响应");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error("图库响应超出大小限制");
      chunks.push(value);
    }
    return { mime, bytes: Buffer.concat(chunks, size) };
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function label(value?: string | null) {
  return (value ?? "").normalize("NFKC").replace(/https?:\/\/\S+|[\p{Cc}\p{Cf}<>\[\]\\]/giu, " ")
    .replace(/\s+/g, " ").trim().slice(0, 96);
}

async function scopedCache(home: string, scope: string) {
  let dir = await fs.realpath(home);
  for (const name of ["media_cache", scopeToSafeDir(scope)]) {
    dir = path.join(dir, name);
    await fs.mkdir(dir, { recursive: true });
    if ((await fs.lstat(dir)).isSymbolicLink() || await fs.realpath(dir) !== dir) {
      throw new Error("图片缓存路径无效");
    }
  }
  return dir;
}

// The caller has already checked public keywords and charged the search budget.
export async function searchImages(
  agentHomeDir: string, scopeKey: string, query: string, signal: AbortSignal,
): Promise<{ text: string; files: string[]; credits?: string[] }> {
  const files: string[] = [];
  const images: Array<{ title: string; creator: string; license: string; source: string }> = [];
  try {
    signal.throwIfAborted();
    if (!/^(group|private):[\w-]+$/.test(scopeKey) || !query.trim() || containsUnsafeImageTerms(query)) {
      throw new Error("不支持此搜图请求");
    }
    const params = new URLSearchParams({ q: query, mature: "false", page_size: "12" });
    const { bytes } = await download(ENDPOINT + "?" + params, signal, false);
    const { results } = z.object({ results: z.array(z.unknown()).max(12) }).parse(JSON.parse(bytes.toString("utf8")));
    const ids = new Set<string>();
    const hashes = new Set<string>();
    for (const candidate of results) {
      signal.throwIfAborted();
      if (files.length >= MAX_IMAGES || ids.size >= 6) break;
      const parsed = entrySchema.safeParse(candidate);
      if (!parsed.success) continue;
      const { id, title, creator, license, license_version } = parsed.data;
      if (ids.has(id) || containsUnsafeImageTerms(label(title) + " " + label(creator))) continue;
      ids.add(id);
      const image = await download(ENDPOINT + id + "/thumb/", signal, true).catch(() => null);
      signal.throwIfAborted();
      if (!image || image.bytes.length < 32) continue;
      const ext = detectValidImageBufferExt(image.bytes);
      if (!ext || extToMimeType(ext) !== image.mime) continue;
      const hash = createHash("sha256").update(image.bytes).digest("hex");
      if (hashes.has(hash)) continue;
      hashes.add(hash);

      const dir = await scopedCache(agentHomeDir, scopeKey);
      const file = path.join(dir, "search_" + randomUUID() + "." + ext);
      const handle = await fs.open(file, "wx", 0o600);
      files.push(file);
      try {
        await handle.writeFile(image.bytes, { signal });
      } finally {
        await handle.close();
      }
      const name = license.startsWith("by") ? "CC " + license.toUpperCase() : license.toUpperCase();
      images.push({
        title: label(title), creator: label(creator),
        license: [name, license_version].filter(Boolean).join(" "),
        source: "https://openverse.org/image/" + id,
      });
    }
    signal.throwIfAborted();
    if (!files.length) throw new Error("未找到可用图片");
    const credits = images.map(({creator, license, source}) =>
      [creator || "作者未标注", license, source].join(" · "));
    return { text: JSON.stringify({ provider: "Openverse", images }), files, credits };
  } catch {
    await Promise.allSettled(files.map(file => fs.unlink(file)));
    // Do not surface filesystem paths, public query strings, proxy URLs or HTTP errors.
    if (signal.aborted) throw new DOMException("搜图已取消", "AbortError");
    throw new Error("本次未从公开图库取得可用图片");
  }
}
