import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface MachineSealedEnvelope {
  __qqCortexSealed: 1;
  scheme: "dpapi" | "aes-256-gcm";
  purpose: string;
  sealed: string;
}

export interface MachineSealOptions {
  /** 可选自定义 Unix 密钥目录（单测或跨平台模拟用；未指定时存于仓库外 ~/.local/state/qq-cortex） */
  unixKeyDir?: string;
  /** 可选强制使用本地 AES-256-GCM 方案（单测确定性跨模式测试用） */
  forceScheme?: "dpapi" | "aes-256-gcm";
}

// 进程内密文 SHA-256 缓存，避免高频读取备用生图列表或音乐状态时重复拉起 DPAPI 子进程
const decryptedCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 64;

function cacheGet(envelopeHash: string): string | undefined {
  return decryptedCache.get(envelopeHash);
}

function cacheSet(envelopeHash: string, plainText: string): void {
  if (decryptedCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = decryptedCache.keys().next().value;
    if (oldest) decryptedCache.delete(oldest);
  }
  decryptedCache.set(envelopeHash, plainText);
}

function resolveWindowsPowerShellExe(): string {
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  return path.join(sysRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function dpapiTransform(bytes: Buffer, purpose: string, op: "Protect" | "Unprotect"): Buffer {
  const exe = resolveWindowsPowerShellExe();
  const safePurposeB64 = Buffer.from(`qq-cortex/${purpose}/v1`, "utf8").toString("base64");
  // 通过匿名 stdin/stdout 管道传递密文/明文，绝不出现在进程命令行参数、临时文件或日志中
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$inBytes = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    `$entropy = [Convert]::FromBase64String('${safePurposeB64}')`,
    "$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser",
    `$outBytes = [Security.Cryptography.ProtectedData]::${op}($inBytes, $entropy, $scope)`,
    "[Console]::Out.Write([Convert]::ToBase64String($outBytes))",
  ].join("; ");

  const proc = spawnSync(exe, ["-NoProfile", "-NonInteractive", "-NoLogo", "-Command", script], {
    input: bytes.toString("base64"),
    windowsHide: true,
    timeout: 8000,
    maxBuffer: 256 * 1024,
  });
  if (proc.status !== 0 || !proc.stdout || proc.stdout.length === 0) {
    throw new Error("Windows DPAPI credential protection failed");
  }
  return Buffer.from(proc.stdout.toString("ascii").trim(), "base64");
}

function loadOrCreateUnixKey(createIfMissing: boolean, customDir?: string): Buffer {
  const baseDir = customDir
    ? path.resolve(customDir)
    : path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state"), "qq-cortex");
  const keyPath = path.join(baseDir, "machine.key");

  if (createIfMissing) {
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(keyPath)) {
      fs.writeFileSync(keyPath, crypto.randomBytes(32), { flag: "wx", mode: 0o600 });
    }
  }
  if (!fs.existsSync(keyPath)) {
    throw new Error("Local encryption key not found");
  }
  const st = fs.lstatSync(keyPath);
  if (!st.isFile() || st.size !== 32) {
    throw new Error("Invalid local encryption key file");
  }
  if (process.platform !== "win32") {
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
      throw new Error("Local encryption key must be owned by the current OS user");
    }
    if ((st.mode & 0o077) !== 0) {
      try {
        fs.chmodSync(keyPath, 0o600);
      } catch {
        throw new Error("Local encryption key permissions must be 0600");
      }
    }
  }
  return fs.readFileSync(keyPath);
}

function aesGcmSeal(plainBytes: Buffer, purpose: string, keyDir?: string): Buffer {
  const key = loadOrCreateUnixKey(true, keyDir);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`qq-cortex/${purpose}/v1`, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plainBytes), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]);
}

function aesGcmOpen(blob: Buffer, purpose: string, keyDir?: string): Buffer {
  if (blob.length < 28) {
    throw new Error("Corrupted AES-256-GCM sealed payload");
  }
  const key = loadOrCreateUnixKey(false, keyDir);
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const ciphertext = blob.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(Buffer.from(`qq-cortex/${purpose}/v1`, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function isSealedEnvelopeText(rawText: string): boolean {
  const trimmed = String(rawText ?? "").trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const obj = JSON.parse(trimmed) as Partial<MachineSealedEnvelope>;
    return (
      obj.__qqCortexSealed === 1 &&
      (obj.scheme === "dpapi" || obj.scheme === "aes-256-gcm") &&
      typeof obj.sealed === "string" &&
      obj.sealed.length >= 24
    );
  } catch {
    return false;
  }
}

export function sealStringForMachine(
  plainText: string,
  purpose: string,
  opts?: MachineSealOptions,
): MachineSealedEnvelope {
  const scheme: "dpapi" | "aes-256-gcm" =
    opts?.forceScheme ?? (process.platform === "win32" ? "dpapi" : "aes-256-gcm");
  const plainBytes = Buffer.from(plainText, "utf8");
  const sealedBlob =
    scheme === "dpapi"
      ? dpapiTransform(plainBytes, purpose, "Protect")
      : aesGcmSeal(plainBytes, purpose, opts?.unixKeyDir);
  const sealedB64 = sealedBlob.toString("base64");
  const env: MachineSealedEnvelope = {
    __qqCortexSealed: 1,
    scheme,
    purpose,
    sealed: sealedB64,
  };
  const envHash = crypto
    .createHash("sha256")
    .update(`${env.scheme}:${env.purpose}:${env.sealed}`)
    .digest("hex");
  cacheSet(envHash, plainText);
  return env;
}

export function openSealedEnvelopeString(
  envelope: MachineSealedEnvelope,
  expectedPurpose: string,
  opts?: MachineSealOptions,
): string {
  if (envelope.__qqCortexSealed !== 1 || envelope.purpose !== expectedPurpose) {
    throw new Error("Sealed credential envelope purpose mismatch");
  }
  const envHash = crypto
    .createHash("sha256")
    .update(`${envelope.scheme}:${envelope.purpose}:${envelope.sealed}`)
    .digest("hex");
  const cached = cacheGet(envHash);
  if (cached !== undefined) {
    return cached;
  }
  const blob = Buffer.from(envelope.sealed, "base64");
  const plainBytes =
    envelope.scheme === "dpapi"
      ? dpapiTransform(blob, expectedPurpose, "Unprotect")
      : aesGcmOpen(blob, expectedPurpose, opts?.unixKeyDir);
  const plainText = plainBytes.toString("utf8");
  cacheSet(envHash, plainText);
  return plainText;
}

/**
 * 将敏感字符串加密密封后原子写入目标文件（失败时直接抛错 Fail-Closed，绝不降级写明文）。
 */
export function writeMachineSealedStringSync(
  filePath: string,
  plainText: string,
  purpose: string,
  opts?: MachineSealOptions,
): void {
  const envelope = sealStringForMachine(plainText, purpose, opts);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(envelope, null, 2)}\n`, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * 读取加密密封文件；若检测到历史遗留的旧版明文文件，自动无缝升级为当前机器绑定密文写回磁盘，
 * 既保证现有线上机器零配置平滑过渡，又确保存盘不再留明文密钥或 Cookie。
 */
export function readMachineSealedOrMigratePlainStringSync(
  filePath: string,
  purpose: string,
  opts?: MachineSealOptions,
): string | null {
  if (!fs.existsSync(filePath)) return null;
  const raw = fs.readFileSync(filePath, "utf8").trim();
  if (!raw) return null;

  if (isSealedEnvelopeText(raw)) {
    const env = JSON.parse(raw) as MachineSealedEnvelope;
    return openSealedEnvelopeString(env, purpose, opts);
  }

  // 旧版明文凭据文件：原样读出后立即尝试在原地原子升级为机器绑定密文
  try {
    writeMachineSealedStringSync(filePath, raw, purpose, opts);
  } catch {
    // 若极端只读文件系统无法写回，本次运行仍允许内存使用，但不破坏原文件
  }
  return raw;
}
