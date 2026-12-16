import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, readFileSync, statSync } from "node:fs";
import path, { resolve } from "node:path";

export function isWithinDirectory(root: string, candidate: string, platform: NodeJS.Platform = process.platform): boolean {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  const normalize = (value: string) => platform === "win32" ? value.toLowerCase() : value;
  const relative = pathApi.relative(normalize(root), normalize(candidate));
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(relative));
}

export function relativeWithinDirectory(root: string, candidate: string, platform: NodeJS.Platform = process.platform): string {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    const resolvedRoot = pathApi.resolve(root);
    const resolvedCandidate = pathApi.resolve(candidate);
    const rootKey = resolvedRoot.toLowerCase();
    const candidateKey = resolvedCandidate.toLowerCase();
    if (candidateKey === rootKey) return "";
    const rootPrefix = rootKey.endsWith(pathApi.sep) ? rootKey : `${rootKey}${pathApi.sep}`;
    if (candidateKey.startsWith(rootPrefix)) {
      const skip = resolvedRoot.endsWith(pathApi.sep) ? resolvedRoot.length : resolvedRoot.length + 1;
      return resolvedCandidate.slice(skip).replace(/\\/g, "/");
    }
  }
  return pathApi.relative(root, candidate).replace(/\\/g, "/");
}

export function safeChmod(filePath: string, mode: number): void {
  if (process.platform === "win32") return;
  chmodSync(filePath, mode);
}

export function shellCommand(command: string, platform: NodeJS.Platform = process.platform): { file: string; args: string[] } {
  if (platform === "win32") return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", command] };
  return { file: "/bin/sh", args: ["-c", command] };
}

export function socketAddress(runtimeDir: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    const suffix = createHash("sha256").update(runtimeDir.toLowerCase()).digest("hex").slice(0, 16);
    return `\\\\.\\pipe\\tomia-${suffix}`;
  }
  return platform === process.platform ? resolve(runtimeDir, "tomiad.sock") : path.posix.resolve(runtimeDir, "tomiad.sock");
}

export function isNamedPipe(socketPath: string): boolean {
  return /^[\\/]{2}[.?][\\/]pipe[\\/]/i.test(socketPath);
}

export function terminateProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM", platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export interface PreparedSpawn {
  command: string;
  args: string[];
  shell: boolean;
  envPatch?: Record<string, string>;
}

export interface PrepareSpawnOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isFile?: (filePath: string) => boolean;
  readText?: (filePath: string) => string;
}

function defaultIsFile(filePath: string): boolean {
  try { return existsSync(filePath) && statSync(filePath).isFile(); } catch { return false; }
}

function findNodeExecutableWin32(env: NodeJS.ProcessEnv, isFile: (filePath: string) => boolean): string | undefined {
  const rawPath = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? "";
  for (const dir of rawPath.split(";")) {
    const trimmed = dir.trim();
    if (!trimmed) continue;
    const candidate = path.win32.join(trimmed, "node.exe");
    if (isFile(candidate)) return candidate;
  }
  return undefined;
}

export function prepareSpawnCommand(command: string, args: string[], options: PrepareSpawnOptions = {}): PreparedSpawn {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32" || !/\.(?:cmd|bat)$/i.test(command)) {
    return { command, args, shell: false };
  }
  const isFile = options.isFile ?? defaultIsFile;
  const readText = options.readText ?? ((filePath: string) => readFileSync(filePath, "utf8"));
  if (isFile(command)) {
    try {
      const content = readText(command);
      const match = /"%~?dp0%?\\?([^"\r\n]+\.(?:js|mjs|cjs))"/i.exec(content);
      if (match?.[1]) {
        const scriptPath = path.win32.resolve(path.win32.dirname(command), match[1]);
        if (isFile(scriptPath)) {
          const nodeExe = findNodeExecutableWin32(options.env ?? process.env, isFile);
          if (nodeExe) return { command: nodeExe, args: [scriptPath, ...args], shell: false };
          return { command: process.execPath, args: [scriptPath, ...args], shell: false, envPatch: { ELECTRON_RUN_AS_NODE: "1" } };
        }
      }
    } catch { /* fall back to shell execution for non-standard batch scripts */ }
  }
  return { command, args, shell: true };
}
