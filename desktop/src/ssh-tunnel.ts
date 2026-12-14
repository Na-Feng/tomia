import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createServer, createConnection } from "node:net";
import type { ConnectionStatus, SshConnectionProfile } from "./types.js";

export interface SshTunnelInfo {
  url: string;
  localPort: number;
  remotePort: number;
}

interface TunnelRecord {
  id: string;
  profile: SshConnectionProfile;
  token: string;
  remotePort: number;
  localPort: number;
  url: string;
  child?: ChildProcess;
  exitPromise?: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  intentional: boolean;
  stderrTail: string;
  state: ConnectionStatus;
  error?: string;
  reconnectAttempts: number;
  reconnectTimer?: NodeJS.Timeout;
}

const RETRY_DELAYS = [1000, 2000, 4000, 8000, 15000];

export function buildSshTunnelArgs(profile: SshConnectionProfile, localPort: number, remotePort: number): string[] {
  return [
    "-N",
    "-o", "BatchMode=yes",
    "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-p", String(profile.port ?? 22),
    ...(profile.identityFile ? ["-i", profile.identityFile] : []),
    "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
    sshTarget(profile),
  ];
}

export function buildSshProbeArgs(profile: SshConnectionProfile): string[] {
  const statusCommand = "tomia daemon status";
  const command = profile.remoteProjectDir ? `cd ${shellQuote(profile.remoteProjectDir)} && ${statusCommand}` : statusCommand;
  return [
    "-o", "BatchMode=yes",
    "-o", "ConnectTimeout=8",
    "-p", String(profile.port ?? 22),
    ...(profile.identityFile ? ["-i", profile.identityFile] : []),
    sshTarget(profile),
    command,
  ];
}

export function parseRemoteDaemonStatus(stdout: string): { port: number; token: string } | undefined {
  const candidates = [stdout.trim(), ...stdout.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("{"))];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const parsed = parseJsonObject(candidate);
    const result = parseWebUrl(parsed?.web);
    if (result) return result;
  }
  const match = stdout.match(/(?:^|\s)web=(\S+)/);
  return match ? parseWebUrl(match[1]) : undefined;
}

export function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to allocate a loopback TCP port"));
        return;
      }
      server.close((error) => error ? reject(error) : resolvePort(address.port));
    });
  });
}

export class SshTunnelManager {
  private readonly tunnels = new Map<string, TunnelRecord>();
  private readonly pending = new Map<string, Promise<SshTunnelInfo>>();
  private readonly states = new Map<string, { state: ConnectionStatus; error?: string }>();

  constructor(private readonly onStateChange?: (id: string, state: ConnectionStatus, error?: string) => void) {}

  connect(profile: SshConnectionProfile, tokenOverride?: string): Promise<SshTunnelInfo> {
    const active = this.tunnels.get(profile.id);
    if (active?.child && active.child.exitCode === null && active.child.signalCode === null && active.state === "connected") return Promise.resolve(infoFor(active));
    const pending = this.pending.get(profile.id);
    if (pending) return pending;
    const promise = this.establish(profile, tokenOverride);
    this.pending.set(profile.id, promise);
    return promise.finally(() => {
      if (this.pending.get(profile.id) === promise) this.pending.delete(profile.id);
    });
  }

  async test(profile: SshConnectionProfile, tokenOverride?: string): Promise<{ ok: true; latencyMs: number; remotePort: number }> {
    const existed = this.tunnels.get(profile.id)?.state === "connected";
    const started = performance.now();
    const info = await this.connect(profile, tokenOverride);
    const record = this.tunnels.get(profile.id);
    if (!record) throw new Error("SSH tunnel disconnected before the connectivity test completed");
    try {
      const response = await fetch(`http://127.0.0.1:${info.localPort}/api/status`, {
        headers: { "x-tomia-token": record.token },
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) throw new Error(`Remote Tomia status check failed with HTTP ${response.status}`);
      await response.arrayBuffer();
      return { ok: true, latencyMs: Math.round(performance.now() - started), remotePort: info.remotePort };
    } finally {
      if (!existed) await this.disconnect(profile.id);
    }
  }

  async disconnect(id: string): Promise<void> {
    const record = this.tunnels.get(id);
    if (!record) {
      this.emit(id, "idle");
      return;
    }
    record.intentional = true;
    if (record.reconnectTimer) clearTimeout(record.reconnectTimer);
    await terminateChild(record);
    this.tunnels.delete(id);
    this.emit(id, "idle");
  }

  async stopAll(): Promise<void> {
    const results = await Promise.allSettled([...this.tunnels.keys()].map((id) => this.disconnect(id)));
    const failed = results.find((result) => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason instanceof Error ? failed.reason : new Error(String(failed.reason));
  }

  getState(id: string): { state: ConnectionStatus; error?: string } {
    return this.states.get(id) ?? { state: "idle" };
  }

  private async establish(profile: SshConnectionProfile, tokenOverride?: string): Promise<SshTunnelInfo> {
    let remotePort = profile.remoteWebPort;
    let token = tokenOverride || profile.token;
    if (!remotePort || !token) {
      const probed = parseRemoteDaemonStatus(await runSshProbe(profile));
      if (!probed) throw new Error("Unable to discover the remote Tomia daemon; fill remoteWebPort/token or run `tomia daemon start` on the remote host");
      remotePort ||= probed.port;
      token ||= probed.token;
    }
    if (!remotePort || !token) throw new Error("SSH connection requires remoteWebPort and token when automatic discovery is unavailable");
    const previous = this.tunnels.get(profile.id);
    if (previous) {
      previous.intentional = true;
      if (previous.reconnectTimer) clearTimeout(previous.reconnectTimer);
      await terminateChild(previous);
    }
    const localPort = await findFreeLoopbackPort();
    const record: TunnelRecord = {
      id: profile.id,
      profile,
      token,
      remotePort,
      localPort,
      url: `http://127.0.0.1:${localPort}/?token=${encodeURIComponent(token)}`,
      intentional: false,
      stderrTail: "",
      state: "connecting",
      reconnectAttempts: 0,
    };
    this.tunnels.set(profile.id, record);
    this.emit(record.id, "connecting");
    try {
      this.spawnTunnel(record);
      await waitForTunnel(record, 10_000);
      record.state = "connected";
      record.error = undefined;
      record.reconnectAttempts = 0;
      this.emit(record.id, "connected");
      return infoFor(record);
    } catch (error) {
      record.intentional = true;
      if (record.reconnectTimer) clearTimeout(record.reconnectTimer);
      await terminateChild(record);
      this.tunnels.delete(record.id);
      const message = error instanceof Error ? error.message : String(error);
      this.emit(record.id, "error", message);
      throw error;
    }
  }

  private spawnTunnel(record: TunnelRecord): void {
    const child = spawn("ssh", buildSshTunnelArgs(record.profile, record.localPort, record.remotePort), {
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    record.child = child;
    record.stderrTail = "";
    if (child.stderr) {
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        record.stderrTail = `${record.stderrTail}${chunk}`.slice(-4096);
      });
    }
    record.exitPromise = new Promise((resolveExit) => {
      child.once("exit", (code, signal) => resolveExit({ code, signal }));
    });
    child.once("error", (error) => {
      record.stderrTail = `${record.stderrTail}${error.message}`.slice(-4096);
    });
    record.exitPromise.then(({ code, signal }) => {
      if (record.intentional || this.tunnels.get(record.id) !== record) return;
      const detail = `SSH tunnel exited unexpectedly: code=${code ?? "null"}, signal=${signal ?? "none"}${formatTail(record.stderrTail)}`;
      record.error = detail;
      this.scheduleReconnect(record, detail);
    });
  }

  private scheduleReconnect(record: TunnelRecord, reason: string): void {
    if (record.intentional || record.reconnectTimer) return;
    if (record.reconnectAttempts >= RETRY_DELAYS.length) {
      record.state = "error";
      record.error = reason;
      this.emit(record.id, "error", reason);
      return;
    }
    const delay = RETRY_DELAYS[record.reconnectAttempts]!;
    record.reconnectAttempts += 1;
    record.state = "reconnecting";
    this.emit(record.id, "reconnecting", reason);
    record.reconnectTimer = setTimeout(() => {
      record.reconnectTimer = undefined;
      void this.reconnectOnce(record);
    }, delay);
  }

  private async reconnectOnce(record: TunnelRecord): Promise<void> {
    if (record.intentional || this.tunnels.get(record.id) !== record) return;
    try {
      this.spawnTunnel(record);
      await waitForTunnel(record, 10_000);
      record.state = "connected";
      record.error = undefined;
      record.reconnectAttempts = 0;
      this.emit(record.id, "connected");
    } catch (error) {
      await terminateChild(record).catch((terminateError) => {
        record.stderrTail = `${record.stderrTail}${terminateError instanceof Error ? terminateError.message : String(terminateError)}`.slice(-4096);
      });
      this.scheduleReconnect(record, error instanceof Error ? error.message : String(error));
    }
  }

  private emit(id: string, state: ConnectionStatus, error?: string): void {
    this.states.set(id, { state, ...(error ? { error } : {}) });
    this.onStateChange?.(id, state, error);
  }
}

function parseJsonObject(raw: string): { web?: unknown } | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "object" && parsed !== null ? parsed as { web?: unknown } : undefined;
  } catch {
    return undefined;
  }
}

function sshTarget(profile: SshConnectionProfile): string {
  return profile.user ? `${profile.user}@${profile.host}` : profile.host;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

function parseWebUrl(raw: unknown): { port: number; token: string } | undefined {
  if (typeof raw !== "string") return undefined;
  try {
    const url = new URL(raw);
    const token = url.searchParams.get("token");
    const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
    if (!token || !Number.isInteger(port) || port < 1 || port > 65535) return undefined;
    return { port, token };
  } catch {
    return undefined;
  }
}

function runSshProbe(profile: SshConnectionProfile): Promise<string> {
  return new Promise((resolveProbe, reject) => {
    const child = spawn("ssh", buildSshProbeArgs(profile), { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Timed out probing remote Tomia daemon status"));
    }, 10_000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4096); });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`Failed to execute ssh for remote daemon discovery: ${error.message}`));
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolveProbe(stdout);
      else reject(new Error(`Remote daemon discovery failed with ssh exit code ${code ?? "null"}${formatTail(stderr)}`));
    });
  });
}

async function waitForTunnel(record: TunnelRecord, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  let exitDetail = "SSH tunnel exited before the local port became reachable";
  void record.exitPromise?.then(({ code, signal }) => {
    exited = true;
    exitDetail = `SSH tunnel exited before the local port became reachable: code=${code ?? "null"}, signal=${signal ?? "none"}${formatTail(record.stderrTail)}`;
  });
  while (Date.now() < deadline) {
    if (await canConnectLoopback(record.localPort)) return;
    if (exited) throw new Error(exitDetail);
    await delay(100);
  }
  throw new Error(`Timed out waiting for SSH tunnel on 127.0.0.1:${record.localPort}${formatTail(record.stderrTail)}`);
}

function canConnectLoopback(port: number): Promise<boolean> {
  return new Promise((resolveConnect) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    socket.once("connect", () => {
      socket.end();
      resolveConnect(true);
    });
    socket.once("error", () => resolveConnect(false));
    socket.setTimeout(1000, () => {
      socket.destroy();
      resolveConnect(false);
    });
  });
}

async function terminateChild(record: TunnelRecord): Promise<void> {
  const child = record.child;
  if (!child || child.exitCode !== null) return;
  const pid = child.pid;
  if (!pid) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    if (result.error) throw result.error;
  } else {
    try {
      process.kill(-pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  if (await waitForExit(record.exitPromise, 2000)) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  if (!await waitForExit(record.exitPromise, 1000)) throw new Error(`Timed out waiting for SSH tunnel process to exit: ${pid}`);
}

function waitForExit(exitPromise: TunnelRecord["exitPromise"], timeoutMs: number): Promise<boolean> {
  if (!exitPromise) return Promise.resolve(true);
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), timeoutMs);
    void exitPromise.then(() => {
      clearTimeout(timer);
      resolveWait(true);
    });
  });
}

function infoFor(record: TunnelRecord): SshTunnelInfo {
  return { url: record.url, localPort: record.localPort, remotePort: record.remotePort };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function formatTail(stderrTail: string): string {
  const tail = stderrTail.trim();
  return tail ? `\nstderr: ${tail}` : "";
}
