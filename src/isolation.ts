import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";
import type { Database } from "./db.js";
import type { EnvironmentSpec, LeaseRecord, RoleSpec, SessionSpec } from "./types.js";
import { runCommand } from "./git.js";
import { isWithinDirectory, prepareSpawnCommand, shellCommand, terminateProcessTree } from "./platform.js";
import { processSupervisor } from "./process-supervisor.js";

export class LeaseManager {
  private allocation = Promise.resolve();

  constructor(private readonly db: Database, private readonly environment: EnvironmentSpec) {}

  allocate(workerId: string): Promise<Record<string, string>> {
    const operation = this.allocation.then(() => this.allocateNow(workerId));
    this.allocation = operation.then(() => undefined, () => undefined);
    return operation;
  }

  private async allocateNow(workerId: string): Promise<Record<string, string>> {
    const result: Record<string, string> = {};
    for (const [name, definition] of Object.entries(this.environment.leases)) {
      if (definition.type !== "port") continue;
      const [start, end] = definition.range ?? [4100, 4199];
      const taken = new Set(this.db.list<LeaseRecord>("lease").filter((lease) => lease.kind === "port").map((lease) => Number(lease.value)));
      let selected: number | undefined;
      for (let candidate = start; candidate <= end; candidate++) if (!taken.has(candidate) && await portAvailable(candidate)) { selected = candidate; break; }
      if (selected === undefined) throw new Error(`No free port for ${name}`);
      result[name] = String(selected);
    }
    this.db.transaction(() => {
      for (const [name, definition] of Object.entries(this.environment.leases)) {
        if (definition.type === "port") {
          this.save({ id: randomBytes(8).toString("hex"), worker_id: workerId, kind: "port", value: result[name] ?? "", heartbeat_at: new Date().toISOString() });
        } else {
          const id = randomBytes(6).toString("hex");
          result[name] = (definition.template ?? `${name}_{{lease_id}}`).replaceAll("{{lease_id}}", id);
          this.save({ id: randomBytes(8).toString("hex"), worker_id: workerId, kind: "name", value: result[name] ?? "", heartbeat_at: new Date().toISOString() });
        }
      }
    });
    return result;
  }

  release(workerId: string): void {
    for (const lease of this.db.list<LeaseRecord>("lease")) if (lease.worker_id === workerId) this.db.delete("lease", lease.id);
  }

  heartbeat(workerId: string): void {
    for (const lease of this.db.list<LeaseRecord>("lease")) if (lease.worker_id === workerId) this.save({ ...lease, heartbeat_at: new Date().toISOString() });
  }

  reap(): string[] {
    const reaped: string[] = [];
    for (const lease of this.db.list<LeaseRecord>("lease")) {
      if (Date.now() - Date.parse(lease.heartbeat_at) > 60_000) {
        this.db.delete("lease", lease.id);
        reaped.push(lease.id);
      }
    }
    return reaped;
  }

  private save(lease: LeaseRecord): void {
    this.db.put("lease", lease.id, lease);
  }
}

export async function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolveResult, reject) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => { if (error.code === "EADDRINUSE") resolveResult(false); else reject(error); });
    server.listen(port, "127.0.0.1", () => server.close(() => resolveResult(true)));
  });
}

export function sandboxCommand(spec: Pick<SessionSpec, "sandbox" | "cwd">, command: string, args: string[]): { command: string; args: string[] } {
  if (spec.sandbox === "L0" || spec.sandbox === "L1") return { command, args };
  if (process.platform === "darwin" && spec.sandbox === "L2") {
    const escaped = [command, ...args].map(shellQuote).join(" ");
    const profile = `(version 1)(allow default)(deny file-read* (regex #"^${escapeRegex(spec.cwd.slice(0, spec.cwd.lastIndexOf("/")))}/"))(allow file-read* (subpath "${spec.cwd}"))(deny network*)`;
    return { command: "sandbox-exec", args: ["-p", profile, "/bin/sh", "-c", escaped] };
  }
  if (process.platform === "linux" && spec.sandbox === "L2") {
    return { command: "bwrap", args: ["--die-with-parent", "--unshare-all", "--ro-bind", "/", "/", "--tmpfs", "/tmp", "--bind", spec.cwd, spec.cwd, "--chdir", spec.cwd, command, ...args] };
  }
  if (spec.sandbox === "L3") {
    return { command: "docker", args: ["run", "--rm", "--network", "none", "--volume", `${spec.cwd}:${spec.cwd}`, "--workdir", spec.cwd, "node:22-bookworm", command, ...args] };
  }
  throw new Error(`Sandbox ${spec.sandbox} is not supported on ${process.platform}`);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class ProcessGroups {
  private readonly groups = new Map<string, ChildProcess>();

  spawn(key: string, command: string, args: string[], options: { cwd: string; env: Record<string, string | undefined>; sandbox: RoleSpec["sandbox"] }): ChildProcess {
    const wrapped = sandboxCommand({ sandbox: options.sandbox, cwd: options.cwd }, command, args);
    const prepared = prepareSpawnCommand(wrapped.command, wrapped.args, { env: options.env });
    const spawnEnv = prepared.envPatch ? { ...options.env, ...prepared.envPatch } : options.env;
    const child = spawn(prepared.command, prepared.args, { cwd: options.cwd, env: spawnEnv, shell: prepared.shell, detached: process.platform !== "win32", windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    if (!child.pid) throw new Error(`Failed to spawn ${command}`);
    processSupervisor.register(child, prepared.command);
    this.groups.set(key, child);
    child.on("exit", () => this.groups.delete(key));
    return child;
  }

  async terminate(key: string, graceMs = 2000): Promise<void> {
    const child = this.groups.get(key);
    if (!child?.pid) return;
    terminateProcessTree(child.pid, "SIGTERM");
    await new Promise((resolveResult) => {
      const timer = setTimeout(() => {
        if (child.pid) terminateProcessTree(child.pid, "SIGKILL");
        resolveResult(undefined);
      }, graceMs);
      child.once("exit", () => { clearTimeout(timer); resolveResult(undefined); });
    });
    this.groups.delete(key);
  }

  async terminateAll(): Promise<void> {
    for (const key of [...this.groups.keys()]) await this.terminate(key);
  }


}

export async function runSetup(spec: EnvironmentSpec, cwd: string, env: Record<string, string>): Promise<void> {
  for (const command of spec.setup) {
    const shell = shellCommand(command);
    const result = await runCommand(shell.file, shell.args, cwd, env);
    if (result.code !== 0) throw new Error(`Environment setup failed: ${command}\n${result.stderr || result.stdout}`);
  }
}

export async function runTeardown(spec: EnvironmentSpec, cwd: string, env: Record<string, string>): Promise<void> {
  for (const command of [...spec.teardown].reverse()) {
    const shell = shellCommand(command);
    const result = await runCommand(shell.file, shell.args, cwd, env);
    if (result.code !== 0) throw new Error(`Environment teardown failed: ${command}\n${result.stderr || result.stdout}`);
  }
}

export function projectPath(root: string, candidate: string): string {
  const absolute = resolve(root, candidate);
  if (!isWithinDirectory(root, absolute)) throw new Error(`Path escapes project: ${candidate}`);
  return absolute;
}
