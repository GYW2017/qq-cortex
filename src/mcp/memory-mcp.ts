import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ActiveTurnAuth } from "../guard/pre-tool-hook.ts";
import {
  backupMemoryFilesBeforeWrite,
  bumpMemoryFileRevision,
  extractPersonExistingForDistill,
  filterPersonMarkdownForScope,
  LAZY_OMISSION_RE,
  MEMORY_SOFT_LIMITS,
  splicePersonScopeSection,
} from "../memory/person-doc.ts";

export interface MemoryToolResult {
  ok: boolean;
  text: string;
}

const MAX_MEMORY_FILE_BYTES = 65_536;

function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function escapeFtsTrigramPhrase(term: string): string {
  return `"${term.replace(/"/g, '""')}"`;
}

export class MemoryMcpService {
  readonly memoryRoot: string;
  private readonly ownerQq: string;
  private readonly indexDb: DatabaseSync;
  private closed = false;

  constructor(memoryRoot: string, ownerQq: string, indexDbPath = ":memory:") {
    this.memoryRoot = path.resolve(memoryRoot);
    this.ownerQq = ownerQq;
    for (const sub of [
      "public/groups",
      "public/people",
      "public/surfing",
      "public/diary",
      "private",
      "review_pending",
    ]) {
      fs.mkdirSync(path.join(this.memoryRoot, sub), { recursive: true });
    }

    if (indexDbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(indexDbPath)), { recursive: true });
    }
    this.indexDb = new DatabaseSync(indexDbPath);
    this.indexDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS memory_docs (
        rel_path TEXT PRIMARY KEY,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        content TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
        rel_path UNINDEXED,
        content,
        tokenize = 'trigram'
      );
    `);
    this.syncIndex();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.indexDb.close();
    } catch {
      // ignore
    }
  }

  private normalizeRelPath(rawRel: string): string | null {
    const cleaned = rawRel.replace(/\\/g, "/").replace(/^\/+/, "").trim();
    if (!cleaned || cleaned.includes("\0")) return null;
    const target = path.resolve(this.memoryRoot, cleaned);
    const rel = path.relative(this.memoryRoot, target).replace(/\\/g, "/");
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
    return rel;
  }

  /** 按磁盘 .md 文件 (mtime_ms, size_bytes) 增量同步 SQLite FTS5 trigram 派生索引 */
  syncIndex(): { totalDocs: number; updated: number; removed: number } {
    if (this.closed) return { totalDocs: 0, updated: 0, removed: 0 };

    const diskFiles = new Map<string, { absPath: string; mtimeMs: number; sizeBytes: number }>();
    const walk = (dirRel: string) => {
      const absDir = path.join(this.memoryRoot, dirRel);
      if (!fs.existsSync(absDir)) return;
      for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
        const childRel = dirRel ? `${dirRel}/${ent.name}` : ent.name;
        if (ent.isDirectory()) {
          walk(childRel);
        } else if (ent.isFile() && ent.name.endsWith(".md")) {
          try {
            const absPath = path.join(this.memoryRoot, childRel);
            const st = fs.statSync(absPath);
            if (st.size <= MAX_MEMORY_FILE_BYTES * 2) {
              diskFiles.set(childRel, {
                absPath,
                mtimeMs: Math.round(st.mtimeMs),
                sizeBytes: st.size,
              });
            }
          } catch {
            // ignore transient file error
          }
        }
      }
    };
    walk("");

    const existingRows = this.indexDb
      .prepare("SELECT rel_path, mtime_ms, size_bytes FROM memory_docs")
      .all() as Array<{ rel_path: string; mtime_ms: number; size_bytes: number }>;

    const existingMap = new Map<string, { mtimeMs: number; sizeBytes: number }>();
    for (const r of existingRows) {
      existingMap.set(r.rel_path, { mtimeMs: Number(r.mtime_ms), sizeBytes: Number(r.size_bytes) });
    }

    const toUpsert: Array<{ rel: string; mtimeMs: number; sizeBytes: number; content: string }> = [];
    for (const [rel, info] of diskFiles) {
      const prev = existingMap.get(rel);
      if (!prev || prev.mtimeMs !== info.mtimeMs || prev.sizeBytes !== info.sizeBytes) {
        try {
          const content = fs.readFileSync(info.absPath, "utf8");
          toUpsert.push({ rel, mtimeMs: info.mtimeMs, sizeBytes: info.sizeBytes, content });
        } catch {
          // ignore
        }
      }
    }

    const toDelete: string[] = [];
    for (const rel of existingMap.keys()) {
      if (!diskFiles.has(rel)) {
        toDelete.push(rel);
      }
    }

    if (toUpsert.length === 0 && toDelete.length === 0) {
      return { totalDocs: diskFiles.size, updated: 0, removed: 0 };
    }

    const upsertDocStmt = this.indexDb.prepare(`
      INSERT INTO memory_docs (rel_path, mtime_ms, size_bytes, content)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(rel_path) DO UPDATE SET
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        content = excluded.content
    `);
    const deleteDocStmt = this.indexDb.prepare("DELETE FROM memory_docs WHERE rel_path = ?");
    const deleteFtsStmt = this.indexDb.prepare("DELETE FROM memory_fts WHERE rel_path = ?");
    const insertFtsStmt = this.indexDb.prepare(
      "INSERT INTO memory_fts (rel_path, content) VALUES (?, ?)",
    );

    this.indexDb.exec("BEGIN");
    try {
      for (const rel of toDelete) {
        deleteDocStmt.run(rel);
        deleteFtsStmt.run(rel);
      }
      for (const item of toUpsert) {
        upsertDocStmt.run(item.rel, item.mtimeMs, item.sizeBytes, item.content);
        deleteFtsStmt.run(item.rel);
        insertFtsStmt.run(item.rel, item.content);
      }
      this.indexDb.exec("COMMIT");
    } catch (err) {
      this.indexDb.exec("ROLLBACK");
      throw err;
    }

    return { totalDocs: diskFiles.size, updated: toUpsert.length, removed: toDelete.length };
  }

  private upsertSingleDocIndex(rel: string, absPath: string, content: string): void {
    if (this.closed) return;
    try {
      const st = fs.statSync(absPath);
      this.indexDb.exec("BEGIN");
      this.indexDb
        .prepare(
          `INSERT INTO memory_docs (rel_path, mtime_ms, size_bytes, content)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(rel_path) DO UPDATE SET
             mtime_ms = excluded.mtime_ms,
             size_bytes = excluded.size_bytes,
             content = excluded.content`,
        )
        .run(rel, Math.round(st.mtimeMs), st.size, content);
      this.indexDb.prepare("DELETE FROM memory_fts WHERE rel_path = ?").run(rel);
      this.indexDb
        .prepare("INSERT INTO memory_fts (rel_path, content) VALUES (?, ?)")
        .run(rel, content);
      this.indexDb.exec("COMMIT");
    } catch {
      try {
        this.indexDb.exec("ROLLBACK");
      } catch {}
    }
  }

  private checkAccess(
    turn: ActiveTurnAuth,
    relPosix: string,
    mode: "read" | "write",
  ): { allowed: boolean; reason?: string } {
    if (mode === "write" && !relPosix.endsWith(".md")) {
      return { allowed: false, reason: "仅允许读写 .md 格式的记忆文件" };
    }

    if (turn.scopeKey.startsWith("group:")) {
      const gid = turn.scopeKey.slice("group:".length);

      // 群聊绝对禁止访问任何私聊抽屉与待审目录
      if (relPosix.startsWith("private/") || relPosix === "private") {
        return { allowed: false, reason: "安全隔离拦截：群聊会话严禁读取或写入任何私聊记忆抽屉 (private/*)" };
      }
      if (relPosix.startsWith("review_pending/") || relPosix === "review_pending") {
        return { allowed: false, reason: "安全隔离拦截：群聊会话严禁访问待审核归属目录 (review_pending/*)" };
      }

      // 群聊只能读写自己群的 groups/<gid>.md 与 jargons_<gid>.md，不可串读其他群工作笔记
      if (relPosix.startsWith("public/groups/")) {
        const base = path.posix.basename(relPosix);
        const allowedGroupFiles = new Set([`${gid}.md`, `jargons_${gid}.md`]);
        if (!allowedGroupFiles.has(base)) {
          return { allowed: false, reason: `安全隔离拦截：当前群 (${gid}) 不可访问其他群专属记忆文件 "${base}"` };
        }
        if (mode === "write" && base !== `${gid}.md`) {
          return { allowed: false, reason: "黑话词典为只读索引，群聊工作记忆请写入本群主文件" };
        }
        return { allowed: true };
      }

      if (relPosix.startsWith("public/diary/")) {
        const diaryPrefix = `public/diary/${gid}/`;
        if (!relPosix.startsWith(diaryPrefix) || relPosix.slice(diaryPrefix.length).includes("/")) {
          return {
            allowed: false,
            reason: `安全隔离拦截：当前群 (${gid}) 仅允许访问本群专属日记目录 "public/diary/${gid}/<日期>.md"`,
          };
        }
        return { allowed: true };
      }

      if (mode === "read") {
        if (
          relPosix.startsWith("public/people/") ||
          relPosix.startsWith("public/surfing/")
        ) {
          return { allowed: true };
        }
        return { allowed: false, reason: `群聊不允许读取路径 "${relPosix}"` };
      }

      // mode === "write" in group
      if (relPosix.startsWith("public/people/")) {
        return { allowed: true };
      }
      return { allowed: false, reason: `群聊不允许写入路径 "${relPosix}"（热讯目录由系统自动维护）` };
    }

    if (turn.scopeKey.startsWith("private:")) {
      const uid = turn.scopeKey.slice("private:".length);
      const isOwner = uid === this.ownerQq;

      if (relPosix.startsWith("private/")) {
        const ownPrefix = `private/${uid}/`;
        const ownSingle = `private/${uid}.md`;
        if (!relPosix.startsWith(ownPrefix) && relPosix !== ownSingle) {
          return { allowed: false, reason: "安全隔离拦截：私聊会话仅允许访问当前对话对象自己的私聊记忆抽屉" };
        }
        return { allowed: true };
      }

      if (relPosix.startsWith("review_pending/")) {
        if (isOwner && mode === "read") {
          return { allowed: true };
        }
        return { allowed: false, reason: "待审记忆目录仅限主人私聊只读审阅" };
      }

      if (mode === "read" && relPosix.startsWith("public/")) {
        if (isOwner) {
          return { allowed: true };
        }
        // 非主人私聊严格禁止读取任何群专属笔记 (public/groups/*)、群日记 (public/diary/*) 或其他群友档案
        if (relPosix.startsWith("public/surfing/")) {
          return { allowed: true };
        }
        if (relPosix === `public/people/${uid}.md`) {
          return { allowed: true };
        }
        return {
          allowed: false,
          reason: "安全隔离拦截：私聊会话不可读取群聊工作笔记、群日记或其他群友档案",
        };
      }

      if (
        mode === "write" &&
        isOwner &&
        (relPosix.startsWith("public/people/") ||
          relPosix.startsWith("public/diary/") ||
          relPosix.startsWith("public/groups/"))
      ) {
        return { allowed: true };
      }

      return {
        allowed: false,
        reason: `私聊记忆请写入 "private/${uid}/notes.md"（禁止在私聊直接篡改公共群记忆）`,
      };
    }

    return { allowed: false, reason: "未知会话作用域" };
  }

  private filterContentForScope(relPosix: string, rawContent: string, scopeKey: string): string {
    if (relPosix.startsWith("public/people/")) {
      return filterPersonMarkdownForScope(rawContent, scopeKey, this.ownerQq);
    }
    return rawContent;
  }

  readMemory(turn: ActiveTurnAuth, rawPath: string): MemoryToolResult {
    const rel = this.normalizeRelPath(rawPath);
    if (!rel) return { ok: false, text: "无效的记忆相对路径" };
    const perm = this.checkAccess(turn, rel, "read");
    if (!perm.allowed) return { ok: false, text: perm.reason! };

    const abs = path.join(this.memoryRoot, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { ok: false, text: `记忆文件 "${rel}" 尚不存在` };
    }
    const rawContent = fs.readFileSync(abs, "utf8");
    const visible = this.filterContentForScope(rel, rawContent, turn.scopeKey);
    return { ok: true, text: visible.slice(0, MAX_MEMORY_FILE_BYTES) };
  }

  writeMemory(
    turn: ActiveTurnAuth,
    rawPath: string,
    content: string,
    mode: "overwrite" | "append" = "overwrite",
  ): MemoryToolResult {
    const rel = this.normalizeRelPath(rawPath);
    if (!rel) return { ok: false, text: "无效的记忆相对路径" };
    const perm = this.checkAccess(turn, rel, "write");
    if (!perm.allowed) return { ok: false, text: perm.reason! };

    if (turn.scopeKey.startsWith("group:") && rel.startsWith("public/diary/") && mode !== "append") {
      return {
        ok: false,
        text: "安全护栏：群聊会话写入本群日记仅允许使用 append 追加模式，禁止整份覆盖 (overwrite)",
      };
    }

    const cleanContent = String(content ?? "").trim();
    if (!cleanContent) return { ok: false, text: "写入内容不能为空" };
    if (mode === "overwrite" && LAZY_OMISSION_RE.test(cleanContent)) {
      return {
        ok: false,
        text: "写入被拦截：检测到“其余同上/略”等偷懒省略占位符，请写出完整内容或改用 append 模式",
      };
    }

    const abs = path.join(this.memoryRoot, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    const existingRaw = fs.existsSync(abs) ? fs.readFileSync(abs, "utf8") : "";

    let finalContent: string;
    const personMatch = /^public\/people\/(\d{5,20})\.md$/.exec(rel);
    if (personMatch && turn.scopeKey.startsWith("group:")) {
      // 群聊写入人物卡时：自动使用结构化分节解析器局部更新当前群专属小节 (## group:<gid>)，兼容旧版 "## 群 <gid>" 且绝不重复拷贝尾部小节！
      const qq = personMatch[1]!;
      let nextSectionBody = cleanContent;
      if (mode === "append" && existingRaw) {
        const prevSecBody = extractPersonExistingForDistill(existingRaw, turn.scopeKey).scopeNote.trim();
        nextSectionBody = prevSecBody ? `${prevSecBody}\n${cleanContent}` : cleanContent;
      }
      if (Buffer.byteLength(nextSectionBody, "utf8") > MEMORY_SOFT_LIMITS.personDocBytes) {
        return {
          ok: false,
          text: `人物卡单群印象小节上限为 ${MEMORY_SOFT_LIMITS.personDocBytes} bytes，请提炼浓缩后再使用 overwrite 更新本群小节`,
        };
      }
      finalContent = splicePersonScopeSection({
        existingRaw,
        qq,
        scopeKey: turn.scopeKey,
        nextScopeNote: nextSectionBody,
      });
    } else if (mode === "append" && existingRaw) {
      const trimmedPrev = existingRaw.trimEnd();
      finalContent = (trimmedPrev ? `${trimmedPrev}\n\n${cleanContent}` : cleanContent) + "\n";
    } else {
      finalContent = cleanContent + "\n";
    }

    if (Buffer.byteLength(finalContent, "utf8") > MAX_MEMORY_FILE_BYTES) {
      return {
        ok: false,
        text: `单个记忆文件上限为 64KB，请提炼浓缩后再使用 overwrite 模式覆盖写入`,
      };
    }

    if (existingRaw) {
      const backupRoot = path.join(this.memoryRoot, "..", "data", "backups", "memory_auto");
      backupMemoryFilesBeforeWrite(backupRoot, this.memoryRoot, [abs]);
    }

    const tmp = `${abs}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, finalContent, "utf8");
    fs.renameSync(tmp, abs);
    bumpMemoryFileRevision(abs);
    this.upsertSingleDocIndex(rel, abs, finalContent);
    return { ok: true, text: `已保存记忆至 ${rel}（${Buffer.byteLength(finalContent, "utf8")} bytes）` };
  }

  searchMemory(turn: ActiveTurnAuth, query: string, limit = 8): MemoryToolResult {
    const terms = [
      ...new Set(
        String(query ?? "")
          .trim()
          .toLowerCase()
          .split(/[\s,，、/]+/)
          .filter(Boolean),
      ),
    ];
    if (terms.length === 0) {
      return { ok: false, text: "搜索关键词不能为空" };
    }

    this.syncIndex();

    // 1. 通过 SQLite FTS5 trigram（≥3字词）与 memory_docs LIKE（1~2字短词及路径匹配）快速召回候选文档
    const candidateMap = new Map<string, string>();
    const ftsStmt = this.indexDb.prepare(
      `SELECT d.rel_path, d.content
       FROM memory_fts f
       JOIN memory_docs d ON d.rel_path = f.rel_path
       WHERE memory_fts MATCH ?`,
    );
    const likeStmt = this.indexDb.prepare(
      `SELECT rel_path, content
       FROM memory_docs
       WHERE LOWER(content) LIKE ? ESCAPE '\\' OR LOWER(rel_path) LIKE ? ESCAPE '\\'`,
    );
    const pathLikeStmt = this.indexDb.prepare(
      `SELECT rel_path, content
       FROM memory_docs
       WHERE LOWER(rel_path) LIKE ? ESCAPE '\\'`,
    );

    for (const term of terms) {
      const charLen = [...term].length;
      const likePat = `%${escapeLike(term)}%`;
      if (charLen >= 3) {
        try {
          const ftsRows = ftsStmt.all(escapeFtsTrigramPhrase(term)) as Array<{
            rel_path: string;
            content: string;
          }>;
          for (const r of ftsRows) {
            candidateMap.set(r.rel_path, r.content);
          }
          const pathRows = pathLikeStmt.all(likePat) as Array<{ rel_path: string; content: string }>;
          for (const r of pathRows) {
            candidateMap.set(r.rel_path, r.content);
          }
        } catch {
          const rows = likeStmt.all(likePat, likePat) as Array<{ rel_path: string; content: string }>;
          for (const r of rows) {
            candidateMap.set(r.rel_path, r.content);
          }
        }
      } else {
        const rows = likeStmt.all(likePat, likePat) as Array<{ rel_path: string; content: string }>;
        for (const r of rows) {
          candidateMap.set(r.rel_path, r.content);
        }
      }
    }

    // 2. 严格执行会话访问控制 + 人物卡跨群小节物理过滤后再打分提取摘要（确保其他群小节绝不被搜出泄露）
    const hits: Array<{ rel: string; score: number; snippet: string }> = [];
    for (const [rel, rawContent] of candidateMap) {
      if (!this.checkAccess(turn, rel, "read").allowed) continue;
      const visibleText = this.filterContentForScope(rel, rawContent, turn.scopeKey);
      const lower = visibleText.toLowerCase();
      let score = 0;
      let firstPos = -1;

      for (const term of terms) {
        const idx = lower.indexOf(term);
        const inPath = rel.toLowerCase().includes(term);
        if (idx >= 0 || inPath) {
          if (idx >= 0) {
            score += 2;
            if (firstPos < 0 || idx < firstPos) firstPos = idx;
          }
          if (inPath) {
            score += 2;
          }
        }
      }

      if (score > 0 && visibleText.trim()) {
        const start = firstPos >= 0 ? Math.max(0, firstPos - 40) : 0;
        const snippet = visibleText.slice(start, start + 180).replace(/\r?\n/g, " ").trim();
        hits.push({ rel, score, snippet });
      }
    }

    hits.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
    const top = hits.slice(0, Math.min(20, Math.max(1, limit)));
    if (top.length === 0) {
      return { ok: true, text: `未在当前会话可见记忆中检索到 "${query}"` };
    }
    return {
      ok: true,
      text: top.map((h) => `- [${h.rel}] ${h.snippet}`).join("\n"),
    };
  }
}
