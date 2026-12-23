import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  backupMemoryFilesBeforeWrite,
  bumpMemoryFileRevision,
  withMemoryPathLock,
} from "./person-doc.ts";

export interface MemoryNoiseCandidateLine {
  lineNumber: number;
  text: string;
}

export interface MemoryNoiseFileReport {
  relPath: string;
  revision: string;
  candidates: MemoryNoiseCandidateLine[];
}

export interface MemoryNoiseScanResult {
  scannedFiles: number;
  totalCandidates: number;
  files: MemoryNoiseFileReport[];
}

export interface MemoryNoiseCleanRequestItem {
  relPath: string;
  revision: string;
  lineNumbers?: number[];
}

/**
 * 识别误混入长期记忆 Markdown 抽屉中的「一次性工程/工具施工流水」：
 * 如后台分身任务号、内部轮次 ID、MCP 工具函数调用名、编译测试命令输出、配额百分比播报等。
 */
const OPERATIONAL_NOISE_LINE_RE =
  /(?:#task_[a-z0-9_-]{4,}|\b(?:hvcb|bgcb|almturn)_[a-z0-9_-]{4,}\b|\b(?:sandbox_run_script|qq_dispatch_task|qq_draw_fallback|qq_prepare_media|qq_prepare_file|qq_send_private_file|tsc\s+--noEmit|npm\s+(?:run|test)|exitCode\s*=\s*\d+)\b|后台重活分身|派了?(?:后台)?(?:小)?分身.*(?:处理|拆帧|重绘|跑脚本)|沙箱脚本(?:执行|运行)(?:成功|未成功|失败)|(?:5h|周|Gemini|Claude)\s*配额(?:剩余|回血|重置)\s*\d+(?:\.\d+)?%|\[(?:系统通知流水|工具播报流水):)/i;

function computeSha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function resolveSafeMarkdownPath(memoryRoot: string, rawRel: string): { abs: string; rel: string } {
  const root = path.resolve(memoryRoot);
  const cleaned = String(rawRel ?? "").replace(/\\/g, "/").replace(/^\/+/, "").trim();
  if (!cleaned || !cleaned.endsWith(".md") || cleaned.includes("\0")) {
    throw new Error(`无效的记忆文件路径: "${rawRel}"`);
  }
  const abs = path.resolve(root, cleaned);
  const rel = path.relative(root, abs).replace(/\\/g, "/");
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`禁止越界访问记忆目录外路径: "${rawRel}"`);
  }
  return { abs, rel };
}

export function extractOperationalNoiseCandidates(rawContent: string): MemoryNoiseCandidateLine[] {
  const normalized = String(rawContent ?? "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const out: MemoryNoiseCandidateLine[] = [];

  let inFrontmatter = false;
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    const trimmed = line.trim();
    if (idx === 0 && trimmed === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (trimmed === "---") {
        inFrontmatter = false;
      }
      continue;
    }
    if (!trimmed || /^\s*#/.test(line)) continue;
    if (OPERATIONAL_NOISE_LINE_RE.test(trimmed)) {
      out.push({
        lineNumber: idx + 1,
        text: trimmed.slice(0, 240),
      });
    }
  }
  return out;
}

export function scanMemoryOperationalNoise(memoryRoot: string): MemoryNoiseScanResult {
  const root = path.resolve(memoryRoot);
  if (!fs.existsSync(root)) {
    return { scannedFiles: 0, totalCandidates: 0, files: [] };
  }

  let scannedFiles = 0;
  let totalCandidates = 0;
  const files: MemoryNoiseFileReport[] = [];

  const walk = (subRel: string) => {
    const absDir = path.join(root, subRel);
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.isSymbolicLink()) continue;
      const childRel = subRel ? `${subRel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        // 跳过新闻资讯自动归档目录与待审暂存区，仅巡检长期人物/群聊/私聊/日记记忆
        if (childRel === "public/surfing" || childRel === "review_pending") continue;
        walk(childRel);
      } else if (ent.isFile() && ent.name.endsWith(".md")) {
        // 群黑话词典跳过噪音扫描
        if (ent.name.startsWith("jargons_")) continue;
        scannedFiles += 1;
        const absFile = path.join(root, childRel);
        const raw = fs.readFileSync(absFile, "utf8");
        const candidates = extractOperationalNoiseCandidates(raw);
        if (candidates.length > 0) {
          totalCandidates += candidates.length;
          files.push({
            relPath: childRel,
            revision: computeSha256(raw),
            candidates,
          });
        }
      }
    }
  };

  walk("");
  files.sort((a, b) => b.candidates.length - a.candidates.length || a.relPath.localeCompare(b.relPath));
  return { scannedFiles, totalCandidates, files };
}

export async function cleanMemoryOperationalNoise(opts: {
  memoryRoot: string;
  backupRootDir: string;
  items: MemoryNoiseCleanRequestItem[];
}): Promise<{ cleanedFiles: number; removedLines: number }> {
  let cleanedFiles = 0;
  let removedLines = 0;

  for (const item of opts.items) {
    const { abs, rel } = resolveSafeMarkdownPath(opts.memoryRoot, item.relPath);
    if (rel.startsWith("public/surfing/") || rel.startsWith("review_pending/")) {
      throw new Error(`目录 "${rel}" 不支持自动流水清理`);
    }

    await withMemoryPathLock(abs, () => {
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        throw new Error(`记忆文件 "${rel}" 不存在`);
      }
      const raw = fs.readFileSync(abs, "utf8");
      const currentRev = computeSha256(raw);
      if (currentRev !== item.revision) {
        throw new Error(`记忆文件 "${rel}" 内容已更新，请重新点击巡检后再执行清理`);
      }

      const detected = extractOperationalNoiseCandidates(raw);
      const validLineSet = new Set(detected.map((c) => c.lineNumber));
      const requested = Array.isArray(item.lineNumbers) && item.lineNumbers.length > 0
        ? item.lineNumbers
        : detected.map((c) => c.lineNumber);

      for (const ln of requested) {
        if (!validLineSet.has(ln)) {
          throw new Error(`记忆文件 "${rel}" 第 ${ln} 行不属于可清理的施工流水候选行`);
        }
      }

      const removeSet = new Set(requested);
      if (removeSet.size === 0) return;

      const lines = raw.replace(/\r\n/g, "\n").split("\n");
      const kept = lines.filter((_, idx) => !removeSet.has(idx + 1));
      const nextContent = kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
      if (!nextContent) {
        throw new Error(`清理后 "${rel}" 内容将变为空文件，已拒绝自动删除，请手动编辑`);
      }

      backupMemoryFilesBeforeWrite(opts.backupRootDir, opts.memoryRoot, [abs]);
      const tmp = `${abs}.hygiene.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, `${nextContent}\n`, "utf8");
      fs.renameSync(tmp, abs);
      bumpMemoryFileRevision(abs);
      cleanedFiles += 1;
      removedLines += removeSet.size;
    });
  }

  return { cleanedFiles, removedLines };
}
