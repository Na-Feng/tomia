import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync } from "node:fs";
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
