import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { prepareSpawnCommand, terminateProcessTree } from "./platform.js";
import { CONTROL_ENV_KEYS } from "./session-env.js";

interface PersistedPidEntry {
  pid: number;
  command: string;
  started_at: string;
}

export interface ProcessCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface ProcessBinaryResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export interface ProcessCommandLimits {
  timeoutMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
  stdin?: string | Buffer;
}

export type SupervisorLogger = (event: string, fields?: Record<string, unknown>) => void;

const DEFAULT_STREAM_BYTES = 4 * 1024 * 1024;

export class ProcessSupervisor {
  private readonly active = new Set<number>();
  private readonly registry = new Map<number, PersistedPidEntry>();
  private registryFile?: string;
  private logger?: SupervisorLogger;

  constructor(logger?: SupervisorLogger) {
    this.logger = logger;
  }

  setLogger(logger?: SupervisorLogger): void {
    this.logger = logger;
  }

  setRegistryFile(filePath?: string): void {
    this.registryFile = filePath;
  }

  private persistRegistry(): void {
    if (!this.registryFile) return;
    try {
      mkdirSync(dirname(this.registryFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.registryFile}.tmp-${process.pid}`;
      writeFileSync(tmp, JSON.stringify([...this.registry.values()], null, 2), { mode: 0o600 });
      renameSync(tmp, this.registryFile);
    } catch { /* best effort pid tracking */ }
  }

  reapOrphans(runtimeTmpDir?: string): { reaped: number; tmp_cleaned: number } {
    let reaped = 0;
    if (this.registryFile && existsSync(this.registryFile)) {
      let entries: PersistedPidEntry[] = [];
      try {
        const parsed = JSON.parse(readFileSync(this.registryFile, "utf8")) as unknown;
        if (Array.isArray(parsed)) entries = parsed as PersistedPidEntry[];
      } catch { entries = []; }
      for (const entry of entries) {
        if (!entry || !Number.isInteger(entry.pid) || entry.pid <= 1 || entry.pid === process.pid) continue;
        if (this.active.has(entry.pid)) continue;
        if (!isPidMatchingCommand(entry.pid, entry.command)) continue;
        try {
          terminateProcessTree(entry.pid, "SIGTERM");
          reaped += 1;
          this.logger?.("process.orphan_reaped", { pid: entry.pid, command: entry.command });
        } catch { /* process already exited */ }
      }
      this.persistRegistry();
    }
    let tmpCleaned = 0;
    if (runtimeTmpDir && existsSync(runtimeTmpDir)) {
      const cutoff = Date.now() - 5 * 60_000;
      try {
        for (const name of readdirSync(runtimeTmpDir)) {
          if (!name.startsWith("tomia-idx-")) continue;
          const file = resolve(runtimeTmpDir, name);
          try {
            if (statSync(file).mtimeMs < cutoff) { rmSync(file, { force: true }); tmpCleaned += 1; }
          } catch { /* ignore */ }
        }
      } catch { /* ignore */ }
    }
    return { reaped, tmp_cleaned: tmpCleaned };
  }

  register(child: ChildProcess, command: string): void {
    if (!child.pid) return;
    const pid = child.pid;
    this.active.add(pid);
    this.registry.set(pid, { pid, command: basename(command), started_at: new Date().toISOString() });
    this.persistRegistry();
    const cleanup = (): void => {
      this.active.delete(pid);
      if (this.registry.delete(pid)) this.persistRegistry();
    };
    child.once("close", cleanup);
    child.once("error", cleanup);
  }

  spawn(command: string, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcess {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of CONTROL_ENV_KEYS) delete mergedEnv[key];
    Object.assign(mergedEnv, env);
    const prepared = prepareSpawnCommand(command, args, { env: mergedEnv });
    const spawnEnv = prepared.envPatch ? { ...mergedEnv, ...prepared.envPatch } : mergedEnv;
    const child = spawn(prepared.command, prepared.args, { cwd, env: spawnEnv, shell: prepared.shell, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    this.register(child, prepared.command);
    const label = `${command} ${args.join(" ")}`.trim();
    this.logger?.("process.spawned", { pid: child.pid, label, cwd, managed: true });
    return child;
  }

  async terminate(child: ChildProcess, reason = "shutdown", graceMs = 2000): Promise<void> {
    if (!child.pid || child.exitCode !== null) return;
    const pid = child.pid;
    try { terminateProcessTree(pid, "SIGTERM"); } catch { try { child.kill("SIGTERM"); } catch { /* already exited */ } }
    await new Promise<void>((resolveResult) => {
      const timer = setTimeout(() => {
        try { terminateProcessTree(pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* already exited */ } }
        resolveResult();
      }, graceMs);
      child.once("close", () => { clearTimeout(timer); resolveResult(); });
    });
    this.logger?.("process.terminate", { pid, reason });
  }

  activeCount(): number {
    return this.active.size;
  }

  async run(command: string, args: string[], cwd: string, env: Record<string, string> = {}, limits: ProcessCommandLimits = {}): Promise<ProcessCommandResult> {
    const res = await this.runRaw(command, args, cwd, env, limits);
    return { code: res.code, stdout: res.stdout.toString("utf8"), stderr: res.stderr };
  }

  runBuffer(command: string, args: string[], cwd: string, env: Record<string, string> = {}, limits: ProcessCommandLimits = {}): Promise<ProcessBinaryResult> {
    return this.runRaw(command, args, cwd, env, limits);
  }

  private runRaw(command: string, args: string[], cwd: string, env: Record<string, string> = {}, limits: ProcessCommandLimits = {}): Promise<ProcessBinaryResult> {
    const timeoutMs = limits.timeoutMs ?? 120_000;
    const maxStdout = limits.maxStdoutBytes ?? DEFAULT_STREAM_BYTES;
    const maxStderr = limits.maxStderrBytes ?? DEFAULT_STREAM_BYTES;
    const label = `${command} ${args.join(" ")}`.trim();
    const startedAt = Date.now();
    const hasStdin = limits.stdin !== undefined;
    return new Promise((resolveResult, reject) => {
      const mergedEnv = { ...process.env, ...env };
      const prepared = prepareSpawnCommand(command, args, { env: mergedEnv });
      const spawnEnv = prepared.envPatch ? { ...mergedEnv, ...prepared.envPatch } : mergedEnv;
      const child = spawn(prepared.command, prepared.args, { cwd, env: spawnEnv, shell: prepared.shell, windowsHide: true, detached: process.platform !== "win32", stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"] });
      if (child.pid) this.active.add(child.pid);
      this.logger?.("process.spawned", { pid: child.pid, label, cwd });
      const stdoutChunks: Buffer[] = [];
      let stderr = "";
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = (): void => { if (child.pid) this.active.delete(child.pid); if (timer) clearTimeout(timer); };
      const finish = (error?: Error, result?: ProcessBinaryResult): void => {
        if (settled) return;
        settled = true;
        cleanup();
        this.logger?.("process.exited", { pid: child.pid, label, code: result?.code, duration_ms: Date.now() - startedAt, error: error?.message });
        if (error) reject(error);
        else resolveResult(result!);
      };
      const terminate = (reason: string): void => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (child.pid) {
          try { terminateProcessTree(child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch { /* already exited */ } }
        } else {
          try { child.kill("SIGKILL"); } catch { /* already exited */ }
        }
        this.logger?.("process.terminate", { pid: child.pid, label, reason });
      };
      if (hasStdin && child.stdin) {
        child.stdin.on("error", () => undefined);
        child.stdin.end(limits.stdin);
      }
      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxStdout) { terminate("stdout_limit"); finish(new Error(`Command stdout exceeded ${maxStdout} bytes: ${label}`)); return; }
        stdoutChunks.push(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > maxStderr) { terminate("stderr_limit"); finish(new Error(`Command stderr exceeded ${maxStderr} bytes: ${label}`)); return; }
        stderr += chunk.toString("utf8");
      });
      timer = setTimeout(() => { terminate("timeout"); finish(new Error(`Command timed out after ${timeoutMs}ms: ${label}`)); }, timeoutMs);
      child.on("error", (error) => finish(error));
      child.on("close", (code) => finish(undefined, { code: code ?? 1, stdout: Buffer.concat(stdoutChunks), stderr }));
    });
  }
}

export function readProcessCommandLine(pid: number): string {
  if (process.platform === "win32") {
    return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], { encoding: "utf8", timeout: 5000, windowsHide: true });
  }
  return execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2000 });
}

function isPidMatchingCommand(pid: number, expectedCommand: string): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  const token = basename(expectedCommand).toLowerCase();
  try {
    const cmdline = readProcessCommandLine(pid).trim().toLowerCase();
    return Boolean(cmdline) && (!token || cmdline.includes(token));
  } catch {
    return false;
  }
}

export const processSupervisor = new ProcessSupervisor();
