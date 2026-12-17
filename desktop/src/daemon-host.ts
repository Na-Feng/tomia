import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import type { ConnectionStatus, DaemonReadyInfo } from "./types.js";

export interface LocalDaemonHostOptions {
  serverEntry: string;
  dataDir: string;
  execPath?: string;
  env?: Record<string, string>;
  readyTimeoutMs?: number;
  onStateChange?: (state: ConnectionStatus, error?: string) => void;
}

interface ExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
}

interface ActiveChild {
  child: ChildProcess;
  exitPromise: Promise<ExitResult>;
  intentional: boolean;
  stderrTail: string;
}

export function parseReadyLine(line: string): DaemonReadyInfo | undefined {
  if (!line.startsWith("TOMIA_READY ")) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(line.slice("TOMIA_READY ".length));
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const strings = ["url", "token", "socket", "data_dir"];
  if (!strings.every((key) => typeof record[key] === "string" && (record[key] as string).length > 0)) return undefined;
  if (!Number.isInteger(record.port) || Number(record.port) <= 0 || !Number.isInteger(record.pid) || Number(record.pid) <= 0) return undefined;
  let host = typeof record.host === "string" && record.host ? record.host : "";
  try {
    host ||= new URL(String(record.url)).hostname;
  } catch {
    return undefined;
  }
  if (!host) return undefined;
  return {
    url: String(record.url),
    port: Number(record.port),
    host,
    token: String(record.token),
    socket: String(record.socket),
    pid: Number(record.pid),
    data_dir: String(record.data_dir),
  };
}

export function resolveReadyTimeoutMs(timeoutMs: number | undefined, platform: NodeJS.Platform = process.platform): number {
  return timeoutMs ?? (platform === "win32" ? 60_000 : 15_000);
}

export function resolveServerEntry(options: { isPackaged: boolean; resourcesPath: string; appPath: string }): string {
  if (options.isPackaged) {
    const packaged = resolve(options.resourcesPath, "server", "dist", "daemon.js");
    if (existsSync(packaged)) return packaged;
    throw new Error(`Tomia server entry not found in packaged resources: ${packaged}`);
  }
  const candidates = [
    resolve(options.appPath, "..", "dist", "daemon.js"),
    resolve(process.cwd(), "dist", "daemon.js"),
  ];
  for (const candidate of candidates) if (existsSync(candidate)) return candidate;
  throw new Error(`Tomia server entry not found; expected ${candidates.join(" or ")}. Run npm run build:server first.`);
}

export class LocalDaemonHost {
  private active?: ActiveChild;
  private starting?: Promise<DaemonReadyInfo>;
  private readyInfo?: DaemonReadyInfo;
  private currentState: ConnectionStatus = "idle";

  constructor(private readonly options: LocalDaemonHostOptions) {}

  start(): Promise<DaemonReadyInfo> {
    if (this.readyInfo && this.active && this.active.child.exitCode === null) return Promise.resolve(this.readyInfo);
    if (this.starting) return this.starting;
    this.starting = this.doStart().finally(() => { this.starting = undefined; });
    return this.starting;
  }

  async stop(): Promise<void> {
    const active = this.active;
    if (!active) {
      this.readyInfo = undefined;
      this.setState("idle");
      return;
    }
    active.intentional = true;
    const info = this.readyInfo;
    if (info) await postDaemonShutdown(info).catch(() => false);
    const graceful = await waitForExit(active.exitPromise, 4000);
    if (!graceful) await forceTerminate(active);
    if (this.active === active) this.active = undefined;
    this.readyInfo = undefined;
    this.setState("idle");
  }

  async restart(): Promise<DaemonReadyInfo> {
    await this.stop();
    return this.start();
  }

  info(): DaemonReadyInfo | undefined {
    return this.readyInfo;
  }

  state(): ConnectionStatus {
    return this.currentState;
  }

  private async doStart(): Promise<DaemonReadyInfo> {
    if (this.active) await this.stop();
    mkdirSync(this.options.dataDir, { recursive: true });
    this.setState("connecting");
    const execPath = this.options.execPath ?? process.execPath;
    const child = spawn(execPath, [this.options.serverEntry], {
      cwd: this.options.dataDir,
      env: {
        ...process.env,
        ...this.options.env,
        ELECTRON_RUN_AS_NODE: "1",
        TOMIA_DATA_DIR: this.options.dataDir,
        TOMIA_DESKTOP_MODE: "1",
        TOMIA_READY_STDOUT: "1",
      },
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!child.pid) throw new Error(`Failed to start Tomia daemon: ${this.options.serverEntry}`);
    if (!child.stdout || !child.stderr) throw new Error("Tomia daemon stdio pipes are unavailable");

    let active: ActiveChild;
    const exitPromise = new Promise<ExitResult>((resolveExit) => {
      child.once("exit", (code, signal) => {
        if (this.active === active) {
          this.active = undefined;
          this.readyInfo = undefined;
          if (active.intentional) this.setState("idle");
          else this.setState("error", `Tomia daemon exited unexpectedly: code=${code ?? "null"}, signal=${signal ?? "none"}${formatTail(active.stderrTail)}`);
        }
        resolveExit({ code, signal });
      });
    });
    active = { child, exitPromise, intentional: false, stderrTail: "" };
    this.active = active;

    const readyTimeoutMs = resolveReadyTimeoutMs(this.options.readyTimeoutMs);
    const readyPromise = new Promise<DaemonReadyInfo>((resolveReady, rejectReady) => {
      let settled = false;
      const timer = setTimeout(() => {
        fail(new Error(`Tomia daemon ready timeout after ${readyTimeoutMs}ms (pid=${child.pid ?? "unknown"})${formatTail(active.stderrTail)}`));
      }, readyTimeoutMs);
      const succeed = (info: DaemonReadyInfo) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolveReady(info);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.active === active) this.active = undefined;
        const cleanupError = terminateFailedProcessTree(child.pid);
        if (cleanupError) error.message = `${error.message}\n${cleanupError}`;
        this.setState("error", error.message);
        rejectReady(error);
      };
      child.once("error", (error) => fail(new Error(`Failed to start Tomia daemon: ${error.message}`)));
      active.exitPromise.then(({ code, signal }) => {
        if (!settled) fail(new Error(`Tomia daemon exited before ready: code=${code ?? "null"}, signal=${signal ?? "none"}${formatTail(active.stderrTail)}`));
      });
      let stdoutBuffer = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdoutBuffer += chunk;
        let newline = stdoutBuffer.indexOf("\n");
        while (newline >= 0) {
          const line = stdoutBuffer.slice(0, newline);
          stdoutBuffer = stdoutBuffer.slice(newline + 1);
          newline = stdoutBuffer.indexOf("\n");
          const ready = parseReadyLine(line);
          if (ready) succeed(ready);
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        active.stderrTail = `${active.stderrTail}${chunk}`.slice(-4096);
      });
    });

    const ready = await readyPromise;
    this.readyInfo = ready;
    this.setState("connected");
    return ready;
  }

  private setState(state: ConnectionStatus, error?: string): void {
    if (this.currentState === state && error === undefined) return;
    this.currentState = state;
    this.options.onStateChange?.(state, error);
  }
}

async function postDaemonShutdown(info: DaemonReadyInfo): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${info.port}/api/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tomia-token": info.token },
    body: JSON.stringify({ jsonrpc: "2.0", id: "desktop-shutdown", method: "daemon.shutdown", params: {} }),
    signal: AbortSignal.timeout(1500),
  });
  return response.ok;
}

function terminateFailedProcessTree(pid: number | undefined): string | undefined {
  if (!pid || pid <= 0) return undefined;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    return result.error ? `Failed to terminate timed-out Tomia daemon process tree ${pid}: ${result.error.message}` : undefined;
  }
  try {
    signalProcessTree(pid, "SIGKILL");
    return undefined;
  } catch (error) {
    return `Failed to terminate timed-out Tomia daemon process tree ${pid}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function forceTerminate(active: ActiveChild): Promise<void> {
  const pid = active.child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    if (result.error) throw result.error;
    if (!await waitForExit(active.exitPromise, 2000)) throw new Error(`Timed out waiting for Tomia daemon process tree to exit: ${pid}`);
    return;
  }
  signalProcessTree(pid, "SIGTERM");
  if (await waitForExit(active.exitPromise, 1000)) return;
  signalProcessTree(pid, "SIGKILL");
  if (!await waitForExit(active.exitPromise, 1000)) throw new Error(`Timed out waiting for Tomia daemon process tree to exit: ${pid}`);
}

function signalProcessTree(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 0 || process.platform === "win32") return;
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function waitForExit(exitPromise: Promise<ExitResult>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), timeoutMs);
    void exitPromise.then(() => {
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

function formatTail(stderrTail: string): string {
  const tail = stderrTail.trim();
  return tail ? `\nstderr: ${tail}` : "";
}
