import { createHash } from "node:crypto";
import type { ChildProcess } from "node:child_process";
import { processSupervisor } from "../process-supervisor.js";
import { TOMIA_VERSION } from "../version.js";
import { RpcProcess } from "./rpc.js";
import { findSystemBinary } from "./engine-binaries.js";
import type { SessionSpec } from "../types.js";

export const DEFAULT_CODEX_POOL_IDLE_MS = 15 * 60 * 1000;

export interface CodexPoolSubscriber {
  sessionId: string;
  onRequest: (method: string, params: unknown) => Promise<unknown>;
  onNotification: (method: string, params: unknown) => void;
  onExit: (error: Error) => void;
}

export interface PooledCodexServer {
  key: string;
  binary: string;
  args: string[];
  child: ChildProcess;
  rpc: RpcProcess;
  ready: Promise<void>;
  sessions: Map<string, CodexPoolSubscriber>;
  threads: Map<string, CodexPoolSubscriber>;
  lastIdleAt?: number;
  closed: boolean;
}

export interface CodexPoolLease {
  entry: PooledCodexServer;
  bindThread: (threadId: string) => void;
  unbindThread: (threadId: string) => void;
  release: (threadId?: string) => void;
}

export type CodexPoolSpawnFn = (binary: string, args: string[], cwd: string, env: Record<string, string>) => ChildProcess;

function hashSecret(value: string | undefined): string {
  return value ? createHash("sha256").update(value).digest("hex").slice(0, 16) : "";
}

export function buildCodexPoolKey(spec: SessionSpec, binary: string, args: string[]): string {
  const payload = {
    binary,
    args,
    codexHome: spec.env.CODEX_HOME ?? "",
    providerSource: spec.providerSource ?? "native",
    magpieBaseUrl: spec.magpieBaseUrl ?? "",
    openaiKey: hashSecret(spec.env.OPENAI_API_KEY),
    magpieKey: hashSecret(spec.env.TOMIA_MAGPIE_KEY),
    customKey: hashSecret(spec.env.TOMIA_CUSTOM_API_KEY),
    mcpToken: hashSecret(spec.mcpToken),
    mcpUrl: spec.mcpUrl ?? "",
    externalMcpServers: spec.externalMcpServers ?? [],
  };
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 24);
}

export function extractCodexThreadId(params: unknown): string | undefined {
  if (!params || typeof params !== "object") return undefined;
  const record = params as Record<string, unknown>;
  if (typeof record.threadId === "string" && record.threadId) return record.threadId;
  if (typeof record.thread_id === "string" && record.thread_id) return record.thread_id;
  if (record.thread && typeof record.thread === "object") {
    const id = (record.thread as Record<string, unknown>).id;
    if (typeof id === "string" && id) return id;
  }
  return undefined;
}

export class CodexAppServerPool {
  private readonly entries = new Map<string, PooledCodexServer>();

  constructor(
    private readonly spawnFn: CodexPoolSpawnFn = (binary, args, cwd, env) => processSupervisor.spawn(binary, args, cwd, env),
  ) {}

  size(): number {
    return this.entries.size;
  }

  async acquire(spec: SessionSpec, subscriber: CodexPoolSubscriber): Promise<CodexPoolLease> {
    const binary = findSystemBinary("codex", spec.command);
    if (!binary) {
      throw new Error("未检测到 Codex CLI，请先运行 npm install -g @openai/codex 或在「设置 → 引擎」中指定路径");
    }
    const args = spec.args ?? ["app-server", "--stdio"];
    const key = buildCodexPoolKey(spec, binary, args);
    let entry = this.entries.get(key);
    if (entry?.closed) {
      this.entries.delete(key);
      entry = undefined;
    }
    if (!entry) {
      entry = this.createEntry(key, binary, args, spec);
      this.entries.set(key, entry);
    }
    entry.lastIdleAt = undefined;
    entry.sessions.set(subscriber.sessionId, subscriber);
    try {
      await entry.ready;
    } catch (error) {
      entry.sessions.delete(subscriber.sessionId);
      if (entry.sessions.size === 0) {
        await this.destroyEntry(entry, "codex_init_failed");
      }
      throw error;
    }
    const activeEntry = entry;
    let released = false;
    return {
      entry: activeEntry,
      bindThread: (threadId: string) => {
        activeEntry.threads.set(threadId, subscriber);
      },
      unbindThread: (threadId: string) => {
        if (activeEntry.threads.get(threadId) === subscriber) activeEntry.threads.delete(threadId);
      },
      release: (threadId?: string) => {
        if (released) return;
        released = true;
        if (threadId && activeEntry.threads.get(threadId) === subscriber) {
          activeEntry.threads.delete(threadId);
        }
        for (const [tid, sub] of activeEntry.threads) {
          if (sub === subscriber) activeEntry.threads.delete(tid);
        }
        activeEntry.sessions.delete(subscriber.sessionId);
        if (activeEntry.sessions.size === 0 && !activeEntry.closed) {
          activeEntry.lastIdleAt = Date.now();
        }
      },
    };
  }

  async reapIdle(now = Date.now(), idleMs = DEFAULT_CODEX_POOL_IDLE_MS): Promise<number> {
    let reaped = 0;
    for (const entry of [...this.entries.values()]) {
      if (entry.closed || entry.sessions.size > 0 || entry.lastIdleAt === undefined) continue;
      if (now - entry.lastIdleAt < idleMs) continue;
      await this.destroyEntry(entry, "codex_pool_idle");
      reaped += 1;
    }
    return reaped;
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.entries.values()].map((entry) => this.destroyEntry(entry, "codex_pool_shutdown")));
  }

  private createEntry(key: string, binary: string, args: string[], spec: SessionSpec): PooledCodexServer {
    const env = { ...spec.env, ...(spec.mcpToken ? { TOMIA_SESSION_TOKEN: spec.mcpToken } : {}) };
    const child = this.spawnFn(binary, args, spec.cwd, env);
    if (child.pid) spec.onProcess?.(child.pid);
    const entry: PooledCodexServer = {
      key,
      binary,
      args,
      child,
      rpc: undefined as unknown as RpcProcess,
      ready: Promise.resolve(),
      sessions: new Map(),
      threads: new Map(),
      closed: false,
    };
    entry.rpc = new RpcProcess(
      child,
      (method, params) => this.routeRequest(entry, method, params),
      (method, params) => this.routeNotification(entry, method, params),
      (error) => {
        if (entry.closed) return;
        entry.closed = true;
        if (this.entries.get(key) === entry) this.entries.delete(key);
        const subscribers = [...entry.sessions.values()];
        entry.sessions.clear();
        entry.threads.clear();
        for (const sub of subscribers) sub.onExit(error);
      },
    );
    entry.ready = (async () => {
      await entry.rpc.request("initialize", {
        clientInfo: { name: "tomia", title: "Tomia", version: TOMIA_VERSION },
        capabilities: { experimentalApi: true },
      });
      entry.rpc.notify("initialized", {});
    })();
    return entry;
  }

  private async destroyEntry(entry: PooledCodexServer, reason: string): Promise<void> {
    if (entry.closed) return;
    entry.closed = true;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.sessions.clear();
    entry.threads.clear();
    await entry.rpc.terminate(reason).catch(() => undefined);
    entry.rpc.close();
  }

  private routeRequest(entry: PooledCodexServer, method: string, params: unknown): Promise<unknown> {
    const subscriber = this.resolveSubscriber(entry, params);
    if (!subscriber) return Promise.reject(new Error(`No active Codex session for request ${method}`));
    return subscriber.onRequest(method, params);
  }

  private routeNotification(entry: PooledCodexServer, method: string, params: unknown): void {
    const subscriber = this.resolveSubscriber(entry, params);
    subscriber?.onNotification(method, params);
  }

  private resolveSubscriber(entry: PooledCodexServer, params: unknown): CodexPoolSubscriber | undefined {
    const threadId = extractCodexThreadId(params);
    if (threadId) {
      const bound = entry.threads.get(threadId);
      if (bound) return bound;
    }
    if (entry.sessions.size === 1) return entry.sessions.values().next().value;
    return undefined;
  }
}
