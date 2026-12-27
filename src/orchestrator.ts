import { randomBytes, randomUUID } from "node:crypto";
import type { Database } from "./db.js";
import { hashToken } from "./db.js";
import type { Logger } from "./log.js";
import { errorMessage } from "./log.js";
import type { RuntimePaths } from "./paths.js";
import type {
  EngineAdapter, EngineEvent, PolicySpec, ProjectConfig, RememberRuleInput, RunRecord, SessionSpec,
  Spend, StageSpec, TaskBrief, TaskRecord, ThreadRecord, TurnReport, Usage, WorkerRecord, WorkerStatus,
} from "./types.js";
import { MessageQueue, type Delivery } from "./queue.js";
import { ArtifactStore } from "./artifacts.js";
import { ApprovalManager, leadCanDecide } from "./approvals.js";
import { LeaseManager, ProcessGroups, runTeardown } from "./isolation.js";
import { bootstrapEngineConfig } from "./credentials.js";
import { budgetExceeded, emptySpend, addSpend, runBudgetExceeded, turnLimits } from "./budget.js";
import { currentCommit, git, isGitRepository, removeWorktree } from "./git.js";
import { addNote, parseTurnReport, relevantNotes, renderTurnInput, turnReportInstruction } from "./blackboard.js";
import { reviewInstruction } from "./review.js";
import { outputSchema } from "./schemas.js";
import { buildWorkerEnvironment } from "./session-env.js";
import { defaultRole, dependenciesDone, engineAtCapacity, ensureWorkerToken, looksLikeEngineProcess, newTaskRecord, parseReport as parseTurn, stageOf, tasksOverlap, writeRunReport } from "./task-utils.js";
import { PipelineEventRecorder, type PipelineStreamCallbacks } from "./pipeline-events.js";
import type { ProviderStore } from "./providers.js";
import { buildRoutedSessionSpec } from "./session-routing.js";
import { PipelineStageExecutor } from "./pipeline-stages.js";
import { PipelineWorkerManager } from "./pipeline-workers.js";
import { PolicyStore } from "./policy-store.js";
import { terminateProcessTree } from "./platform.js";

interface ActiveTurn {
  taskId: string;
  stageId: string;
  messageId: string;
  skipFinalize: boolean;
  text: string;
  structured?: unknown;
  toolReport?: TurnReport;
  startedAt: number;
  lastEventAt: number;
  lastTool?: string;
  repeatCount: number;
  warned: boolean;
}

interface ActiveTask {
  taskId: string;
  workerId: string;
  handle: { sessionId: string };
  adapter: EngineAdapter;
}

export interface OrchestratorOptions {
  paths: RuntimePaths;
  db: Database;
  log: Logger;
  config: ProjectConfig;
  adapters: Map<string, EngineAdapter>;
  providers?: ProviderStore;
  stream?: PipelineStreamCallbacks;
  mcpUrl?: string;
  notify?: (event: string, payload: Record<string, unknown>) => Promise<void>;
  policyStore?: PolicyStore;
}

export class Orchestrator {
  readonly queue: MessageQueue;
  readonly artifacts: ArtifactStore;
  readonly approvals: ApprovalManager;
  readonly policyStore: PolicyStore;
  readonly leases: LeaseManager;
  readonly processes = new ProcessGroups();
  private readonly tokens = new Map<string, string>();
  private readonly rawTokens = new Map<string, string>();
  private readonly interactiveTokens = new Map<string, string>();
  private readonly activeTurns = new Map<string, ActiveTurn>();
  private readonly activeTasks = new Map<string, ActiveTask>();
  private readonly dispatchLocks = new Set<string>();
  private readonly consumers = new Set<Promise<void>>();
  private readonly drivers = new Set<Promise<void>>();
  private stopping = false;
  private tokenRevoker?: (token: string) => Promise<void>;
  private readonly quotaResets = new Map<string, string>();
  private readonly workerCache = new Map<string, WorkerRecord>();
  private readonly engineHomes: { claude: string; codex: string; pi: string };
  private readonly recorder: PipelineEventRecorder;
  private readonly stageExecutor: PipelineStageExecutor;
  private readonly workerManager: PipelineWorkerManager;
  private tickPromise?: Promise<void>;

  constructor(private readonly options: OrchestratorOptions) {
    this.recorder = new PipelineEventRecorder(options.db, options.stream ?? {});
    this.queue = new MessageQueue(options.db, (event, fields) => options.log.info(event, fields));
    this.artifacts = new ArtifactStore(options.paths.artifacts, options.db);
    this.leases = new LeaseManager(options.db, options.config.environment);
    this.engineHomes = bootstrapEngineConfig(options.paths.runtime);
    this.policyStore = options.policyStore ?? new PolicyStore(options.db, options.paths.project, options.log, options.config.policy);
    this.approvals = new ApprovalManager(options.db, options.config.policy, {
      worker: (id) => this.options.db.get<WorkerRecord>("worker", id),
      enqueueLeadMessage: (body) => this.enqueueLead(body),
      onPending: (record) => { void this.options.notify?.("approval", { approval_id: record.id, worker_id: record.worker_id }).catch((error) => this.options.log.error("approval.notify.failed", { error: errorMessage(error) })); },
      onDecision: (record) => this.options.db.append("approval.delivered", { approval_id: record.id }),
      resolveProjectRoot: (worker) => this.projectRootForWorker(worker),
      matchUserRule: (detail, projectRoot) => this.policyStore.matchRule(detail, projectRoot),
    }, (event, fields) => options.log.info(event, fields));
    this.stageExecutor = new PipelineStageExecutor({
      paths: options.paths, artifacts: this.artifacts, recorder: this.recorder,
      getConfig: () => this.options.config,
      requireRun: (id) => this.requireRun(id),
      workerEnvironment: (task) => this.workerEnvironment(task),
      route: (task, stage, outcome, detail) => this.route(task, stage, outcome, detail),
      escalate: (task, stage, reason) => this.escalate(task, stage, reason),
      drive: (task) => this.drive(task),
      saveTask: (task, event, payload) => this.saveTask(task, event, payload),
      logInfo: (event, fields) => this.options.log.info(event, fields),
    });
    this.workerManager = new PipelineWorkerManager({
      paths: options.paths, db: options.db, leases: this.leases, artifacts: this.artifacts,
      getConfig: () => this.options.config,
      requireRun: (id) => this.requireRun(id),
      requireTask: (id) => this.requireTask(id),
      workers: (runId) => this.workers(runId),
      workerEnvironment: (task, worker) => this.workerEnvironment(task, worker),
      saveWorker: (worker, event, payload) => this.saveWorker(worker, event, payload),
      registerToken: (workerId, token) => {
        this.tokens.set(hashToken(token), workerId);
        this.rawTokens.set(workerId, token);
      },
      archiveWorker: (workerId) => this.archiveWorker(workerId),
    });
    for (const worker of options.db.list<WorkerRecord>("worker")) this.workerCache.set(worker.id, worker);
  }

  async createRun(projectRoot: string, tasks: TaskBrief[], integrationBranch?: string): Promise<RunRecord> {
    if (!await isGitRepository(projectRoot)) throw new Error(`Not a git repository: ${projectRoot}`);
    const base = await currentCommit(projectRoot);
    let runId = `run-${Date.now()}`;
    if (this.run(runId)) runId = `${runId}-${randomBytes(2).toString("hex")}`;
    const branch = integrationBranch ?? `tomia/integration/${runId}`;
    await git(projectRoot, ["branch", branch, base]);
    const run: RunRecord = {
      id: runId, project_root: projectRoot, base_commit: base, status: "RUNNING", integration_branch: branch,
      budget: this.options.config.pipeline.defaults.budget, spend: emptySpend(), created_at: new Date().toISOString(),
    };
    this.options.db.transaction(() => {
      for (const brief of tasks) {
        const task = newTaskRecord(runId, brief, base, this.options.config.pipeline.stages[0]?.id ?? "implement");
        this.options.db.put("task", task.id, task);
        for (const dependency of brief.depends_on) this.options.db.setDependency(task.id, `${runId}:${dependency}`);
      }
      this.options.db.put("run", run.id, run);
      this.options.db.append("run.created", { branch, task_count: tasks.length }, { run_id: runId });
    });
    this.options.log.info("run.created", { run_id: runId, tasks: tasks.length, branch });
    this.recover();
    return run;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.recorder.dispose();
    if (this.tickPromise) await this.tickPromise;
    await Promise.allSettled([...this.drivers]);
    for (const active of [...this.activeTasks.values()]) await active.adapter.close(active.handle);
    this.activeTasks.clear();
    await this.processes.terminateAll();
    for (let pass = 0; pass < 10 && (this.consumers.size > 0 || this.drivers.size > 0); pass++) {
      await Promise.allSettled([...this.consumers, ...this.drivers]);
      await new Promise((resolve) => setImmediate(resolve));
    }
  }

  async tick(): Promise<void> {
    if (this.tickPromise) return this.tickPromise;
    this.tickPromise = this.tickInternal().finally(() => { this.tickPromise = undefined; });
    return this.tickPromise;
  }

  private async tickInternal(): Promise<void> {
    if (this.stopping) return;
    await this.checkWatchdogs();
    for (const worker of this.workers()) if (worker.status === "RUNNING") this.leases.heartbeat(worker.id);
    await this.releaseIdleWorkers();
    for (const run of this.options.db.list<RunRecord>("run")) {
      if (run.status !== "RUNNING") continue;
      const tasks = this.tasks(run.id);
      const stopped = runBudgetExceeded(run, tasks);
      if (stopped) {
        run.status = "PAUSED";
        this.options.db.commit("run", run.id, run, "run.budget_exhausted", { reason: stopped }, { run_id: run.id });
        continue;
      }
      const active = tasks.filter((task) => task.status === "RUNNING");
      const maxWorkers = Number(process.env.TOMIA_MAX_WORKERS ?? 8);
      for (const task of tasks) {
        if (active.length >= maxWorkers) break;
        if (task.status !== "PENDING" && task.status !== "READY") continue;
        if (!dependenciesDone(task, (id) => this.task(id))) continue;
        if (active.some((other) => tasksOverlap(task, other))) continue;
        if (engineAtCapacity(tasks, task, this.options.config.pipeline)) continue;
        active.push(task);
        this.startDriver(task);
      }
    }
    await this.maybeFinishRuns();
  }

  task(id: string): TaskRecord | undefined {
    const direct = this.options.db.get<TaskRecord>("task", id);
    if (direct) return direct;
    return this.options.db.list<TaskRecord>("task").filter((item) => (item.brief_id ?? item.brief.id) === id).at(-1);
  }

  getConfig(): ProjectConfig { return this.options.config; }

  updateConfig(config: ProjectConfig): void {
    this.options.config = config;
    this.approvals.setPolicy(config.policy);
  }

  setPolicy(policy: PolicySpec): void {
    this.options.config.policy = policy;
    this.approvals.setPolicy(policy);
  }

  private projectRootForWorker(worker: WorkerRecord): string | undefined {
    const thread = this.options.db.list<ThreadRecord>("thread").find((item) => item.worker_id === worker.id || item.fusion_sidekick_worker_id === worker.id);
    if (thread?.project_root) return thread.project_root;
    if (worker.task_id) {
      const task = this.task(worker.task_id);
      const run = task ? this.run(task.run_id) : undefined;
      if (run?.project_root) return run.project_root;
    }
    if (worker.run_id && worker.run_id !== "interactive") {
      const run = this.run(worker.run_id);
      if (run?.project_root) return run.project_root;
    }
    return worker.worktree || this.options.paths.project;
  }
  run(id: string): RunRecord | undefined { return this.options.db.get<RunRecord>("run", id); }
  tasks(runId?: string): TaskRecord[] { return this.options.db.list<TaskRecord>("task").filter((task) => !runId || task.run_id === runId); }
  getWorker(id: string): WorkerRecord | undefined { return this.workerCache.get(id) ?? this.options.db.get<WorkerRecord>("worker", id); }
  workers(runId?: string): WorkerRecord[] { return this.options.db.list<WorkerRecord>("worker").filter((worker) => !runId || worker.run_id === runId); }
  runs(): RunRecord[] { return this.options.db.list<RunRecord>("run"); }

  pauseRun(id: string): RunRecord {
    const run = this.requireRun(id);
    run.status = "PAUSED";
    this.options.db.commit("run", id, run, "run.paused", {}, { run_id: id });
    return run;
  }

  resumeRun(id: string): RunRecord {
    const run = this.requireRun(id);
    run.status = "RUNNING";
    this.options.db.commit("run", id, run, "run.resumed", {}, { run_id: id });
    void this.tick();
    return run;
  }

  async cancelRun(id: string): Promise<void> {
    const run = this.requireRun(id);
    for (const worker of this.workers(id)) if (!["ARCHIVED", "ERROR"].includes(worker.status)) await this.archiveWorker(worker.id);
    for (const task of this.tasks(id)) if (!["DONE", "CANCELLED", "BLOCKED"].includes(task.status)) {
      task.status = "CANCELLED";
      this.options.db.commit("task", task.id, task, "task.cancelled", {}, { run_id: id, task_id: task.id });
    }
    run.status = "CANCELLED";
    run.finished_at = new Date().toISOString();
    this.options.db.commit("run", id, run, "run.cancelled", {}, { run_id: id });
  }

  retryTask(id: string): TaskRecord {
    const task = this.requireTask(id);
    task.status = "READY";
    task.error = undefined;
    this.options.db.commit("task", id, task, "task.retried", { stage: task.stage }, { run_id: task.run_id, task_id: id });
    const run = this.requireRun(task.run_id);
    if (run.status === "PAUSED") this.resumeRun(run.id);
    void this.tick();
    return task;
  }

  skipTask(id: string): TaskRecord {
    const task = this.requireTask(id);
    task.status = "BLOCKED";
    task.finished_at = new Date().toISOString();
    this.options.db.commit("task", id, task, "task.skipped", { stage: task.stage }, { run_id: task.run_id, task_id: id });
    void this.tick();
    return task;
  }

  authenticate(token: string): { workerId: string; role: string } | undefined {
    const workerId = this.tokens.get(hashToken(token));
    if (!workerId) return undefined;
    const worker = this.getWorker(workerId);
    return worker ? { workerId, role: worker.role } : undefined;
  }

  issueInteractiveMcp(workerId: string): { mcpUrl: string; mcpToken: string } | undefined {
    if (!this.options.mcpUrl) return undefined;
    let token = this.interactiveTokens.get(workerId);
    if (!token) {
      token = randomBytes(24).toString("hex");
      this.interactiveTokens.set(workerId, token);
      this.tokens.set(hashToken(token), workerId);
    }
    return { mcpUrl: this.options.mcpUrl, mcpToken: token };
  }

  async revokeInteractiveMcp(workerId: string): Promise<void> {
    const token = this.interactiveTokens.get(workerId);
    this.interactiveTokens.delete(workerId);
    if (!token) return;
    this.tokens.delete(hashToken(token));
    await this.tokenRevoker?.(token);
  }

  workerSend(workerId: string, body: string, delivery: Delivery, source = "client"): string {
    const worker = this.requireWorker(workerId);
    if (this.queue.hasUncertain(workerId)) throw new Error(`Worker ${workerId} has an uncertain delivery; resolve it before sending`);
    const message = this.queue.enqueue(workerId, body, source, delivery);
    this.options.db.commit("worker", workerId, worker, "worker.message", { message: message.id, delivery }, { run_id: worker.run_id, worker_id: workerId });
    if (worker.status === "IDLE" || worker.status === "SUSPENDED") void this.dispatch(worker);
    else if (delivery === "steer" || delivery === "interrupt") void this.deliverLive(worker, message.id, delivery, body);
    return message.id;
  }

  async workerInterrupt(workerId: string): Promise<void> {
    const worker = this.requireWorker(workerId);
    const active = this.activeTurns.get(workerId);
    if (active) active.skipFinalize = true;
    this.approvals.cancelPendingForWorker(workerId, "Turn interrupted");
    const handle = this.activeTasks.get(workerId)?.handle;
    if (handle) await this.adapter(worker.engine).interrupt(handle);
  }

  async archiveWorker(workerId: string): Promise<void> {
    const worker = this.requireWorker(workerId);
    this.approvals.cancelPendingForWorker(workerId, "Worker archived");
    const active = this.activeTasks.get(workerId);
    if (active) await this.adapter(worker.engine).close(active.handle);
    this.activeTasks.delete(workerId);
    this.activeTurns.delete(workerId);
    await this.processes.terminate(workerId);
    const task = worker.task_id ? this.task(worker.task_id) : undefined;
    if (task && !worker.read_only) await runTeardown(this.options.config.environment, worker.worktree, this.workerEnvironment(task, worker));
    this.leases.release(workerId);
    const revoked = this.rawTokens.get(workerId);
    this.rawTokens.delete(workerId);
    if (revoked) {
      this.tokens.delete(hashToken(revoked));
      if (this.tokenRevoker) await this.tokenRevoker(revoked);
    }
    if (worker.worktree && worker.read_only) await removeWorktree(this.options.paths.project, worker.worktree);
    worker.status = "ARCHIVED";
    this.saveWorker(worker, "worker.archived");
    void this.options.notify?.("worker.archived", { worker_id: workerId });
  }

  async decideApproval(id: string, approved: boolean, by: string, value?: unknown, options: { reason?: string; remember_rule?: RememberRuleInput } = {}): Promise<void> {
    if (approved && options.remember_rule) this.policyStore.addRule({ ...options.remember_rule, action: "allow" });
    this.approvals.decide(id, {
      approved,
      ...(options.reason ? { reason: options.reason } : {}),
      ...(value === undefined ? {} : { value }),
    }, by);
    if (approved && options.remember_rule) this.approvals.reevaluatePending();
  }

  pendingApprovals() { return this.approvals.pending(); }
  canLeadDecide(approvalId: string): boolean {
    return leadCanDecide(this.approvals.pending().find((item) => item.id === approvalId), this.options.config.policy);
  }

  report(workerId: string, report: TurnReport): void {
    this.requireWorker(workerId);
    const active = this.activeTurns.get(workerId);
    if (!active) throw new Error(`Worker ${workerId} has no active turn`);
    active.toolReport = report;
  }

  addNote(taskId: string, body: string): void {
    const task = this.requireTask(taskId);
    addNote(this.options.db, this.requireRun(task.run_id).project_root, taskId, body);
  }

  readArtifact(uri: string, options: { offset?: number; limit?: number; grep?: string } = {}): string {
    return this.artifacts.get(uri, options).text;
  }

  artifact(uri: string) {
    return this.options.db.artifact(uri);
  }

  setMcpUrl(url: string, revoker: (token: string) => Promise<void>): void {
    this.options.mcpUrl = url;
    this.tokenRevoker = revoker;
  }

  async generateReport(runId: string): Promise<string> {
    return writeRunReport(this.options.paths.runtime, this.requireRun(runId), this.tasks(runId));
  }

  async spawnWorker(taskId: string, roleName: string): Promise<WorkerRecord> {
    const task = this.requireTask(taskId);
    const role = this.options.config.pipeline.roles[roleName];
    if (!role) throw new Error(`Unknown role: ${roleName}`);
    return this.workerManager.createWorker(task, roleName, role);
  }

  recover(): void {
    const scheduled = this.options.db.list<{ id: string; task_id: string; stage: string; status: string }>("step").filter((step) => step.status === "SCHEDULED");
    for (const step of scheduled) {
      this.options.db.put("step", step.id, { ...step, status: "FAILED", ended_at: new Date().toISOString(), result: { uncertain: true } });
      const task = this.task(step.task_id);
      if (task && task.status === "RUNNING") {
        task.status = "ESCALATED";
        task.error = `Delivery outcome uncertain during restart at ${step.stage}`;
        this.options.db.commit("task", task.id, task, "task.restart_uncertain", { step_id: step.id }, { run_id: task.run_id, task_id: task.id });
      }
    }
    for (const worker of this.workers()) {
      if (worker.status !== "ARCHIVED" && worker.pgid && looksLikeEngineProcess(worker.pgid, worker.engine)) terminateProcessTree(worker.pgid, "SIGTERM");
    }
    this.leases.reap();
    this.options.log.info("daemon.recovered", { uncertain_steps: scheduled.length });
  }

  private startDriver(task: TaskRecord): void {
    const promise = this.drive(task).catch((error) => this.taskFailure(task, error)).finally(() => this.drivers.delete(promise));
    this.drivers.add(promise);
  }

  private async drive(task: TaskRecord): Promise<void> {
    if (this.stopping) return;
    if ([...this.activeTasks.values()].some((active) => active.taskId === task.id && this.activeTurns.has(active.workerId))) return;
    while (task.status === "PENDING" || task.status === "READY") {
      const stage = stageOf(this.options.config.pipeline, task);
      task.status = "RUNNING";
      this.saveTask(task, "task.stage.started", { stage: stage.id });
      if (stage.type === "gate") {
        await this.stageExecutor.executeGate(task, stage);
        continue;
      }
      if (stage.type === "integrate") {
        await this.stageExecutor.executeIntegration(task, stage);
        continue;
      }
      await this.startAgentStage(task, stage);
      return;
    }
  }

  private async startAgentStage(task: TaskRecord, stage: StageSpec): Promise<void> {
    if (this.stopping) return;
    const role = stage.role ? this.options.config.pipeline.roles[stage.role] : undefined;
    if (!role) throw new Error(`Missing role for stage ${stage.id}`);
    let worker = this.workers(task.run_id).find((item) => item.task_id === task.id && item.role === stage.role && !["ARCHIVED", "ERROR"].includes(item.status));
    if (worker && role.session === "per_task" && worker.session_ref && !this.activeTasks.has(worker.id)) await this.releaseWorkerSession(worker);
    if (!worker) worker = await this.workerManager.createWorker(task, stage.role ?? "worker", role);
    task.worker_id = worker.id;
    this.options.db.put("task", task.id, task);
    const adapter = this.adapter(role.engine);
    const existingHandle = this.activeTasks.get(worker.id)?.handle;
    const handle = existingHandle ?? (worker.session_ref ? await adapter.resume(worker.session_ref, this.sessionSpec(task, worker, role)) : await adapter.open(this.sessionSpec(task, worker, role)));
    if (!existingHandle) {
      this.activeTasks.set(worker.id, { taskId: task.id, workerId: worker.id, handle, adapter });
      this.trackConsumer(worker, handle, adapter);
    }
    const instruction = this.instruction(task, stage);
    const output = outputSchema(stage.output_schema);
    const body = renderTurnInput(task.brief, instruction, this.upstreamArtifacts(task, stage), relevantNotes(this.options.db, this.requireRun(task.run_id).project_root, task.brief));
    const message = this.queue.enqueue(worker.id, body, "orchestrator", "queue");
    worker.status = "RUNNING";
    worker.idle_since = undefined;
    this.saveWorker(worker, "worker.running", { stage: stage.id });
    const now = Date.now();
    this.activeTurns.set(worker.id, { taskId: task.id, stageId: stage.id, messageId: message.id, skipFinalize: false, text: "", startedAt: now, lastEventAt: now, repeatCount: 0, warned: false });
    const step = this.startStep(task, stage);
    this.recorder.onStageStart(task, stage, worker);
    const receipt = await adapter.sendTurn(handle, {
      text: body, messageId: message.id, ...(output === undefined ? {} : { outputSchema: output }),
      ...turnLimits(this.options.config.pipeline.defaults.budget, task.spend),
    });
    if (!receipt.accepted) {
      this.queue.uncertain(message.id);
      throw new Error(`Engine rejected turn for ${worker.id}: ${receipt.reason ?? "unknown"}`);
    }
    this.queue.accepted(message.id);
    this.options.db.put("step", step.id, { ...step, result: { receipt } });
  }

  private trackConsumer(worker: WorkerRecord, handle: { sessionId: string }, adapter: EngineAdapter): void {
    const promise = this.consume(worker, handle, adapter).finally(() => this.consumers.delete(promise));
    this.consumers.add(promise);
  }

  private async consume(worker: WorkerRecord, handle: { sessionId: string }, adapter: EngineAdapter): Promise<void> {
    try {
      for await (const event of adapter.events(handle)) await this.onEngineEvent(worker, event);
    } catch (error) {
      this.options.log.error("engine.events.failed", { worker_id: worker.id, error: errorMessage(error) });
      const task = worker.task_id ? this.task(worker.task_id) : undefined;
      if (task) await this.taskFailure(task, error);
      else this.options.log.error("worker.events.unowned", { worker_id: worker.id });
    }
  }

  private async onEngineEvent(worker: WorkerRecord, event: EngineEvent): Promise<void> {
    const current = this.getWorker(worker.id);
    if (!current) throw new Error(`Worker disappeared: ${worker.id}`);
    const activeTurn = this.activeTurns.get(current.id);
    if (activeTurn) {
      activeTurn.lastEventAt = Date.now();
      if (event.type === "tool.started") this.observeTool(activeTurn, event.name, event.input);
    }
    this.recorder.onEngineEvent(current, event);
    if (event.type === "diagnostic") {
      this.options.log.write(event.level, "engine.diagnostic", { worker_id: current.id, message: event.message });
    } else if (event.type === "turn.retrying") {
      this.options.log.warn("engine.retrying", { worker_id: current.id, attempt: event.attempt, max_attempts: event.maxAttempts, retry_delay_ms: event.retryDelayMs, error_status: event.errorStatus, message: event.message });
    } else if (event.type === "session.opened") {
      current.session_ref = event.ref;
      this.saveWorker(current, "session.opened", { ref: event.ref });
    } else if (event.type === "usage.reported") {
      this.recordUsage(current, event.usage);
    } else if (event.type === "context.compacted") {
      current.compacted_count += 1;
      this.saveWorker(current, "session.compacted", { count: current.compacted_count });
      const turn = this.activeTurns.get(current.id);
      if (turn) {
        const task = this.requireTask(turn.taskId);
        const role = stageOf(this.options.config.pipeline, task).role;
        const prompt = role ? this.options.config.pipeline.roles[role]?.system_prompt : "";
        if (prompt) this.queue.enqueue(current.id, `# 约束重注入\n${prompt}`, "system", "steer");
      }
    } else if (event.type === "rate_limited") {
      if (event.resetAt) this.quotaResets.set(current.id, event.resetAt);
    } else if (event.type === "approval.requested" || event.type === "question.asked") {
      void this.resolveApproval(current, event).catch((error) => {
        this.options.log.error("worker.background.failed", { worker_id: current.id, error: errorMessage(error) });
        if (current.task_id) void this.taskFailure(this.task(current.task_id), error);
      });
    } else if (event.type === "message.completed") {
      const turn = this.activeTurns.get(current.id);
      if (turn) {
        turn.text = event.text;
        if (event.structured !== undefined) turn.structured = event.structured;
      }
    } else if (event.type === "turn.failed") {
      await this.onTurnFailed(current, event.kind, event.message);
    } else if (event.type === "turn.completed") {
      await this.onTurnCompleted(current, event.outcome);
    }
  }

  private async resolveApproval(worker: WorkerRecord, event: Extract<EngineEvent, { type: "approval.requested" | "question.asked" }>): Promise<void> {
    const previous = worker.status;
    worker.status = event.type === "question.asked" ? "WAITING_INPUT" : "WAITING_APPROVAL";
    this.saveWorker(worker, "worker.waiting", { request_id: event.requestId });
    const adapter = this.adapter(worker.engine);
    const handle = this.activeTasks.get(worker.id)?.handle;
    if (!handle) throw new Error(`No handle for worker ${worker.id}`);
    const decision = await this.approvals.request(worker.id, { requestId: event.requestId, kind: event.type === "question.asked" ? "question" : "permission", detail: event.detail });
    await adapter.respond(handle, event.requestId, decision);
    worker.status = previous === "RUNNING" ? "RUNNING" : previous;
    this.saveWorker(worker, "worker.resumed", { request_id: event.requestId });
  }

  private async onTurnCompleted(worker: WorkerRecord, outcome: "done" | "blocked" | "needs_input" | "interrupted"): Promise<void> {
    const turn = this.activeTurns.get(worker.id);
    if (!turn) {
      worker.status = "IDLE";
      worker.idle_since = new Date().toISOString();
      this.saveWorker(worker, "worker.idle");
      return;
    }
    this.queue.consumed(turn.messageId);
    this.queue.consumeDelivered(worker.id);
    const step = this.options.db.list<{ id: string; task_id: string; stage: string; status: string }>("step").find((item) => item.task_id === turn.taskId && item.stage === turn.stageId && item.status === "SCHEDULED");
    if (step) this.options.db.put("step", step.id, { ...step, status: "COMPLETED", ended_at: new Date().toISOString(), result: { text: turn.text, structured: turn.structured } });
    if (turn.skipFinalize || outcome === "interrupted") {
      worker.status = "IDLE";
      worker.idle_since = new Date().toISOString();
      this.saveWorker(worker, "worker.idle");
      this.activeTurns.delete(worker.id);
      const next = this.queue.list(worker.id).find((message) => message.state === "queued");
      if (next) await this.dispatch(worker);
      else if (worker.task_id && this.task(worker.task_id)?.status === "RUNNING") {
        await this.escalate(this.requireTask(worker.task_id), stageOf(this.options.config.pipeline, this.requireTask(worker.task_id)), "Turn interrupted without a follow-up message");
      }
      return;
    }
    this.activeTurns.delete(worker.id);
    worker.status = "IDLE";
    worker.idle_since = new Date().toISOString();
    this.saveWorker(worker, "worker.idle");
    const task = this.requireTask(turn.taskId);
    const stage = stageOf(this.options.config.pipeline, task);
    if (outcome === "blocked" || outcome === "needs_input") {
      await this.escalate(task, stage, outcome === "blocked" ? "Worker blocked" : "Worker needs input");
      return;
    }
    if (stage.output_schema === "review_verdict") {
      await this.stageExecutor.finishReview(task, stage, turn);
      return;
    }
    const report = turn.toolReport ?? parseTurn(turn, parseTurnReport);
    if (report?.status === "blocked" || report?.status === "needs_input") {
      await this.escalate(task, stage, `Worker reported ${report.status}: ${report.summary}`);
      return;
    }
    await this.route(task, stage, "done");
  }

  private async route(task: TaskRecord, stage: StageSpec, outcome: string, detail?: string): Promise<void> {
    const target = stage.on[outcome] ?? stage.on.done ?? "escalate";
    if (["fail", "request_changes", "conflict", "gate_fail"].includes(outcome)) task.bounces[stage.id] = (task.bounces[stage.id] ?? 0) + 1;
    if (target === "escalate") {
      await this.escalate(task, stage, `Stage ${stage.id} outcome ${outcome}`);
      return;
    }
    if (target === "done") {
      task.status = "DONE";
      task.finished_at = new Date().toISOString();
      task.head_commit = await currentCommit(task.worktree);
      this.saveTask(task, "task.done", { outcome });
      await this.workerManager.cleanupTask(task);
      void this.tick();
      return;
    }
    if (target === "blocked") {
      task.status = "BLOCKED";
      task.finished_at = new Date().toISOString();
      this.saveTask(task, "task.blocked", { outcome });
      void this.tick();
      return;
    }
    task.stage = target;
    task.status = "READY";
    this.saveTask(task, "task.stage.routed", { from: stage.id, outcome, to: target, ...(detail ? { detail } : {}) });
    await this.drive(task);
  }

  private async escalate(task: TaskRecord, stage: StageSpec, reason: string): Promise<void> {
    const summary = reason.slice(0, 2000);
    const mode = this.options.config.pipeline.defaults.escalate_to;
    task.status = mode === "skip" ? "BLOCKED" : "ESCALATED";
    task.error = summary;
    if (mode === "skip") task.finished_at = new Date().toISOString();
    this.saveTask(task, mode === "skip" ? "task.blocked" : "task.escalated", { stage: stage.id, reason: summary });
    this.options.log.warn("task.escalated", { task_id: task.id, stage: stage.id, reason: summary, mode });
    if (mode === "lead") await this.enqueueLead(`Task ${task.id} at stage ${stage.id} escalated: ${summary}`);
    await this.options.notify?.("escalation", { run_id: task.run_id, task_id: task.id, reason: summary, mode });
  }

  private async taskFailure(task: TaskRecord | undefined, error: unknown): Promise<void> {
    if (!task) throw error;
    const stage = stageOf(this.options.config.pipeline, task);
    task.status = "ESCALATED";
    task.error = errorMessage(error);
    this.saveTask(task, "task.failed", { stage: stage.id, error: errorMessage(error) });
    this.options.log.error("task.failed", { task_id: task.id, error: errorMessage(error) });
    await this.options.notify?.("task_failed", { task_id: task.id, error: errorMessage(error) });
  }

  private async onTurnFailed(worker: WorkerRecord, kind: string, message: string): Promise<void> {
    const turn = this.activeTurns.get(worker.id);
    if (turn) this.queue.consumed(turn.messageId);
    this.approvals.cancelPendingForWorker(worker.id, "Turn failed");
    this.queue.consumeDelivered(worker.id);
    this.activeTurns.delete(worker.id);
    if (kind === "rate_limited" || kind === "quota_exhausted") {
      worker.status = "WAITING_QUOTA";
      this.saveWorker(worker, "worker.quota_wait", { kind, message });
      const resetAt = this.quotaResets.get(worker.id);
      this.recorder.onQuotaWait(worker, resetAt, message);
      this.scheduleQuotaRetry(worker);
      return;
    }
    const task = turn ? this.task(turn.taskId) : undefined;
    if (task) await this.escalate(task, stageOf(this.options.config.pipeline, task), `Engine ${kind}: ${message}`);
    else this.options.log.error("worker.failed", { worker_id: worker.id, kind, message });
  }

  private observeTool(turn: ActiveTurn, name: string, input: unknown): void {
    const signature = `${name}:${JSON.stringify(input)}`;
    if (signature === turn.lastTool) turn.repeatCount += 1;
    else { turn.lastTool = signature; turn.repeatCount = 1; }
  }

  private async releaseIdleWorkers(): Promise<void> {
    const idleMs = Number(process.env.TOMIA_IDLE_RELEASE_MS ?? 30 * 60_000);
    for (const worker of this.workers()) {
      if (worker.status === "IDLE" && worker.session_ref && !this.activeTurns.has(worker.id)) {
        if (!worker.idle_since) { worker.idle_since = new Date().toISOString(); this.saveWorker(worker, "worker.idle.since"); }
        else if (Date.now() - Date.parse(worker.idle_since) >= idleMs) {
          const active = this.activeTasks.get(worker.id);
          if (active) { await active.adapter.suspend(active.handle); this.activeTasks.delete(worker.id); }
          const token = this.rawTokens.get(worker.id);
          this.rawTokens.delete(worker.id);
          if (token) {
            this.tokens.delete(hashToken(token));
            if (this.tokenRevoker) await this.tokenRevoker(token);
          }
          worker.status = "SUSPENDED";
          this.saveWorker(worker, "worker.suspended");
        }
      }
    }
  }

  private async checkWatchdogs(): Promise<void> {
    const stallMs = Number(process.env.TOMIA_STALL_MS ?? 300_000);
    const killMs = Number(process.env.TOMIA_STALL_KILL_MS ?? 600_000);
    for (const [workerId, turn] of this.activeTurns) {
      const worker = this.getWorker(workerId);
      if (!worker || worker.status !== "RUNNING") continue;
      const idleFor = Date.now() - turn.lastEventAt;
      const task = this.task(turn.taskId);
      if (turn.repeatCount >= 5 && turn.warned) {
        if (task) await this.escalate(task, stageOf(this.options.config.pipeline, task), "Worker repeated the same tool call");
        await this.workerInterrupt(workerId);
        continue;
      }
      if (idleFor >= killMs) {
        if (task) await this.escalate(task, stageOf(this.options.config.pipeline, task), `Worker produced no events for ${Math.round(idleFor / 1000)}s`);
        await this.workerInterrupt(workerId);
      } else if (idleFor >= stallMs && !turn.warned) {
        turn.warned = true;
        this.options.log.warn("worker.stalled", { worker_id: workerId, idle_ms: idleFor });
        const handle = this.activeTasks.get(workerId)?.handle;
        if (handle) await this.adapter(worker.engine).steer(handle, "Report progress or finish. If blocked, report blocked.");
      }
    }
  }

  private scheduleQuotaRetry(worker: WorkerRecord): void {
    const resetAt = this.quotaResets.get(worker.id);
    this.quotaResets.delete(worker.id);
    const delay = Math.max(1000, resetAt ? Date.parse(resetAt) - Date.now() : 60_000);
    const timer = setTimeout(() => {
      const task = worker.task_id ? this.task(worker.task_id) : undefined;
      worker.status = "IDLE";
      this.saveWorker(worker, "worker.quota_retry");
      if (task && task.status === "RUNNING") {
        task.status = "READY";
        task.last_gate_output = "Provider quota reset. Continue the current stage.";
        this.saveTask(task, "task.quota_retry");
        this.startDriver(task);
      }
    }, delay);
    timer.unref();
  }

  private recordUsage(worker: WorkerRecord, usage: Usage): void {
    const task = worker.task_id ? this.task(worker.task_id) : undefined;
    const run = this.requireRun(worker.run_id);
    const delta: Partial<Spend> = {
      usd: usage.cost_usd ?? 0, input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, turns: 1,
    };
    addSpend(run.spend, delta);
    if (task) addSpend(task.spend, delta);
    this.options.db.put("run", run.id, run);
    if (task) this.options.db.put("task", task.id, task);
    this.options.db.append("usage.reported", { worker_id: worker.id, usage }, { run_id: run.id, worker_id: worker.id, ...(task ? { task_id: task.id } : {}) });
    const exhausted = task ? budgetExceeded(run.budget, task.spend, task.started_at) : undefined;
    if (exhausted && task) {
      const now = Date.now();
      this.activeTurns.set(worker.id, { ...(this.activeTurns.get(worker.id) ?? { taskId: task.id, stageId: task.stage, messageId: "", text: "", startedAt: now, lastEventAt: now, repeatCount: 0, warned: false }), skipFinalize: true });
      void this.workerInterrupt(worker.id).then(() => this.escalate(task, stageOf(this.options.config.pipeline, task), `Budget exhausted: ${exhausted}`));
    }
  }

  private async dispatch(worker: WorkerRecord): Promise<void> {
    if (this.dispatchLocks.has(worker.id)) return;
    this.dispatchLocks.add(worker.id);
    try {
      const message = this.queue.next(worker.id);
      if (!message) return;
      const adapter = this.adapter(worker.engine);
      const role = this.options.config.pipeline.roles[worker.role];
      const handle = this.activeTasks.get(worker.id)?.handle ?? (worker.session_ref && role
        ? await adapter.resume(worker.session_ref, this.sessionSpec(this.requireTask(worker.task_id ?? ""), worker, role))
        : await adapter.open(this.sessionSpec(this.requireTask(worker.task_id ?? ""), worker, role ?? defaultRole(worker.engine))));
      if (!this.activeTasks.has(worker.id)) this.trackConsumer(worker, handle, adapter);
      this.activeTasks.set(worker.id, { taskId: worker.task_id ?? "", workerId: worker.id, handle, adapter });
      const now = Date.now();
      const task = worker.task_id ? this.task(worker.task_id) : undefined;
      const continueStage = task?.status === "RUNNING" ? task.stage : worker.role;
      this.activeTurns.set(worker.id, { taskId: worker.task_id ?? "", stageId: continueStage, messageId: message.id, skipFinalize: task?.status !== "RUNNING", text: "", startedAt: now, lastEventAt: now, repeatCount: 0, warned: false });
      const receipt = await adapter.sendTurn(handle, { text: message.body, messageId: message.id });
      if (!receipt.accepted) this.queue.uncertain(message.id);
      else this.queue.accepted(message.id);
      worker.status = "RUNNING";
      worker.idle_since = undefined;
      this.saveWorker(worker, "worker.running");
    } finally {
      this.dispatchLocks.delete(worker.id);
    }
  }

  private async deliverLive(worker: WorkerRecord, messageId: string, delivery: Delivery, body: string): Promise<void> {
    const adapter = this.adapter(worker.engine);
    const handle = this.activeTasks.get(worker.id)?.handle;
    if (!handle) throw new Error(`No active handle for ${worker.id}`);
    if (delivery === "interrupt") {
      const active = this.activeTurns.get(worker.id);
      if (active) active.skipFinalize = true;
      await adapter.interrupt(handle);
      return;
    }
    const receipt = await adapter.steer(handle, body);
    if (receipt.delivery === "native") this.queue.accepted(messageId);
  }

  private sessionSpec(task: TaskRecord, worker: WorkerRecord, role: ProjectConfig["pipeline"]["roles"][string]): SessionSpec {
    const token = ensureWorkerToken(this.options.db, this.tokens, this.rawTokens, worker);
    const systemPrompt = [
      role.system_prompt ?? "",
      `You are Tomia worker ${worker.role} for task ${task.id}. Work only in ${worker.worktree}.`,
      `Editable scope: ${task.brief.scope.paths.join(", ")}.`,
      turnReportInstruction(),
    ].filter(Boolean).join("\n\n");
    const routed = buildRoutedSessionSpec({
      runtime: this.options.paths.runtime, projectRoot: this.requireRun(task.run_id).project_root, cwd: worker.worktree,
      taskId: task.id, sessionId: worker.id, workerId: worker.id, role: worker.role, engine: role.engine,
      providerSource: role.provider_source ?? "native",
      ...(role.provider_id ? { providerId: role.provider_id } : {}),
      ...(role.magpie_base_url ? { magpieBaseUrl: role.magpie_base_url } : {}),
      ...(worker.model ?? role.model ? { model: worker.model ?? role.model } : {}),
      ...(role.effort ? { effort: role.effort } : {}),
      access: role.access, sandbox: role.sandbox, systemPrompt,
      ...(worker.session_ref ? { engineSessionRef: worker.session_ref } : {}),
      environment: this.options.config.environment, worker,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
    });
    return {
      ...routed.spec,
      ...(role.command ? { command: role.command } : {}), ...(role.args ? { args: role.args } : {}),
      ...(this.options.mcpUrl ? { mcpUrl: this.options.mcpUrl } : {}),
      ...(token ? { mcpToken: token } : {}), logDir: this.options.paths.logs,
      onProcess: (pid) => {
        worker.pgid = pid;
        this.saveWorker(worker, "worker.process", { pid });
      },
    };
  }

  private workerEnvironment(task: TaskRecord, worker?: WorkerRecord): Record<string, string> {
    return buildWorkerEnvironment({
      environment: this.options.config.environment, runtime: this.options.paths.runtime, homes: this.engineHomes,
      projectRoot: this.requireRun(task.run_id).project_root, taskId: task.id, ...(worker ? { worker } : {}),
    });
  }

  private instruction(task: TaskRecord, stage: StageSpec): string {
    if (stage.output_schema === "review_verdict") {
      return [reviewInstruction(task.findings), task.last_gate_output ?? "", "Diff artifact: see upstream artifacts."].filter(Boolean).join("\n\n");
    }
    const base = `执行阶段 ${stage.id}。完成任务书。修改后不要创建集成提交；Tomia 会生成检查点。`;
    return [base, task.last_gate_output ? `上一轮确定性检查或审查意见：\n${task.last_gate_output}` : "",
      task.last_integration_output ? `集成失败信息：\n${task.last_integration_output}` : ""].filter(Boolean).join("\n\n");
  }

  private upstreamArtifacts(task: TaskRecord, stage: StageSpec): string[] {
    let refs = [task.last_diff_uri, task.last_gate_uri].filter((uri): uri is string => Boolean(uri));
    if (stage.output_schema !== "review_verdict") refs = refs.filter((uri) => !uri.includes("gate_report"));
    return refs.map((uri) => {
      const artifact = this.options.db.artifact(uri);
      return artifact ? this.artifacts.summary(artifact, 600) : uri;
    });
  }

  private async releaseWorkerSession(worker: WorkerRecord): Promise<void> {
    const active = this.activeTasks.get(worker.id);
    if (active) await active.adapter.close(active.handle);
    this.activeTasks.delete(worker.id);
    worker.session_ref = undefined;
    this.saveWorker(worker, "session.released");
  }

  private async enqueueLead(body: string): Promise<void> {
    const lead = this.workers().find((worker) => worker.role === "lead" && !["ARCHIVED", "ERROR"].includes(worker.status));
    if (lead) this.workerSend(lead.id, body, "queue", "system");
    else this.options.log.info("approval.lead_unavailable", {});
  }

  private async maybeFinishRuns(): Promise<void> {
    for (const run of this.options.db.list<RunRecord>("run")) {
      if (run.status !== "RUNNING") continue;
      const tasks = this.tasks(run.id);
      if (!tasks.length || tasks.some((task) => ["PENDING", "READY", "RUNNING"].includes(task.status))) continue;
      run.status = tasks.some((task) => task.status === "ESCALATED" || task.status === "BLOCKED") ? "PAUSED" : "DONE";
      run.finished_at = new Date().toISOString();
      this.saveRun(run, "run.finished");
      const reportPath = writeRunReport(this.options.paths.runtime, run, tasks);
      run.report_path = reportPath;
      this.saveRun(run, "run.report");
      await this.options.notify?.("run.finished", { run_id: run.id, status: run.status, report: reportPath });
    }
  }

  private adapter(engine: string): EngineAdapter {
    const adapter = this.options.adapters.get(engine);
    if (!adapter) throw new Error(`Engine adapter unavailable: ${engine}`);
    return adapter;
  }

  private startStep(task: TaskRecord, stage: StageSpec) {
    const attempt = (task.attempts[stage.id] ?? 0) + 1;
    task.attempts[stage.id] = attempt;
    const step = {
      id: randomUUID(), task_id: task.id, stage: stage.id, attempt,
      idem_key: `${task.id}:${stage.id}:${attempt}`, status: "SCHEDULED" as const, started_at: new Date().toISOString(),
    };
    this.options.db.put("step", step.id, step);
    this.options.db.put("task", task.id, task);
    return step;
  }

  private saveTask(task: TaskRecord, event: string, payload: Record<string, unknown> = {}): void {
    this.options.db.commit("task", task.id, task, event, payload, { run_id: task.run_id, task_id: task.id });
  }

  private saveWorker(worker: WorkerRecord, event: string, payload: Record<string, unknown> = {}): void {
    this.workerCache.set(worker.id, worker);
    this.options.db.commit("worker", worker.id, worker, event, payload, { run_id: worker.run_id, worker_id: worker.id, ...(worker.task_id ? { task_id: worker.task_id } : {}) });
  }

  private saveRun(run: RunRecord, event: string): void {
    this.options.db.commit("run", run.id, run, event, {}, { run_id: run.id });
  }

  private requireTask(id: string): TaskRecord {
    const task = this.task(id);
    if (!task) throw new Error(`Task not found: ${id}`);
    return task;
  }

  private requireRun(id: string): RunRecord {
    const run = this.run(id);
    if (!run) throw new Error(`Run not found: ${id}`);
    return run;
  }

  private requireWorker(id: string): WorkerRecord {
    const worker = this.getWorker(id);
    if (!worker) throw new Error(`Worker not found: ${id}`);
    return worker;
  }
}

export type { WorkerStatus };
