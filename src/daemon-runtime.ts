import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Database } from "./db.js";
import { Logger, errorMessage } from "./log.js";
import { readRedactedFileTail, resolveLogFilePath } from "./diagnostics.js";
import { runtimePaths, type RuntimePaths } from "./paths.js";
import { loadConfigOrDefault, loadDefaultConfig } from "./config.js";
import { PolicyStore } from "./policy-store.js";
import { probeMagpie, resolveMagpieBaseUrl, resolveMagpieConfigDir } from "./discovery.js";
import { Orchestrator } from "./orchestrator.js";
import { ThreadManager } from "./threads.js";
import { ThreadLifecycleService } from "./thread-lifecycle.js";
import { McpGateway } from "./mcp.js";
import { RpcServer } from "./rpc-server.js";
import { WebConsole } from "./web.js";
import { LanAccessManager } from "./lan-access.js";
import { LanDiscoveryResponder } from "./lan-discovery.js";
import { createAdapters } from "./adapters/registry.js";
import { CodexAdapter } from "./adapters/codex.js";
import { ProviderStore } from "./providers.js";
import { CollabConfigStore } from "./collab-config.js";
import { CollabManager } from "./collab.js";
import { FusionConfigStore } from "./fusion-config.js";
import { AssistantStore } from "./assistants.js";
import { AssistantManager } from "./assistant-runtime.js";
import { buildAssistantDirective, buildAssistantRoster } from "./assistant-prompts.js";
import { FusionManager } from "./fusion.js";
import { ImageToolService } from "./image-service.js";
import { postWebhook } from "./notify.js";
import { daemonBuildId } from "./build-id.js";
import { PipelineService } from "./pipeline-service.js";
import { CommittedEventBus } from "./event-bus.js";
import { RpcRouter } from "./rpc-router.js";
import { RuntimeLifecycle } from "./runtime-lifecycle.js";
import { RecoveryCoordinator } from "./recovery.js";
import { processSupervisor } from "./process-supervisor.js";
import { CommandLog } from "./persistence/command-log.js";
import { runStorageMaintenance } from "./persistence/maintenance.js";
import { UpdateChecker } from "./update-check.js";
import { GitWorkspaceWatcher } from "./git-watch.js";
import type { AssistantRecord, DiscoverySnapshot, EngineAdapter, EngineName } from "./types.js";

export class TomiaDaemon {
  readonly paths: RuntimePaths;
  readonly db: Database;
  readonly log: Logger;
  readonly orchestrator: Orchestrator;
  readonly pipeline: PipelineService;
  readonly threads: ThreadManager;
  readonly lifecycle: ThreadLifecycleService;
  private readonly adapters: Map<string, EngineAdapter>;
  readonly providers: ProviderStore;
  readonly collabConfig: CollabConfigStore;
  readonly collab: CollabManager;
  readonly fusionConfig: FusionConfigStore;
  readonly fusion: FusionManager;
  readonly assistants: AssistantStore;
  readonly assistantRuns: AssistantManager;
  readonly buildId: string;
  private readonly updater = new UpdateChecker();
  private readonly gateway: McpGateway;
  private readonly imageService: ImageToolService;
  private readonly web: WebConsole;
  readonly lanAccess: LanAccessManager;
  private readonly lanDiscovery: LanDiscoveryResponder;
  private readonly gitWatch: GitWorkspaceWatcher;
  private readonly rpc: RpcServer;
  private readonly events: CommittedEventBus;
  readonly router: RpcRouter;
  private readonly runtimeLifecycle: RuntimeLifecycle;
  private unsubRpcEvents?: () => void;
  private discoveryCache?: { at: number; data: DiscoverySnapshot };
  private lastMaintenanceAt = 0;
  private readonly defaultEngine: EngineName;
  private readonly onShutdownRequest?: () => void;

  constructor(projectRoot = process.cwd(), options?: { dataDir?: string; desktopMode?: boolean; onShutdownRequest?: () => void }) {
    this.onShutdownRequest = options?.onShutdownRequest;
    const hasDefaultProject = !options?.desktopMode;
    this.paths = runtimePaths(projectRoot, options?.dataDir);
    for (const path of [this.paths.runtime, this.paths.artifacts, this.paths.worktrees, this.paths.logs]) mkdirSync(path, { recursive: true, mode: 0o700 });
    this.log = new Logger(this.paths.logs);
    processSupervisor.setLogger((event, fields) => { try { this.log.info(event, fields); } catch { /* process logging is best-effort */ } });
    processSupervisor.setRegistryFile(resolve(this.paths.runtime, "managed-pids.json"));
    this.db = new Database(this.paths.state, {
      onListenerError: (error, event) => this.log.error("db.event_listener.failed", { seq: event.seq, type: event.type, error: errorMessage(error) }),
    });
    this.events = new CommittedEventBus(this.db, (error, event) => this.log.error("event_bus.sink.failed", { seq: event.seq, type: event.type, error: errorMessage(error) }));
    const desktopPolicyFile = resolve(this.paths.runtime, "policy.yaml");
    const config = hasDefaultProject ? loadConfigOrDefault(projectRoot) : loadDefaultConfig(desktopPolicyFile);
    this.buildId = daemonBuildId();
    this.adapters = createAdapters((uri, options) => this.orchestrator.readArtifact(uri, options));
    this.providers = new ProviderStore(this.db, this.paths.runtime);
    this.collabConfig = new CollabConfigStore(this.db, this.log);
    this.fusionConfig = new FusionConfigStore(this.db, this.log);
    this.defaultEngine = Object.values(config.pipeline.roles)[0]?.engine ?? "codex";
    const policyStore = hasDefaultProject
      ? undefined
      : new PolicyStore(this.db, this.paths.runtime, this.log, config.policy, desktopPolicyFile);
    this.orchestrator = new Orchestrator({
      paths: this.paths, db: this.db, log: this.log, config,
      adapters: this.adapters, notify: postWebhook,
      providers: this.providers,
      ...(policyStore ? { policyStore } : {}),
      stream: {
        onDelta: (payload) => this.web.emitDelta(payload),
        onThinkingDelta: (payload) => this.web.emitThinking(payload),
        onToolOutput: (payload) => this.web.emitToolOutput(payload),
        onPhase: (payload) => this.web.emitPhase(payload),
      },
    });
    this.pipeline = new PipelineService({
      paths: this.paths, db: this.db, log: this.log, orchestrator: this.orchestrator,
      adapters: this.adapters, providers: this.providers,
      getDiscovery: () => this.discoveryCache?.data,
    });
    this.collab = new CollabManager({
      paths: this.paths, db: this.db, log: this.log, config, adapters: this.adapters,
      artifacts: this.orchestrator.artifacts, approvals: this.orchestrator.approvals,
      collabConfig: this.collabConfig,
      onDelta: (payload) => this.web.emitDelta(payload),
      onWorkspaceChanged: (threadId) => this.web.emitWorkspaceChanged(threadId),
      providers: this.providers,
      getDiscovery: () => this.discoveryCache?.data,
      getCollabMcp: (workerId) => this.orchestrator.issueInteractiveMcp(workerId),
      revokeCollabMcp: (workerId) => this.orchestrator.revokeInteractiveMcp(workerId),
    });
    this.fusion = new FusionManager({
      paths: this.paths, db: this.db, log: this.log, config, adapters: this.adapters,
      artifacts: this.orchestrator.artifacts, approvals: this.orchestrator.approvals,
      fusionConfig: this.fusionConfig,
      onWorkspaceChanged: (threadId) => this.web.emitWorkspaceChanged(threadId),
      providers: this.providers,
      getDiscovery: () => this.discoveryCache?.data,
      delegateToAssistant: (threadId, input, hooks) => this.assistantRuns.delegate(threadId, input, hooks),
    });
    this.assistants = new AssistantStore(this.db, this.orchestrator.artifacts, this.log, this.providers);
    this.imageService = new ImageToolService({
      db: this.db,
      artifacts: this.orchestrator.artifacts,
      providers: this.providers,
      log: this.log,
      getPolicy: () => this.orchestrator.getConfig().policy,
      getWorker: (workerId) => this.orchestrator.getWorker(workerId),
      resolveMagpie: () => {
        const snapshot = this.discoveryCache?.data;
        if (snapshot && snapshot.magpie.status !== "online") return undefined;
        const models = snapshot?.magpie.models ?? [];
        if (!snapshot) return undefined;
        return {
          baseUrl: snapshot.magpie.base_url || resolveMagpieBaseUrl(resolveMagpieConfigDir(), this.providers.getEngineSettings().magpie_url_override),
          models,
        };
      },
      refreshMagpie: async () => {
        const magpieDir = resolveMagpieConfigDir();
        const baseUrl = resolveMagpieBaseUrl(magpieDir, this.providers.getEngineSettings().magpie_url_override);
        const magpie = await probeMagpie(baseUrl, magpieDir);
        if (magpie.status !== "online") return undefined;
        return { baseUrl: magpie.base_url, models: magpie.models };
      },
      resolveRecentImages: (workerId) => this.threads.recentImagesForWorker(workerId),
      onStarted: (workerId) => this.threads.setWorkerPhase(workerId, "generating_image"),
      onFinished: (workerId) => this.threads.setWorkerPhase(workerId, "thinking"),
      onGeneratedImages: (workerId, images) => this.threads.attachGeneratedImages(workerId, images),
    });
    this.assistantRuns = new AssistantManager({
      paths: this.paths, db: this.db, log: this.log, config, adapters: this.adapters,
      artifacts: this.orchestrator.artifacts, approvals: this.orchestrator.approvals,
      assistants: this.assistants, providers: this.providers,
      getDiscovery: () => this.discoveryCache?.data,
      getInteractiveMcp: (workerId) => this.orchestrator.issueInteractiveMcp(workerId),
      getImageTools: (workerId) => this.imageService.handlersFor(workerId),
      onWorkspaceChanged: (threadId) => this.web.emitWorkspaceChanged(threadId),
      onDispatchFinished: (threadId) => { void this.threads.resumeQueueIfIdle(threadId).catch(() => false); },
    });
    this.threads = new ThreadManager({
      paths: this.paths, db: this.db, log: this.log, config, adapters: this.adapters,
      hasDefaultProject,
      artifacts: this.orchestrator.artifacts, approvals: this.orchestrator.approvals,
      onDelta: (payload) => this.web.emitDelta(payload),
      onThinkingDelta: (payload) => this.web.emitThinking(payload),
      onToolOutput: (payload) => this.web.emitToolOutput(payload),
      onPhase: (payload) => this.web.emitPhase(payload),
      onSuggestion: (payload) => this.web.emitSuggestion(payload),
      onWorkspaceChanged: (threadId) => this.web.emitWorkspaceChanged(threadId),
      providers: this.providers,
      resolveWorkerThread: (workerId) => this.collab.threadIdForWorker(workerId) ?? this.fusion.threadIdForWorker(workerId),
      getDiscovery: () => this.discoveryCache?.data,
      getInteractiveMcp: (workerId) => this.orchestrator.issueInteractiveMcp(workerId),
      getImageTools: (workerId) => this.imageService.handlersFor(workerId),
      resolveFusionConfig: (thread) => this.fusion.resolveConfigForThread(thread),
      onSidekickRun: (threadId, input) => this.fusion.delegate(threadId, input),
      onFusionInterrupt: (threadId) => this.fusion.interrupt(threadId),
      onFusionResetSidekick: (threadId, clearRef) => this.fusion.closeSession(threadId, clearRef),
      onFusionPermissionChanged: (threadId, mode) => this.fusion.syncPermissionMode(threadId, mode),
      validateAssistantDispatch: (thread, ids) => { this.assistantRuns.validateDispatch(thread, ids); },
      runAssistantTurn: (thread, ids, text, images, attachments) => this.assistantRuns.dispatch(thread, ids, text, images, attachments),
      takeAssistantRelay: (threadId) => this.assistantRuns.takeRelay(threadId),
      onAssistantThreadArchived: (threadId) => { void this.assistantRuns.closeThread(threadId); },
      onAssistantInterrupt: (threadId) => this.assistantRuns.interrupt(threadId),
      onAssistantPermissionChanged: (threadId, mode) => this.assistantRuns.syncPermissionMode(threadId, mode),
      isAssistantBusy: (threadId) => this.assistantRuns.isBusy(threadId),
      getAssistantRoster: () => buildAssistantRoster(this.assistants.list().filter((item) => item.enabled && !this.assistants.profileIssue(item))),
      buildAssistantDirective: (ids) => buildAssistantDirective(ids.map((id) => this.assistants.get(id)).filter((item): item is AssistantRecord => Boolean(item))),
    });
    this.lifecycle = new ThreadLifecycleService({
      paths: this.paths, db: this.db, log: this.log, threads: this.threads,
      artifacts: this.orchestrator.artifacts,
      isCollabRunning: (threadId) => this.collab.isRunning(threadId) || this.fusion.isDelegating(threadId),
      onThreadDeleted: (threadId) => this.gitWatch.unwatchThread(threadId),
    });
    this.gateway = new McpGateway(this.orchestrator, this.log, {
      imageService: this.imageService,
      isReady: () => this.runtimeLifecycle.isReady(),
      runSidekick: async (workerId, input, hooks) => {
        const thread = this.threads.findByWorkerId(workerId);
        if (!thread) throw new Error(`Fusion thread not found for worker: ${workerId}`);
        return this.fusion.delegate(thread.id, input, hooks);
      },
    });
    this.gitWatch = new GitWorkspaceWatcher((threadId) => this.web.emitWorkspaceChanged(threadId), this.log);
    this.lanAccess = new LanAccessManager(this.db, this.paths.runtime, this.log);
    this.lanDiscovery = new LanDiscoveryResponder(this.lanAccess, this.log);
    this.web = new WebConsole({
      orchestrator: this.orchestrator, db: this.db, events: this.events, log: this.log,
      lanAccess: this.lanAccess,
      handleRpc: async (method, params, context) => {
        if (method !== "ping" && method !== "daemon.shutdown") this.runtimeLifecycle.assertReady();
        return this.router.handle(method, params, context);
      },
      resolveThreadCwd: (threadId) => threadId ? this.threads.get(threadId).thread.cwd : (hasDefaultProject ? this.paths.project : ""),
      getDiagnosticBundle: async () => this.router.handle("diagnostics.bundle", { include_doctor: true }) as Promise<{ filename: string; files: Array<{ name: string; content: string; truncated: boolean }> }>,
      readLogTail: (fileName) => {
        const filePath = resolveLogFilePath(this.paths.logs, fileName, this.paths.runtime);
        const tail = readRedactedFileTail(filePath, 4 * 1024 * 1024);
        return { name: fileName, content: tail.content, truncated: tail.truncated };
      },
      getLiveSnapshots: () => this.threads.liveSnapshots(),
    });
    this.router = new RpcRouter({ paths: this.paths, hasDefaultProject, db: this.db, log: this.log, orchestrator: this.orchestrator, pipeline: this.pipeline,
      threads: this.threads, lifecycle: this.lifecycle, providers: this.providers, collab: this.collab,
      collabConfig: this.collabConfig, fusion: this.fusion, fusionConfig: this.fusionConfig, assistants: this.assistants, assistantRuns: this.assistantRuns, adapters: this.adapters,
      updater: this.updater, web: this.web, lanAccess: this.lanAccess, lanDiscovery: this.lanDiscovery, gitWatch: this.gitWatch, gateway: this.gateway, buildId: this.buildId, defaultEngine: this.defaultEngine,
      commandLog: new CommandLog(this.db),
      getDiscoveryCache: () => this.discoveryCache,
      setDiscoveryCache: (value) => { this.discoveryCache = value; },
      requestShutdown: () => { if (this.onShutdownRequest) this.onShutdownRequest(); else void this.stop(); },
    });
    const guardedRpc = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
      if (method === "ping" || method === "daemon.shutdown") return this.router.handle(method, params);
      this.runtimeLifecycle.assertReady();
      return this.router.handle(method, params);
    };
    this.rpc = new RpcServer(guardedRpc, (event, fields) => this.log.info(event, fields));
    this.unsubRpcEvents = this.events.subscribe((event) => this.rpc.broadcast("event", event));
    this.runtimeLifecycle = new RuntimeLifecycle({
      project: this.paths.project, socketPath: this.paths.socket, log: this.log, db: this.db,
      gateway: this.gateway, web: this.web, rpc: this.rpc, events: this.events,
      orchestrator: this.orchestrator, collab: this.collab, fusion: this.fusion, assistants: this.assistantRuns, threads: this.threads,
      recovery: new RecoveryCoordinator(this.log, [
        { name: "orphans", recover: () => { processSupervisor.reapOrphans(resolve(this.paths.runtime, "tmp")); } },
        { name: "orchestrator", recover: () => this.orchestrator.recover() },
        { name: "collab", recover: () => this.collab.recover() },
        { name: "fusion", recover: () => this.fusion.recover() },
        { name: "assistants", recover: () => this.assistantRuns.recover() },
        { name: "threads", recover: () => this.threads.recover() },
      ]),
      unsubscribeRpcEvents: () => this.unsubRpcEvents?.(),
      closeGitWatch: () => this.gitWatch.close(),
      startLan: async () => {
        const cfg = this.lanAccess.getConfig();
        if (!cfg.enabled) return;
        await this.web.startLan();
        if (cfg.discovery_enabled) await this.lanDiscovery.start().catch((error) => this.log.info("lan.discovery.start_failed", { error: error instanceof Error ? error.message : String(error) }));
      },
      stopLan: async () => {
        await this.lanDiscovery.stop().catch(() => undefined);
        await this.web.stopLan();
      },
      reapPools: async (now) => {
        await this.threads.reapStalledTurns(now).catch((error) => this.log.warn("thread.reap_stalled.failed", { error: errorMessage(error) }));
        const codex = this.adapters.get("codex");
        if (codex instanceof CodexAdapter) await codex.reapIdlePool(now);
        if (now - this.lastMaintenanceAt >= 6 * 60 * 60 * 1000) this.runMaintenanceSafe(now);
      },
      shutdownPools: async () => {
        const codex = this.adapters.get("codex");
        if (codex instanceof CodexAdapter) await codex.shutdownPool();
      },
      warmup: async () => {
        this.runMaintenanceSafe();
        await this.warmupMagpieDiscovery();
      },
    });
  }

  async start(): Promise<void> {
    await this.runtimeLifecycle.start();
  }


  private runMaintenanceSafe(now = Date.now()): void {
    this.lastMaintenanceAt = now;
    try {
      runStorageMaintenance({
        db: this.db,
        runtimeDir: this.paths.runtime,
        artifactsDir: this.paths.artifacts,
        log: this.log,
        now: new Date(now),
      });
    } catch (error) {
      this.log.warn("storage.maintenance.failed", { error: errorMessage(error) });
    }
  }

  async warmupMagpieDiscovery(): Promise<void> {
    if (this.runtimeLifecycle.isStopping() || this.discoveryCache) return;
    const magpieDir = resolveMagpieConfigDir();
    const baseUrl = resolveMagpieBaseUrl(magpieDir, this.providers.getEngineSettings().magpie_url_override);
    const magpie = await probeMagpie(baseUrl, magpieDir);
    if (this.runtimeLifecycle.isStopping() || this.discoveryCache || magpie.status !== "online") return;
    this.discoveryCache = { at: Date.now(), data: { magpie, engines: [], detected_at: new Date().toISOString(), partial: true } };
  }

  readyInfo(): { url: string; port: number; host: string; token: string; socket: string; pid: number; data_dir: string } {
    return { ...this.web.connectionInfo(), socket: this.paths.socket, pid: process.pid, data_dir: this.paths.runtime };
  }

  async stop(): Promise<void> {
    await this.runtimeLifecycle.stop();
    processSupervisor.setLogger(undefined);
  }
}
