/**
 * Zero-Plaintext Privacy & Secret Guard for qq-cortex.
 *
 * IMPORTANT: Do NOT hardcode any real QQ numbers, nicknames, or personal strings in this file.
 * At runtime, this scanner dynamically loads sensitive identifiers from:
 *   1. Current OS username (os.userInfo().username)
 *   2. Local git-ignored config/config.toml (real bot/owner QQ, group IDs, peer bot IDs, private persona names)
 *   3. Optional untracked .git/info/privacy-denylist.txt (one sensitive term per line)
 *   4. Built-in regexes for API keys, OAuth/JWT tokens, private keys, and hardcoded local workspace paths
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";

const ROOT_DIR = path.resolve(import.meta.dirname, "..");
const GENERIC_ALLOW_NAMES = new Set(["小助手", "AI助手", "qq-assistant", "qq-cortex", "Bot"]);

interface DynamicTerm {
  term: string;
  label: string;
  digitsOnly: boolean;
}

function collectDynamicTerms(): DynamicTerm[] {
  const seen = new Map<string, DynamicTerm>();
  const add = (raw: unknown, label: string) => {
    const term = String(raw ?? "").trim();
    if (!term || term.length < 2 || GENERIC_ALLOW_NAMES.has(term)) return;
    const key = term.toLowerCase();
    if (seen.has(key)) return;
    seen.set(key, {
      term,
      label,
      digitsOnly: /^\d+$/.test(term),
    });
  };

  // 1. OS username
  try {
    const username = os.userInfo().username.trim();
    const genericUsers = new Set(["runner", "root", "admin", "administrator", "user", "ubuntu", "git"]);
    if (username.length >= 3 && !genericUsers.has(username.toLowerCase())) {
      add(username, "os.username");
    }
  } catch {
    // ignore
  }

  // 2. Local git-ignored config/config.toml
  const localCfgPath = path.join(ROOT_DIR, "config", "config.toml");
  if (fs.existsSync(localCfgPath)) {
    try {
      const cfg = parseToml(fs.readFileSync(localCfgPath, "utf8")) as Record<string, any>;
      add(cfg?.bot?.self_qq, "config.bot.self_qq");
      add(cfg?.bot?.owner_qq, "config.bot.owner_qq");
      add(cfg?.bot?.primary_name, "config.bot.primary_name");
      for (const alias of cfg?.bot?.aliases ?? []) {
        add(alias, "config.bot.aliases");
      }

      const idArrays: Array<[unknown, string]> = [
        [cfg?.gate?.at_only_groups, "config.gate.at_only_groups"],
        [cfg?.gate?.silent_groups, "config.gate.silent_groups"],
        [cfg?.gate?.blocked_groups, "config.gate.blocked_groups"],
        [cfg?.gate?.nsfw_sticker_blocked_groups, "config.gate.nsfw_sticker_blocked_groups"],
        [cfg?.gate?.peer_bots, "config.gate.peer_bots"],
        [Object.keys(cfg?.gate?.group_thresholds ?? {}), "config.gate.group_thresholds"],
        [cfg?.grok_sync?.auto_brief_groups, "config.grok_sync.auto_brief_groups"],
        [cfg?.drawing?.disabled_groups, "config.drawing.disabled_groups"],
        [cfg?.drawing?.strict_sfw_groups, "config.drawing.strict_sfw_groups"],
        [cfg?.script_sandbox?.disabled_groups, "config.script_sandbox.disabled_groups"],
      ];
      for (const [arr, label] of idArrays) {
        if (Array.isArray(arr)) {
          for (const item of arr) add(item, label);
        }
      }
      add(cfg?.grok_sync?.primary_news_group, "config.grok_sync.primary_news_group");
      add(cfg?.grok_sync?.fallback_news_group, "config.grok_sync.fallback_news_group");

      const rawProxy = String(cfg?.network?.proxy_url ?? "").trim();
      if (rawProxy) {
        add(rawProxy, "config.network.proxy_url");
        try {
          const pu = new URL(rawProxy);
          if (pu.host) add(pu.host, "config.network.proxy_url(host:port)");
          if (pu.port && pu.port !== "80" && pu.port !== "443" && pu.port !== "18080") {
            add(pu.port, "config.network.proxy_url(port)");
          }
          if (pu.username) add(decodeURIComponent(pu.username), "config.network.proxy_url(user)");
          if (pu.password) add(decodeURIComponent(pu.password), "config.network.proxy_url(password)");
        } catch {
          // ignore malformed proxy_url
        }
      }
    } catch (err) {
      console.error(`[check-privacy] Failed to parse local config/config.toml:`, err);
      process.exit(2);
    }
  }

  // 3. Untracked .git/info/privacy-denylist.txt
  const denyListPath = path.join(ROOT_DIR, ".git", "info", "privacy-denylist.txt");
  if (fs.existsSync(denyListPath)) {
    const lines = fs.readFileSync(denyListPath, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      add(line, "git-info-denylist");
    }
  }

  return [...seen.values()];
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: "OpenAI/Anthropic API Key", regex: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/ },
  { label: "xAI API Key", regex: /\bxai-[A-Za-z0-9_-]{20,}\b/ },
  { label: "Google API Key", regex: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: "GitHub PAT", regex: /\b(?:gh[pousr]_[A-Za-z0-9_]{25,}|github_pat_[A-Za-z0-9_]{25,})\b/ },
  { label: "JWT Token", regex: /\beyJ[A-Za-z0-9_-]{20,}\.eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\b/ },
  { label: "WhaleTown Resident Token", regex: /\bwt_live_[A-Za-z0-9_-]{16,}\b/ },
  { label: "Private Key Block", regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "Hardcoded Local Workspace Path", regex: /[A-Za-z]:[\\/]workspace[\\/]/i },
];

const FORBIDDEN_REL_PATH_PATTERNS: Array<{ label: string; test: (rel: string) => boolean }> = [
  { label: "Local config/config.toml", test: (rel) => rel === "config/config.toml" },
  {
    label: "Non-example persona file",
    test: (rel) => rel.startsWith("config/persona/") && !rel.endsWith(".example.md"),
  },
  {
    label: "SQLite / Secret / Env file",
    test: (rel) =>
      /\.(?:sqlite|sqlite3|sqlite-wal|sqlite-shm|db|pem|key)$/i.test(rel) ||
      rel.endsWith(".secret.json") ||
      /(?:^|\/)\.env(?:\..+)?$/i.test(rel),
  },
  {
    label: "Runtime / Data / Memory / Agent-Home / Docs / Local Script directory",
    test: (rel) =>
      /^(?:data|memory|logs|agent-home|runtime|docs|scripts\/local)\//i.test(rel),
  },
];

function resolveGitBin(): string {
  const winGit = "C:\\Program Files\\Git\\cmd\\git.exe";
  if (process.platform === "win32" && fs.existsSync(winGit)) return winGit;
  return "git";
}

function listCandidateFiles(stagedOnly: boolean): string[] {
  const gitDir = path.join(ROOT_DIR, ".git");
  if (fs.existsSync(gitDir)) {
    const gitBin = resolveGitBin();
    const args = stagedOnly
      ? ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"]
      : ["ls-files", "--cached", "--others", "--exclude-standard", "-z"];
    const out = execFileSync(gitBin, args, { cwd: ROOT_DIR, encoding: "utf8" });
    return out
      .split("\0")
      .map((s) => s.trim().replace(/\\/g, "/"))
      .filter(Boolean);
  }

  // Fallback directory walk before git init
  const ignoredTop = new Set([
    ".git",
    "node_modules",
    "data",
    "logs",
    "memory",
    "agent-home",
    "runtime",
    "docs",
  ]);
  const ignoredExact = new Set(["config/config.toml"]);

  const results: string[] = [];
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(ROOT_DIR, full).replace(/\\/g, "/");
      const top = rel.split("/")[0]!;
      if (ignoredTop.has(top)) continue;
      if (rel.startsWith("scripts/local") || rel.startsWith("docs/internal")) continue;
      if (rel.startsWith(".bot-agy-")) continue;
      if (ignoredExact.has(rel)) continue;
      if (rel.startsWith("config/persona/") && !rel.endsWith(".example.md")) continue;
      if (ent.isDirectory()) walk(full);
      else results.push(rel);
    }
  };
  walk(ROOT_DIR);
  return results;
}

function isBinaryBuffer(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, 4096);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

function main(): void {
  const stagedOnly = process.argv.includes("--staged");
  const files = listCandidateFiles(stagedOnly);
  const dynamicTerms = collectDynamicTerms();
  const violations: string[] = [];

  for (const rel of files) {
    for (const rule of FORBIDDEN_REL_PATH_PATTERNS) {
      if (rule.test(rel)) {
        violations.push(`[FORBIDDEN_FILE] ${rel} (${rule.label})`);
      }
    }

    const abs = path.join(ROOT_DIR, rel);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) continue;
    const buf = fs.readFileSync(abs);
    if (isBinaryBuffer(buf)) continue;

    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;

      for (const pat of SECRET_PATTERNS) {
        // Allow check-privacy.ts itself to define regex literals
        if (rel === "scripts/check-privacy.ts") continue;
        if (pat.regex.test(line)) {
          violations.push(`[SECRET:${pat.label}] ${rel}:${i + 1}`);
        }
      }

      for (const dt of dynamicTerms) {
        if (dt.digitsOnly) {
          const re = new RegExp(`(?<!\\d)${dt.term}(?!\\d)`);
          if (re.test(line)) {
            violations.push(`[PRIVATE_ID:${dt.label}] ${rel}:${i + 1}`);
          }
        } else if (line.toLowerCase().includes(dt.term.toLowerCase())) {
          violations.push(`[PRIVATE_TERM:${dt.label}] ${rel}:${i + 1}`);
        }
      }
    }
  }

  if (violations.length > 0) {
    console.error(`\n[PRIVACY GUARD FAILED] Found ${violations.length} violation(s):`);
    for (const v of violations.slice(0, 50)) {
      console.error(`  - ${v}`);
    }
    if (violations.length > 50) {
      console.error(`  ... and ${violations.length - 50} more.`);
    }
    process.exit(1);
  }

  console.log(
    `[PRIVACY GUARD PASSED] Scanned ${files.length} ${stagedOnly ? "staged" : "repository"} file(s) against ${dynamicTerms.length} local dynamic identifier(s) + ${SECRET_PATTERNS.length} credential rules: 0 leaks found.`,
  );
}

main();
