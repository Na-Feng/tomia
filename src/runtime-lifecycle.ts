import { errorMessage, type Logger } from "./log.js";
import type { Database } from "./db.js";
import type { McpGateway } from "./mcp.js";
import type { WebConsole } from "./web.js";
import type { RpcServer } from "./rpc-server.js";
import type { CommittedEventBus } from "./event-bus.js";
import type { Orchestrator } from "./orchestrator.js";
import type { CollabManager } from "./collab.js";
import type { FusionManager } from "./fusion.js";
import type { AssistantManager } from "./assistant-runtime.js";
import type { ThreadManager } from "./threads.js";
import type { RecoveryCoordinator } from "./recovery.js";

export type RuntimeState = "starting" | "recovering" | "ready" | "stopping" | "stopped" | "failed";

export class RuntimeNotReadyError extends Error {
  readonly code = -32002;

  constructor(readonly state: RuntimeState) {
    super(`Runtime is not ready (state: ${state})`);
    this.name = "RuntimeNotReadyError";
  }
}

export interface RuntimeLifecycleHooks {
  project: string;
  socketPath: string;
  log: Logger;
  db: Database;
  gateway: McpGateway;
  web: WebConsole;
  rpc: RpcServer;
  events: CommittedEventBus;
  orchestrator: Orchestrator;
  collab: CollabManager;
  fusion: FusionManager;
  assistants: AssistantManager;
  threads: ThreadManager;
  recovery: RecoveryCoordinator;
  unsubscribeRpcEvents: () => void;
  closeGitWatch?: () => void;
  startLan?: () => Promise<void>;
  stopLan?: () => Promise<void>;
  reapPools?: (now: number) => Promise<void>;
  shutdownPools?: () => Promise<void>;
  warmup?: () => Promise<void>;
}

export class RuntimeLifecycle {
  private timer?: NodeJS.Timeout;
  private loopPromise?: Promise<void>;
  private stopping = false;
  private lastIdleReapAt = 0;
  private state: RuntimeState = "starting";

  constructor(private readonly hooks: RuntimeLifecycleHooks) {}

  isReady(): boolean {
    return this.state === "ready";
  }

  isStopping(): boolean {
    return this.stopping;
  }

  assertReady(): void {
    if (!this.isReady()) throw new RuntimeNotReadyError(this.state);
  }

  async start(): Promise<void> {
    const h = this.hooks;
    this.state = "recovering";
    try {
      const url = await h.gateway.start();
      h.orchestrator.setMcpUrl(url, (token) => h.gateway.revoke(token));
      const web = await h.web.start();
      if (h.startLan) await h.startLan().catch((error) => h.log.error("daemon.lan_start.failed", { error: error instanceof Error ? error.message : String(error) }));
      await h.recovery.run();
      await h.rpc.listen(h.socketPath);
      this.state = "ready";
      this.timer = setInterval(() => {
        if (this.stopping || this.loopPromise) return;
        this.loopPromise = this.loop().finally(() => { this.loopPromise = undefined; });
      }, 250);
      h.log.info("daemon.started", { project: h.project, socket: h.socketPath, mcp: url, web });
      if (process.env.TOMIA_DISABLE_STARTUP_WARMUP !== "1" && h.warmup) void h.warmup().catch((error) => h.log.warn("daemon.warmup.failed", { error: errorMessage(error) }));
    } catch (error) {
      this.state = "failed";
      throw error;
    }
  }

  async stop(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.state = "stopping";
    const h = this.hooks;
    if (this.timer) clearInterval(this.timer);
    if (this.loopPromise) await this.loopPromise;
    h.closeGitWatch?.();
    h.unsubscribeRpcEvents();
    h.events.close();
    await h.gateway.close();
    if (h.stopLan) await h.stopLan().catch(() => undefined);
    await h.web.close();
    await h.rpc.close(h.socketPath);
    await h.collab.shutdown();
    await h.fusion.shutdown();
    await h.assistants.shutdown();
    await h.threads.shutdown();
    await h.orchestrator.shutdown();
    await h.shutdownPools?.().catch(() => undefined);
    h.db.close();
    this.state = "stopped";
    h.log.info("daemon.stopped");
  }

  private async loop(): Promise<void> {
    const h = this.hooks;
    try {
      await h.orchestrator.tick();
      const now = Date.now();
      if (now - this.lastIdleReapAt >= 60_000) {
        this.lastIdleReapAt = now;
        await this.reap("threads", h.threads.reapIdleSessions(now));
        await this.reap("fusion", h.fusion.reapIdleSessions(now));
        await this.reap("assistants", h.assistants.reapIdleSessions(now));
        await this.reap("pools", h.reapPools?.(now));
      }
    } catch (error) {
      h.log.error("daemon.loop.failed", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async reap(step: string, operation: Promise<unknown> | undefined): Promise<void> {
    try {
      await operation;
    } catch (error) {
      this.hooks.log.warn("daemon.reap.failed", { step, error: errorMessage(error) });
    }
  }
}
