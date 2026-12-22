import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { parse } from "smol-toml";
import { codexRuntime } from "../src/drivers/codex-runtime.ts";
import { CodexClient } from "../src/drivers/codex-client.ts";
import { subscriptionStatus } from "../src/drivers/codex-quota.ts";

const root = path.resolve(import.meta.dirname, "..");
const config = parse(fs.readFileSync(path.join(root, "config", "config.toml"), "utf8"));
const runtime = codexRuntime(root, config.network as {proxy_url: string; no_proxy: string});
fs.mkdirSync(runtime.home, { recursive: true, mode: 0o700 });
fs.mkdirSync(runtime.cwd, { recursive: true, mode: 0o700 });

// Interactive ChatGPT OAuth only. No copy of the desktop user's credentials.
async function login(): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CODEX_HOME: runtime.home, NO_PROXY: runtime.noProxy || "localhost,127.0.0.1,::1",
  };
  for (const k of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_(?!HOME$)|CHATGPT_|AZURE_OPENAI_)/i.test(k)) delete env[k];
  }
  if (runtime.proxyUrl) env.HTTP_PROXY = env.HTTPS_PROXY = runtime.proxyUrl;
  const child = spawn(runtime.bin, ["login", "-c", 'forced_login_method="chatgpt"'], {
    cwd: runtime.cwd, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
  });
  let opened = false;
  // Hidden scheduled terminals don't always have a working browser launcher.
  // Never log the OAuth URL (contains the challenge and per-login state).
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", line => {
      const address = line.match(/https:\/\/auth\.openai\.com\/oauth\/authorize\?[^\s\x1b]+/)?.[0];
      if (opened || !address || process.platform !== "win32") return;
      const url = new URL(address);
      if (url.origin !== "https://auth.openai.com" || url.pathname !== "/oauth/authorize") return;
      opened = true;
      console.log("请在浏览器确认 Codex 的 ChatGPT 账号授权。");
      const launcher = spawn(path.join(process.env.SystemRoot || "C:\\Windows", "explorer.exe"), [url.href], {
        stdio: "ignore", windowsHide: true,
      });
      launcher.on("error", () => console.error("打开浏览器失败，请检查默认浏览器。"));
    });
  }
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("ChatGPT 登录未完成。")));
  });
}

const client = new CodexClient(runtime);
try {
  if (process.argv.includes("--login")) await login();
  const { plan } = await client.start();
  const status = await subscriptionStatus(client, plan);
  console.log(status.message, plan || "", status.windows.map(w =>
    w.label + "剩余 " + Math.round(w.remainingFraction * 100) + "%").join("，"));
  if (!status.available) process.exitCode = 2;
} catch (err) {
  console.error(err instanceof Error ? err.message : "Codex 检查失败");
  process.exitCode = 1;
} finally {
  await client.close();
}
