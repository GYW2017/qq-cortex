import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.ts";

// The scheduled task has a different PATH from the desktop app. Resolve the
// installed package on each process start, including after desktop updates.
export function codexBinary(): string {
  if (process.platform !== "win32") return "codex";
  const win = process.env.SystemRoot || "C:\\Windows";
  const powershell = path.join(win, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  try {
    const install = execFileSync(powershell, [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      "Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1 -ExpandProperty InstallLocation",
    ], { encoding: "utf8", windowsHide: true, timeout: 10000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const bin = path.join(install, "app", "resources", "codex.exe");
    if (path.isAbsolute(install) && fs.existsSync(bin)) return bin;
  } catch { /* standalone installation */ }
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const bin = path.join(dir, "codex.exe");
    if (fs.existsSync(bin)) return bin;
  }
  throw new Error("未找到 Codex CLI，请安装 Codex 或将 codex.exe 加入计划任务的 PATH。");
}

export function codexRuntime(root: string, network: Pick<AppConfig["network"], "proxy_url" | "no_proxy">, bin = codexBinary()) {
  return {
    bin,
    home: path.resolve(root, "data", "codex-home"),
    cwd: path.resolve(root, "data", "codex-work"),
    proxyUrl: network.proxy_url,
    noProxy: network.no_proxy,
  };
}
