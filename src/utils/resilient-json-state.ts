import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TRANSIENT_FS_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

export function lastGoodSnapshotPath(filePath: string): string {
  return `${filePath}.last-good.json`;
}

function renameSyncWithWindowsRetry(src: string, dest: string, maxAttempts = 8): void {
  let lastErr: unknown;
  for (let i = 0; i < maxAttempts; i++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      lastErr = err;
      const code = String((err as NodeJS.ErrnoException)?.code ?? "");
      if (!TRANSIENT_FS_CODES.has(code) || i === maxAttempts - 1) {
        throw err;
      }
      // Brief spin-yield (~3-12ms) without blocking event loop long; Windows Defender file scan releases quickly
      const waitUntil = Date.now() + 4 * (i + 1);
      while (Date.now() < waitUntil) {
        /* short synchronous retry backoff */
      }
    }
  }
  throw lastErr;
}

function atomicWriteTextFileSync(filePath: string, content: string, mode?: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(3).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(
      tmpPath,
      content,
      mode !== undefined ? { encoding: "utf8", mode } : { encoding: "utf8" },
    );
    renameSyncWithWindowsRetry(tmpPath, filePath);
    if (mode !== undefined) {
      try {
        fs.chmodSync(filePath, mode);
      } catch {
        /* win32 chmod best-effort */
      }
    }
  } finally {
    if (fs.existsSync(tmpPath)) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

function archiveCorruptStateFile(filePath: string, maxBackups = 3): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  const dir = path.dirname(filePath);
  const base = path.basename(filePath);
  const backupPath = path.join(dir, `${base}.corrupt-${Date.now()}.bak`);
  try {
    renameSyncWithWindowsRetry(filePath, backupPath);
  } catch {
    try {
      fs.copyFileSync(filePath, backupPath);
    } catch {
      return undefined;
    }
  }

  // Prune older .corrupt-*.bak files so disk never accumulates unbounded backups
  try {
    const prefix = `${base}.corrupt-`;
    const backups = fs
      .readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith(".bak"))
      .sort();
    while (backups.length > maxBackups) {
      const oldest = backups.shift();
      if (oldest) {
        fs.rmSync(path.join(dir, oldest), { force: true });
      }
    }
  } catch {
    /* ignore pruning error */
  }
  return backupPath;
}

export interface ResilientJsonReadOptions<T> {
  fallback: () => T;
  /**
   * 可选结构校验与归一化：返回归一化后的状态对象，或返回 `null` / 抛出异常视为结构损坏触发 `.last-good.json` 回退。
   */
  validate?: (parsed: unknown) => T | null;
  onRecovered?: (info: {
    reason: string;
    corruptBackupPath?: string;
    usedLastGood: boolean;
  }) => void;
}

function tryParseAndValidate<T>(
  rawText: string,
  validate?: (parsed: unknown) => T | null,
): { ok: true; value: T } | { ok: false; reason: string } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, reason: "empty file" };
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (validate) {
      const checked = validate(parsed);
      if (checked === null || checked === undefined) {
        return { ok: false, reason: "schema validation failed" };
      }
      return { ok: true, value: checked };
    }
    if (!parsed || typeof parsed !== "object") {
      return { ok: false, reason: "non-object JSON root" };
    }
    return { ok: true, value: parsed as T };
  } catch (err) {
    return {
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * 双快照防损毁 JSON 状态读取器（吸收 `collab-hub` 坏板保护与 `.last-good.json` 自愈设计）：
 * - 主文件完好时直接读取；若尚无 `.last-good.json` 快照则顺手补建一份基线快照；
 * - 主文件因断电/崩溃出现空文件、半截损坏 JSON 或结构校验失败时，绝不静默丢弃历史状态：
 *   1) 自动将损坏原件备份为 `<file>.corrupt-<ts>.bak`（保留最近 3 份备查）；
 *   2) 自动从 `<file>.last-good.json` 恢复完整历史状态并写回主文件；
 * - 主文件因极端重命名中断缺失但 `.last-good.json` 存在时，同样自动无损恢复。
 */
export function readResilientJsonStateSync<T>(
  filePath: string,
  opts: ResilientJsonReadOptions<T>,
): T {
  const resolved = path.resolve(filePath);
  const lastGood = lastGoodSnapshotPath(resolved);
  let corruptReason = "";
  let corruptBackupPath: string | undefined;

  if (fs.existsSync(resolved)) {
    let raw = "";
    try {
      raw = fs.readFileSync(resolved, "utf8");
    } catch (err) {
      corruptReason = err instanceof Error ? err.message : String(err);
    }
    if (!corruptReason) {
      const res = tryParseAndValidate<T>(raw, opts.validate);
      if (res.ok) {
        if (!fs.existsSync(lastGood)) {
          try {
            atomicWriteTextFileSync(lastGood, JSON.stringify(res.value, null, 2) + "\n");
          } catch {
            /* best-effort baseline seed */
          }
        }
        return res.value;
      }
      corruptReason = res.reason;
      corruptBackupPath = archiveCorruptStateFile(resolved);
    }
  }

  if (fs.existsSync(lastGood)) {
    try {
      const rawGood = fs.readFileSync(lastGood, "utf8");
      const goodRes = tryParseAndValidate<T>(rawGood, opts.validate);
      if (goodRes.ok) {
        try {
          atomicWriteTextFileSync(resolved, JSON.stringify(goodRes.value, null, 2) + "\n");
        } catch {
          /* best-effort restore */
        }
        opts.onRecovered?.({
          reason: corruptReason || "primary state file missing",
          corruptBackupPath,
          usedLastGood: true,
        });
        return goodRes.value;
      }
    } catch {
      /* fall through to fallback */
    }
  }

  if (corruptReason) {
    opts.onRecovered?.({
      reason: corruptReason,
      corruptBackupPath,
      usedLastGood: false,
    });
  }
  return opts.fallback();
}

/**
 * 双快照防损毁 JSON 状态原子写入器：
 * - 先经 JSON 往返序列化校验，以带 Windows `EPERM/EBUSY` 退避重试的临时文件原子替换写入主文件；
 * - 主文件落盘成功后再原子刷新 `<file>.last-good.json` 快照，保证任意时刻两者至少有一份完整有效。
 */
export function writeResilientJsonStateSync(
  filePath: string,
  data: unknown,
  opts?: { mode?: number },
): void {
  const resolved = path.resolve(filePath);
  const serialized = JSON.stringify(data, null, 2) + "\n";
  // Sanity check serialized payload is valid JSON before touching disk
  JSON.parse(serialized);
  atomicWriteTextFileSync(resolved, serialized, opts?.mode);
  atomicWriteTextFileSync(lastGoodSnapshotPath(resolved), serialized, opts?.mode);
}
