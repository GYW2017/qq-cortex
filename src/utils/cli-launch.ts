import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export type CliLaunchMode =
  | "direct_exec"
  | "node_direct"
  | "npm_shim_node_direct"
  | "cmd_shim_exe_direct"
  | "cmd_verbatim";

export interface SafeCliLaunchSpec {
  command: string;
  args: string[];
  resolvedPath: string;
  launchMode: CliLaunchMode;
  windowsVerbatimArguments: boolean;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.existsSync(filePath) && fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 在 PATH 或显式路径中定位可执行文件（Windows 自动按 `.exe` -> `.cmd` -> `.bat` 优先级探测）。
 * 若未找到实际存在的文件，原样返回输入字符串（兼容单测 mock 命令名）。
 */
export function resolveExecutableInPath(
  rawBin: string,
  pathEnv = process.env.PATH ?? "",
  platform: NodeJS.Platform = process.platform,
): string {
  const trimmed = String(rawBin ?? "").trim();
  if (!trimmed) return "";

  const isWin = platform === "win32";
  const hasSep = trimmed.includes("/") || trimmed.includes("\\") || path.isAbsolute(trimmed);
  const ext = path.extname(trimmed).toLowerCase();

  const probeCandidates = (base: string): string | null => {
    if (isExistingFile(base)) return path.resolve(base);
    if (isWin && !ext) {
      for (const suffix of [".exe", ".cmd", ".bat", ".cjs", ".mjs", ".js"]) {
        const cand = `${base}${suffix}`;
        if (isExistingFile(cand)) return path.resolve(cand);
      }
    }
    return null;
  };

  if (hasSep) {
    return probeCandidates(trimmed) ?? trimmed;
  }

  const dirs = pathEnv.split(isWin ? ";" : path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const hit = probeCandidates(path.join(dir.trim(), trimmed));
    if (hit) return hit;
  }
  return trimmed;
}

/**
 * 从 Windows npm / pnpm / corepack 生成的 `.cmd` 垫片中直接提取底层 Node `.js/.mjs/.cjs` 脚本入口：
 * - 彻底绕过 `cmd.exe` 批处理解析（消除多行提示词、双引号、`%VAR%`、`&|<>` 拆参报错及 Node 24 `spawn(.cmd, {shell:false})` `EINVAL`）；
 * - 仅匹配单条最终委托目标且目标脚本真实存在时返回绝对路径。
 */
export function extractNpmNodeTargetFromCmd(cmdPath: string): string | null {
  try {
    if (!isExistingFile(cmdPath)) return null;
    const st = fs.statSync(cmdPath);
    if (st.size <= 0 || st.size > 32 * 1024) return null;
    const content = fs.readFileSync(cmdPath, "utf8");
    const cmdDir = path.dirname(path.resolve(cmdPath));

    // 标准 npm / pnpm / corepack `.cmd` 垫片模式："%dp0%\node_modules\...\cli.js" %* 或 "%~dp0\...\index.mjs" %*
    const patterns = [
      /"%(?:~)?dp0%?[/\\]([^"\r\n*?<>|]+\.(?:mjs|cjs|js))"\s+%\*/i,
      /"\$basedir[/\\]([^"\r\n*?<>|]+\.(?:mjs|cjs|js))"/i,
      /"%(?:~)?dp0%?[/\\]([^"\r\n*?<>|]+\.(?:mjs|cjs|js))"/i,
    ];
    for (const re of patterns) {
      const m = content.match(re);
      if (m?.[1]) {
        const normalizedRel = m[1].replace(/[/\\]+/g, path.sep);
        const target = path.resolve(cmdDir, normalizedRel);
        if (isExistingFile(target)) {
          return target;
        }
      }
    }
  } catch {
    // fall through
  }
  return null;
}

function quoteWindowsCmdArg(arg: string): string {
  const escaped = String(arg ?? "")
    .replace(/\r?\n/g, " ")
    .replace(/%/g, "%%")
    .replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * 构建零 `shell: true` 的跨平台安全 CLI 启动规格：
 * 1. `.js` / `.mjs` / `.cjs` -> 直接由当前 `process.execPath` (`node`) 执行；
 * 2. Windows `.cmd` / `.bat` -> 优先反解 npm Node JS 入口直跑（`npm_shim_node_direct`）；若为非 Node 批处理，采用 `cmd.exe /d /s /c` + `windowsVerbatimArguments: true`（`shell: false`）；
 * 3. 原生 `.exe` 或 POSIX 二进制 -> 直接 `shell: false` 执行。
 */
export function buildSafeCliLaunchSpec(
  rawBin: string,
  args: readonly string[],
  opts?: {
    pathEnv?: string;
    platform?: NodeJS.Platform;
    nodeExecPath?: string;
  },
): SafeCliLaunchSpec {
  const platform = opts?.platform ?? process.platform;
  const nodeExec = opts?.nodeExecPath ?? process.execPath;
  const resolvedPath = resolveExecutableInPath(rawBin, opts?.pathEnv, platform);
  const ext = path.extname(resolvedPath).toLowerCase();
  const cleanArgs = args.map((a) => String(a ?? ""));

  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return {
      command: nodeExec,
      args: [resolvedPath, ...cleanArgs],
      resolvedPath,
      launchMode: "node_direct",
      windowsVerbatimArguments: false,
    };
  }

  if (platform === "win32" && (ext === ".cmd" || ext === ".bat")) {
    const npmJsTarget = extractNpmNodeTargetFromCmd(resolvedPath);
    if (npmJsTarget) {
      return {
        command: nodeExec,
        args: [npmJsTarget, ...cleanArgs],
        resolvedPath: npmJsTarget,
        launchMode: "npm_shim_node_direct",
        windowsVerbatimArguments: false,
      };
    }
    const cmdLine = [quoteWindowsCmdArg(resolvedPath), ...cleanArgs.map(quoteWindowsCmdArg)].join(
      " ",
    );
    return {
      command: process.env.ComSpec || "cmd.exe",
      args: ["/d", "/s", "/c", `"${cmdLine}"`],
      resolvedPath,
      launchMode: "cmd_verbatim",
      windowsVerbatimArguments: true,
    };
  }

  return {
    command: resolvedPath || rawBin,
    args: cleanArgs,
    resolvedPath: resolvedPath || rawBin,
    launchMode: "direct_exec",
    windowsVerbatimArguments: false,
  };
}

export function isProcessPidAlive(pid: number | undefined): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/**
 * 终止子进程及其全部后代进程树并等待进程退出句柄释放（Windows `taskkill /T /F` + POSIX `-pid` 进程组强杀）：
 * - 解决 Windows 下单纯 `child.kill()` 仅终止外层垫片进程、遗留内层孙进程挂住管道句柄或占内存的问题。
 */
export async function killProcessTreeAndWait(
  child: ChildProcess | null | undefined,
  opts?: { graceMs?: number },
): Promise<boolean> {
  if (!child) return true;
  const graceMs = Math.max(150, opts?.graceMs ?? 2000);
  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  const closePromise = alreadyExited
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        child.once("close", () => resolve());
      });

  if (pid && pid > 0) {
    if (process.platform === "win32") {
      await new Promise<void>((resolve) => {
        execFile(
          "taskkill",
          ["/PID", String(pid), "/T", "/F"],
          { windowsHide: true, timeout: Math.min(4000, graceMs + 500) },
          () => resolve(),
        );
      });
      try {
        child.kill("SIGKILL");
      } catch {
        /* already dead */
      }
    } else {
      try {
        process.kill(-pid, "SIGTERM");
      } catch {
        try {
          child.kill("SIGTERM");
        } catch {
          /* ignore */
        }
      }
      await Promise.race([
        closePromise,
        new Promise<void>((r) => setTimeout(r, Math.min(600, Math.floor(graceMs / 2)))),
      ]);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            child.kill("SIGKILL");
          } catch {
            /* ignore */
          }
        }
      }
    }
  } else if (!alreadyExited) {
    try {
      child.kill("SIGKILL");
    } catch {
      /* ignore */
    }
  }

  const closedCleanly = await Promise.race([
    closePromise.then(() => true),
    new Promise<boolean>((r) => setTimeout(() => r(false), graceMs)),
  ]);
  if (closedCleanly) return true;
  return !isProcessPidAlive(pid);
}

/**
 * 统一有界非阻塞 CLI 文本执行器（自动兼容 Windows `.cmd` 垫片直解 + 超时/取消时整棵进程树清理）：
 * 替代原生 `execFile`（避免 `.cmd` 在 `shell: false` 下抛 `EINVAL` 及超时遗留孤儿孙进程）。
 */
export async function runBoundedCliCommand(opts: {
  bin: string;
  args: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  signal?: AbortSignal;
}): Promise<{ stdout: string; stderr: string; launchMode: CliLaunchMode }> {
  opts.signal?.throwIfAborted();
  const maxOut = opts.maxStdoutBytes ?? 4 * 1024 * 1024;
  const maxErr = opts.maxStderrBytes ?? 64 * 1024;
  const spec = buildSafeCliLaunchSpec(opts.bin, opts.args, {
    pathEnv: opts.env?.PATH ?? process.env.PATH,
  });

  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new Error("aborted"));
      return;
    }

    let settled = false;
    let timedOut = false;
    let overflowed = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;

    const child = spawn(spec.command, spec.args, {
      cwd: opts.cwd,
      env: opts.env,
      windowsHide: true,
      shell: false,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      void killProcessTreeAndWait(child, { graceMs: 1200 });
      reject(new Error("aborted"));
    };
    opts.signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      void killProcessTreeAndWait(child, { graceMs: 1500 }).then(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`CLI timed out after ${opts.timeoutMs}ms`));
      });
    }, opts.timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > maxOut) {
        overflowed = true;
        void killProcessTreeAndWait(child, { graceMs: 1000 });
        return;
      }
      outChunks.push(chunk);
      outBytes += chunk.length;
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes < maxErr) {
        const remain = maxErr - errBytes;
        const slice =
          chunk.length <= remain ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, remain);
        errChunks.push(slice);
        errBytes += slice.length;
      }
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const stdout = Buffer.concat(outChunks).toString("utf8");
      const stderr = Buffer.concat(errChunks).toString("utf8");
      if (timedOut) {
        reject(new Error(`CLI timed out after ${opts.timeoutMs}ms`));
        return;
      }
      if (overflowed) {
        reject(new Error(`CLI stdout exceeded maxBuffer (${maxOut} bytes)`));
        return;
      }
      if (code !== 0) {
        const err = new Error(
          `CLI exited with code ${code}${stderr.trim() ? `: ${stderr.trim().slice(0, 400)}` : ""}`,
        ) as Error & { stderr?: string; stdout?: string; code?: number | null };
        err.stderr = stderr;
        err.stdout = stdout;
        err.code = code;
        reject(err);
        return;
      }
      resolve({ stdout, stderr, launchMode: spec.launchMode });
    });
  });
}
