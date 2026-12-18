import { spawn, type ChildProcess } from "node:child_process";
import { prepareSpawnCommand, terminateProcessTree } from "./platform.js";
import { CONTROL_ENV_KEYS } from "./session-env.js";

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
  private logger?: SupervisorLogger;

  constructor(logger?: SupervisorLogger) {
    this.logger = logger;
  }

  setLogger(logger?: SupervisorLogger): void {
    this.logger = logger;
  }

  spawn(command: string, args: string[], cwd: string, env: Record<string, string> = {}): ChildProcess {
    const mergedEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of CONTROL_ENV_KEYS) delete mergedEnv[key];
    Object.assign(mergedEnv, env);
    const prepared = prepareSpawnCommand(command, args, { env: mergedEnv });
    const spawnEnv = prepared.envPatch ? { ...mergedEnv, ...prepared.envPatch } : mergedEnv;
    const child = spawn(prepared.command, prepared.args, { cwd, env: spawnEnv, shell: prepared.shell, windowsHide: true, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] });
    if (child.pid) this.active.add(child.pid);
    const label = `${command} ${args.join(" ")}`.trim();
    this.logger?.("process.spawned", { pid: child.pid, label, cwd, managed: true });
    const cleanup = (): void => { if (child.pid) this.active.delete(child.pid); };
    child.once("close", cleanup);
    child.once("error", cleanup);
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

export const processSupervisor = new ProcessSupervisor();
