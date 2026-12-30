import crypto from "node:crypto";

/**
 * 子进程（`agy` / `grok`）最小环境变量白名单：
 * 仅继承操作系统路径、用户目录（用于读取 CLI 本地登录态）、临时目录与语言区域变量，
 * 杜绝将宿主机 `process.env` 中可能存在的第三方 API_KEY / TOKEN / SECRET / PASSWORD 全量泄露给子进程。
 */
const CHILD_ENV_ALLOWLIST = [
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "PATHEXT",
  "PATH",
  "Path",
  "SYSTEMDRIVE",
  "SystemDrive",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "ProgramData",
  "PROGRAMFILES",
  "ProgramFiles",
  "PROGRAMFILES(X86)",
  "ProgramFiles(x86)",
  "COMMONPROGRAMFILES",
  "CommonProgramFiles",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "COLORTERM",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
] as const;

export function buildAllowlistedChildEnv(
  netCfg: { proxy_url?: string; no_proxy?: string },
  extra: Record<string, string> = {},
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  const noProxy = String(netCfg.no_proxy ?? "").trim() || "localhost,127.0.0.1,::1";
  env.NO_PROXY = noProxy;
  env.no_proxy = noProxy;
  const proxyUrl = String(netCfg.proxy_url ?? "").trim();
  if (proxyUrl) {
    env.HTTP_PROXY = proxyUrl;
    env.HTTPS_PROXY = proxyUrl;
    env.ALL_PROXY = proxyUrl;
    env.http_proxy = proxyUrl;
    env.https_proxy = proxyUrl;
    env.all_proxy = proxyUrl;
  }
  for (const [k, v] of Object.entries(extra)) {
    env[k] = v;
  }
  return env;
}

export function verifyConstantTimeBearer(
  authHeader: string | undefined,
  expectedSecret: string,
): boolean {
  if (typeof authHeader !== "string" || !expectedSecret) return false;
  const expectedBuf = Buffer.from(`Bearer ${expectedSecret}`, "utf8");
  const actualBuf = Buffer.from(authHeader, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * 单进程单密钥注册表（Per-Process IPC Bearer Registry）：
 * 每个子进程（按不可伪造的 `proc_gen` 区分）启动时签发独立的 256-bit 随机 IPC 密钥，
 * 子进程退出或轮次终止时立即吊销，彻底阻断跨进程/跨会话共用同一内部密钥的横向伪造风险。
 */
export class IpcProcessSecretRegistry {
  private readonly secretsByProcGen = new Map<string, string>();

  issue(procGen: string): string {
    const key = String(procGen ?? "").trim();
    if (!key) {
      throw new Error("Cannot issue per-process IPC secret for empty procGen");
    }
    const secret = crypto.randomBytes(32).toString("hex");
    this.secretsByProcGen.set(key, secret);
    return secret;
  }

  revoke(procGen: string): void {
    const key = String(procGen ?? "").trim();
    if (key) {
      this.secretsByProcGen.delete(key);
    }
  }

  verify(procGen: string, authHeader: string | undefined): boolean {
    const key = String(procGen ?? "").trim();
    if (!key) return false;
    const expected = this.secretsByProcGen.get(key);
    if (!expected) return false;
    return verifyConstantTimeBearer(authHeader, expected);
  }

  get activeCount(): number {
    return this.secretsByProcGen.size;
  }
}
