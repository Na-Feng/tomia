import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { EngineInstallHint, EngineName } from "../types.js";

export const ENGINE_MIN_VERSIONS: Partial<Record<EngineName, string>> = {
  "claude-code": "2.1.261",
  codex: "0.105.0",
};

export interface ResolveBinaryOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  home?: string;
  isFile?: (filePath: string) => boolean;
}

function defaultIsFile(filePath: string): boolean {
  try { return existsSync(filePath) && statSync(filePath).isFile(); } catch { return false; }
}

function readEnvInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (typeof direct === "string" && direct.length > 0) return direct;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lower && typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function candidateNames(name: string, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string[] {
  if (platform !== "win32") return [name];
  if (/\.(?:exe|cmd|bat|com)$/i.test(name)) return [name];
  const rawExts = (readEnvInsensitive(env, "PATHEXT") ?? ".EXE;.CMD;.BAT;.COM")
    .split(";")
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith("."));
  const ordered = [".exe", ".cmd", ".bat", ".com", ...rawExts];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const ext of ordered) {
    if (seen.has(ext)) continue;
    seen.add(ext);
    result.push(`${name}${ext}`);
  }
  result.push(name);
  return result;
}

function searchDirectories(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, home: string): string[] {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const sep = platform === "win32" ? ";" : ":";
  const rawPath = readEnvInsensitive(env, "PATH") ?? "";
  const extras: string[] = [];
  if (platform === "win32") {
    const userProfile = readEnvInsensitive(env, "USERPROFILE") ?? home;
    const appData = readEnvInsensitive(env, "APPDATA");
    const localAppData = readEnvInsensitive(env, "LOCALAPPDATA");
    if (userProfile) {
      extras.push(
        pathApi.join(userProfile, ".local", "bin"),
        pathApi.join(userProfile, ".claude", "local"),
        pathApi.join(userProfile, ".volta", "bin"),
      );
    }
    if (appData) extras.push(pathApi.join(appData, "npm"));
    if (localAppData) extras.push(pathApi.join(localAppData, "Programs", "claude"));
  } else {
    if (home) {
      extras.push(
        pathApi.join(home, ".local", "bin"),
        pathApi.join(home, ".claude", "local"),
        pathApi.join(home, ".npm-global", "bin"),
        pathApi.join(home, ".volta", "bin"),
      );
    }
    extras.push("/opt/homebrew/bin", "/usr/local/bin");
  }
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const item of [...rawPath.split(sep), ...extras]) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = platform === "win32" ? trimmed.toLowerCase() : trimmed;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(trimmed);
  }
  return dirs;
}

export function findSystemBinary(name: string, customBinary?: string, options: ResolveBinaryOptions = {}): string | undefined {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? homedir();
  const isFile = options.isFile ?? defaultIsFile;
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const custom = customBinary?.trim();

  if (custom && (custom.includes("/") || custom.includes("\\"))) {
    for (const candidate of candidateNames(custom, platform, env)) {
      if (isFile(candidate)) return candidate;
    }
    return undefined;
  }

  const target = custom || name;
  const names = candidateNames(target, platform, env);
  for (const dir of searchDirectories(platform, env, home)) {
    for (const fileName of names) {
      const candidate = pathApi.join(dir, fileName);
      if (isFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function resolveCodexBinary(customBinary?: string, options: ResolveBinaryOptions = {}): string {
  return findSystemBinary("codex", customBinary, options) ?? (customBinary?.trim() || "codex");
}

export function resolveClaudeBinary(customBinary?: string, options: ResolveBinaryOptions = {}): string {
  return findSystemBinary("claude", customBinary, options) ?? (customBinary?.trim() || "claude");
}

export function parseSemver(raw: string): [number, number, number] | undefined {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(raw);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) {
    if (a[i]! !== b[i]!) return a[i]! - b[i]!;
  }
  return 0;
}

export function isVersionCompatible(detectedRaw: string | undefined, minVersion: string | undefined): boolean {
  if (!minVersion) return true;
  if (!detectedRaw) return false;
  const detected = parseSemver(detectedRaw);
  const minimum = parseSemver(minVersion);
  if (!detected || !minimum) return true;
  return compareSemver(detected, minimum) >= 0;
}

export function engineInstallHint(engine: EngineName, platform: NodeJS.Platform = process.platform): EngineInstallHint | undefined {
  if (engine === "claude-code") {
    return {
      command: platform === "win32"
        ? "irm https://claude.ai/install.ps1 | iex"
        : "curl -fsSL https://claude.ai/install.sh | bash",
      upgrade_command: "claude update",
      docs_url: "https://docs.anthropic.com/en/docs/claude-code/setup",
    };
  }
  if (engine === "codex") {
    return {
      command: "npm install -g @openai/codex",
      upgrade_command: "npm install -g @openai/codex@latest",
      docs_url: "https://github.com/openai/codex",
    };
  }
  if (engine === "antigravity") {
    return {
      command: "安装 Antigravity CLI 后执行 agy 登录",
      docs_url: "https://antigravity.google",
    };
  }
  return undefined;
}
