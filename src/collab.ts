import { randomUUID } from "node:crypto";
import type { EngineAdapter, SessionHandle } from "./types.js";
import type { ApprovalManager } from "./approvals.js";
import type { ArtifactStore } from "./artifacts.js";
import type { CollabConfigStore } from "./collab-config.js";
import { mergeCollabConfig, validateCollabConfig } from "./collab-config.js";
import { COLLAB_ROLE_LABELS, deliveryVerdictJsonSchema, parseDeliveryVerdict, parsePlanBundle, parseReviewVerdictFromTurn, planBundleJsonSchema } from "./collab-schemas.js";
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots } from "./collab-snapshot.js";
import type { Database } from "./db.js";
import type { Logger } from "./log.js";
import { blockingFindings, hasConverged } from "./review.js";
import { reviewJsonSchema } from "./schemas.js";
import { buildRoutedSessionSpec } from "./session-routing.js";
import {
  buildCollabSummary, buildUnattendedQuestionDecision, CollabTransientError, createTurnWatchdog,
  DEFAULT_COLLAB_MAX_TRANSIENT_RETRIES, DEFAULT_COLLAB_RETRY_BASE_MS, DEFAULT_COLLAB_RETRY_MAX_MS,
  DEFAULT_COLLAB_TURN_INACTIVITY_MS, emptyRoleUsage, filterReadOnlyViolations, isTerminal,
  isTransientFailureMessage, markThreadResumed, markThreadWaiting, previewJson, runCollabWithTransientRetry,
} from "./collab-utils.js";
import { planRevisionPrompt, runPlanConfirmLoop } from "./collab-plan-gate.js";
import type { ActiveRun, RoleSession, RoleTurnInput, RoleTurnResult, StructuredRoleTurn } from "./collab-utils.js";
import { analystPrompt, COLLAB_ROLE_SYSTEM_PROMPTS, composeRoleSystemPrompt, correctionPrompt, delivererPrompt, executorPrompt, failReport, passReport, resolveRoleTurnText, reusableCollabSessionRef, reviewerPrompt, taskHistory } from "./collab-prompts.js";
import type { ProviderStore } from "./providers.js";
import type { RuntimePaths } from "./paths.js";
import type {
  AssistantTurnMetrics, CollabDeliveryRoundRecord, CollabOverrides, CollabRoleId, CollabRunRecord,
  CollabTaskState, DeliveryVerdict, DiscoverySnapshot, ImageAttachment, PlanBundle, ProjectConfig,
  ResolvedImageAttachment, ReviewFinding, ReviewVerdict, StageSpec, ThreadItemRecord, ThreadRecord, Usage, WorkerRecord,
} from "./types.js";

export interface CollabManagerOptions {
  paths: RuntimePaths;
  db: Database;
  log: Logger;
  config: ProjectConfig;
  adapters: Map<string, EngineAdapter>;
  artifacts: ArtifactStore;
  approvals: ApprovalManager;
  collabConfig: CollabConfigStore;
  providers?: ProviderStore;
  getDiscovery?: () => DiscoverySnapshot | undefined;
  getCollabMcp?: (workerId: string) => { mcpUrl: string; mcpToken: string } | undefined;
  revokeCollabMcp?: (workerId: string) => Promise<void>;
  onDelta?: (payload: { thread_id: string; delta: string }) => void;
  onWorkspaceChanged?: (threadId: string) => void;
  turnInactivityTimeoutMs?: number;
  maxTransientRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
}

const REVIEW_STAGE: StageSpec = { id: "collab-review", type: "agent", block_on: ["blocker", "major"], max_bounces: 3, on: {} };

class CollabCancelled extends Error {
  constructor() { super("Ensemble 运行已取消"); }
}

export class CollabManager {
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly drivers = new Set<Promise<void>>();
  private stopping = false;

  constructor(private readonly options: CollabManagerOptions) {}

  getRun(runId: string): CollabRunRecord | undefined {
    return this.options.db.get<CollabRunRecord>("collab_run", runId);
  }

  getRunForThread(threadId: string): CollabRunRecord | undefined {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    return thread?.collab_run_id ? this.getRun(thread.collab_run_id) : undefined;
  }

  isRunning(threadId: string): boolean {
    return this.activeRuns.has(threadId);
  }

  threadIdForWorker(workerId: string): string | undefined {
    const worker = this.options.db.get<WorkerRecord>("worker", workerId);
    const runId = worker?.run_id.startsWith("collab:") ? worker.run_id.slice(7) : undefined;
    return runId ? this.getRun(runId)?.thread_id : undefined;
  }

  recover(): void {
    const now = new Date().toISOString();
    for (const run of this.options.db.list<CollabRunRecord>("collab_run")) {
      if (!["ANALYZING", "EXECUTING", "REVIEWING", "DELIVERING"].includes(run.phase)) continue;
      run.phase = "CANCELLED";
      run.recoverable = true;
      run.interrupted_reason = "daemon_restart";
      run.active_role = undefined;
      run.active_worker_id = undefined;
      run.updated_at = now;
      for (const task of run.tasks) if (task.status === "EXECUTING" || task.status === "REVIEWING") task.status = "PENDING";
      this.options.db.put("collab_run", run.id, run);
      const thread = this.options.db.get<ThreadRecord>("thread", run.thread_id);
      if (thread) {
        thread.status = "IDLE";
        thread.collab_summary = buildCollabSummary(run);
        thread.needs_context_handoff = true;
        thread.updated_at = now;
        this.options.db.put("thread", thread.id, thread);
        const item = this.options.db.appendThreadItem(run.thread_id, "notice", {
          kind: "collab_interrupted", run_id: run.id,
          message: "守护进程已重启，Ensemble 运行已安全中断（保留已完成产出），可一键恢复继续或切回「编码」人工接管。",
        });
        this.options.db.append("collab.recovered", { run_id: run.id, thread_id: run.thread_id });
        this.options.db.append("thread.item", { thread_id: run.thread_id, item });
      }
    }
  }

  async start(threadId: string, input: { text: string; images?: ImageAttachment[]; overrides?: CollabOverrides }): Promise<{ thread: ThreadRecord; item: ThreadItemRecord; run: CollabRunRecord }> {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    if (thread.status === "ARCHIVED") throw new Error(`Thread is archived: ${threadId}`);
    if (this.activeRuns.has(threadId)) throw new Error("当前线程已有 Ensemble 运行正在执行");
    if (thread.workspace_mode === "none") throw new Error("自由对话未绑定工作目录，不支持 Ensemble 模式");
    if (thread.workspace_mode === "worktree") throw new Error("Ensemble 模式严格串行原地执行，不支持 Worktree 会话");
    const text = input.text.trim();
    const images = input.images ?? [];
    if (!text && images.length === 0) throw new Error("Ensemble 需求不能为空");
    if (images.length > 5) throw new Error("Ensemble 需求最多附带 5 张图片");
    const discovery = this.options.getDiscovery?.();
    const base = this.options.collabConfig.get({
      defaultEngine: (Object.values(this.options.config.pipeline.roles)[0]?.engine ?? "codex") as WorkerRecord["engine"],
      ...(discovery ? { discovery } : {}),
    });
    const config = mergeCollabConfig(base, input.overrides ?? thread.collab_overrides);
    validateCollabConfig(config, { adapters: this.options.adapters, ...(this.options.providers ? { providers: this.options.providers } : {}), ...(discovery ? { discovery } : {}) });
    const baseSnapshot = await captureWorkspaceSnapshot(thread.cwd, this.options.paths.runtime);
    const now = new Date().toISOString();
    const run: CollabRunRecord = {
      id: `cr-${Date.now()}-${randomUUID().slice(0, 6)}`, thread_id: threadId, cwd: thread.cwd, is_git: thread.is_git === true,
      requirement: text, ...(images.length ? { images } : {}), base_snapshot: baseSnapshot, config_snapshot: config,
      phase: "ANALYZING", tasks: [], current_task_index: 0, delivery_round: 0, rework_round: 0, delivery_history: [],
      role_usage: emptyRoleUsage(), active_role: "analyst", recoverable: false, created_at: now, updated_at: now,
    };
    if (thread.title === "新会话" && text) thread.title = text.replace(/\s+/g, " ").slice(0, 80);
    thread.error = undefined;
    thread.status = "RUNNING";
    thread.collab_run_id = run.id;
    thread.collab_summary = buildCollabSummary(run);
    thread.updated_at = now;
    const userItem = this.options.db.appendThreadItem(threadId, "user", { text, ...(images.length ? { images } : {}), collab_run_id: run.id });
    this.options.db.transaction(() => {
      this.options.db.put("collab_run", run.id, run);
      this.options.db.put("thread", thread.id, thread);
    });
    this.options.db.append("thread.item", { thread_id: threadId, item: userItem });
    this.options.db.append("collab.started", { run_id: run.id, thread_id: threadId });
    this.options.db.append("thread.running", { thread_id: threadId });
    const active: ActiveRun = { run, cancelled: false, shutdown: false, runningTurns: 0, turnSeq: 0 };
    this.activeRuns.set(threadId, active);
    this.launch(active);
    return { thread, item: userItem, run };
  }

  async stop(threadId: string): Promise<CollabRunRecord | undefined> {
    const active = this.activeRuns.get(threadId);
    if (!active) return undefined;
    active.cancelled = true;
    if (active.currentWorkerId) this.options.approvals.cancelPendingForWorker(active.currentWorkerId, "Ensemble 已手动停止");
    if (active.currentHandle) {
      if (active.currentAdapter) {
        await active.currentAdapter.interrupt(active.currentHandle).catch(() => undefined);
        await active.currentAdapter.close(active.currentHandle).catch(() => undefined);
      }
    }
    if (active.driver) await Promise.race([active.driver, new Promise<void>((resolve) => setTimeout(resolve, 2000))]);
    if (!isTerminal(active.run.phase)) this.finalizeCancelled(active, "manual");
    return active.run;
  }

  async resume(threadId: string): Promise<CollabRunRecord> {
    const run = this.getRunForThread(threadId);
    if (!run) throw new Error("当前线程没有 Ensemble 运行");
    if (!run.recoverable) throw new Error("Ensemble 运行不可恢复");
    if (this.activeRuns.has(threadId)) throw new Error("Ensemble 运行已在执行");
    validateCollabConfig(run.config_snapshot, {
      adapters: this.options.adapters,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      ...(this.options.getDiscovery?.() ? { discovery: this.options.getDiscovery?.() } : {}),
    });
    run.recoverable = false;
    run.interrupted_reason = undefined;
    run.error = undefined;
    run.finished_at = undefined;
    run.updated_at = new Date().toISOString();
    this.options.db.put("collab_run", run.id, run);
    const thread = this.requireThread(threadId);
    thread.status = "RUNNING";
    thread.collab_summary = buildCollabSummary(run);
    thread.updated_at = run.updated_at;
    this.options.db.put("thread", thread.id, thread);
    this.options.db.append("collab.resumed", { run_id: run.id, thread_id: threadId });
    this.options.db.append("thread.running", { thread_id: threadId });
    const active: ActiveRun = { run, cancelled: false, shutdown: false, runningTurns: 0, turnSeq: 0 };
    this.activeRuns.set(threadId, active);
    this.launch(active);
    return run;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    for (const active of this.activeRuns.values()) {
      active.cancelled = true;
      active.shutdown = true;
      if (active.currentWorkerId) this.options.approvals.cancelPendingForWorker(active.currentWorkerId, "守护进程正在停止");
      if (active.currentHandle && active.currentAdapter) {
        await active.currentAdapter.interrupt(active.currentHandle).catch(() => undefined);
        await active.currentAdapter.close(active.currentHandle).catch(() => undefined);
      }
    }
    await Promise.allSettled([...this.drivers]);
  }

  private launch(active: ActiveRun): void {
    const driver = this.driveRun(active.run, active).finally(() => {
      this.activeRuns.delete(active.run.thread_id);
      this.drivers.delete(driver);
    });
    active.driver = driver;
    this.drivers.add(driver);
  }

  private async driveRun(run: CollabRunRecord, active: ActiveRun): Promise<void> {
    try {
      if (!run.plan) await this.analyze(run, active);
      while (true) {
        this.throwIfCancelled(active);
        await this.executeTasks(run, active);
        this.throwIfCancelled(active);
        const outcome = await this.deliver(run, active);
        if (outcome === "final") break;
      }
    } catch (error) {
      if (active.cancelled || error instanceof CollabCancelled) this.finalizeCancelled(active, active.shutdown ? "shutdown" : "manual");
      else this.finalizeError(active.run, error);
    }
  }

  private async analyze(run: CollabRunRecord, active: ActiveRun): Promise<void> {
    run.phase = "ANALYZING";
    run.active_role = "analyst";
    this.persistRun(run);
    const thread = this.requireThread(run.thread_id);
    const images = run.images?.map((image) => this.resolveImage(image));
    const prompt = analystPrompt({ requirement: run.requirement, cwd: run.cwd, isGit: thread.is_git === true, ...(images?.length ? { images: run.images ?? [] } : {}) });
    const structuredPlan = await this.runStructuredRoleTurn<PlanBundle>(run, active, "analyst", {
      text: prompt,
      ...(images?.length ? { images } : {}),
      outputSchema: planBundleJsonSchema,
      systemPrompt: COLLAB_ROLE_SYSTEM_PROMPTS.analyst,
    }, (structured, text) => parsePlanBundle(structured, text));
    const parsed = structuredPlan.value;
    this.throwIfCancelled(active);
    this.applyPlan(run, parsed, structuredPlan.metrics);
    if (run.config_snapshot.confirm_plan === true && !active.cancelled) {
      const outcome = await runPlanConfirmLoop({
        run,
        throwIfCancelled: () => this.throwIfCancelled(active),
        setWaiting: (requestId) => markThreadWaiting(this.options.db, this.requireThread(run.thread_id), requestId, run.id),
        clearWaiting: (requestId) => markThreadResumed(this.options.db, this.requireThread(run.thread_id), requestId, run.id),
        requestDecision: (requestId, detail) => this.options.approvals.request(this.requireThread(run.thread_id).worker_id, { requestId, kind: "question", detail }),
        revise: async (feedback) => {
          const revised = await this.runStructuredRoleTurn<PlanBundle>(run, active, "analyst", {
            text: planRevisionPrompt(feedback), outputSchema: planBundleJsonSchema,
            ...(run.role_session_refs?.analyst ? { resumeRef: run.role_session_refs.analyst } : {}),
          }, (structured, text) => parsePlanBundle(structured, text));
          this.applyPlan(run, revised.value, revised.metrics);
        },
      });
      if (outcome === "cancelled") throw new CollabCancelled();
    }
  }

  private applyPlan(run: CollabRunRecord, parsed: PlanBundle, metrics: AssistantTurnMetrics): void {
    const artifact = this.options.artifacts.put("collab_plan", parsed.spec_markdown, `collab:${run.id}:analyst`);
    run.plan = parsed;
    run.plan_artifact_uri = artifact.uri;
    run.tasks = parsed.tasks.map((task) => ({ spec: task, round: 0, status: "PENDING" as const, review_rounds: 0 }));
    run.current_task_index = 0;
    run.active_role = undefined;
    this.persistRun(run);
    this.appendAssistant(run, {
      text: parsed.spec_markdown,
      card_kind: "plan",
      plan: parsed,
      plan_artifact_uri: artifact.uri,
      role: "analyst",
      metrics,
    });
  }

  private async executeTasks(run: CollabRunRecord, active: ActiveRun): Promise<void> {
    for (let index = run.current_task_index; index < run.tasks.length; index++) {
      run.current_task_index = index;
      const task = run.tasks[index];
      if (!task || task.status === "DONE") continue;
      await this.executeTask(run, active, task, index);
      this.throwIfCancelled(active);
    }
    run.current_task_index = run.tasks.length;
    run.active_role = undefined;
    this.persistRun(run);
  }

  private async executeTask(run: CollabRunRecord, active: ActiveRun, task: CollabTaskState, _index: number): Promise<void> {
    if (!run.plan) throw new Error("协作运行缺少落地方案");
    const before = await captureWorkspaceSnapshot(run.cwd, this.options.paths.runtime);
    let reviewRound = task.review_rounds;
    const history: ReviewFinding[][] = [];
    let previous: ReviewFinding[] = [];
    while (true) {
      this.throwIfCancelled(active);
      run.phase = "EXECUTING";
      run.active_role = "executor";
      task.status = "EXECUTING";
      this.persistRun(run);
      const completed = run.tasks.filter((item) => item.status === "DONE" && item !== task).map((item) => `${item.spec.id}: ${item.summary ?? item.spec.goal}`).join("\n");
      const executorRef = reusableCollabSessionRef(run, "executor", task);
      const execution = await this.runRoleTurnOnce(run, active, "executor", {
        text: (resumed) => executorPrompt({
          requirement: run.requirement,
          planMarkdown: run.plan!.spec_markdown,
          ...(run.plan_artifact_uri ? { planArtifactUri: run.plan_artifact_uri } : {}),
          task: task.spec,
          completed,
          findings: previous,
          round: task.round,
          reusedSession: resumed,
        }),
        systemPrompt: COLLAB_ROLE_SYSTEM_PROMPTS.executor,
        taskId: task.spec.id,
        ...(executorRef ? { resumeRef: executorRef } : {}),
      });
      this.throwIfCancelled(active);
      const after = await captureWorkspaceSnapshot(run.cwd, this.options.paths.runtime);
      const diff = await diffWorkspaceSnapshots(run.cwd, this.options.paths.runtime, before, after);
      const diffArtifactUri = diff.diffText.trim() ? this.options.artifacts.put("collab_diff", diff.diffText, `collab:${run.id}:${task.spec.id}`).uri : undefined;
      task.summary = execution.text.trim() || `完成任务 ${task.spec.id}`;
      task.last_diff_summary = diff.summary;
      this.options.onWorkspaceChanged?.(run.thread_id);
      this.persistRun(run);
      this.appendAssistant(run, {
        text: task.summary,
        role: "executor",
        task_id: task.spec.id,
        task_title: task.spec.title,
        review_round: reviewRound,
        metrics: execution.metrics,
      });

      run.phase = "REVIEWING";
      run.active_role = "reviewer";
      task.status = "REVIEWING";
      this.persistRun(run);
      const reviewerRef = reusableCollabSessionRef(run, "reviewer", task);
      const structuredReview = await this.runStructuredRoleTurn<ReviewVerdict>(run, active, "reviewer", {
        text: (resumed) => reviewerPrompt({
          planMarkdown: run.plan!.spec_markdown,
          ...(run.plan_artifact_uri ? { planArtifactUri: run.plan_artifact_uri } : {}),
          task: task.spec,
          diffSummary: diff.summary,
          diffText: diff.diffText,
          ...(diffArtifactUri ? { diffArtifactUri } : {}),
          changedFiles: diff.changedFiles,
          previous,
          reusedSession: resumed,
        }),
        outputSchema: reviewJsonSchema,
        systemPrompt: COLLAB_ROLE_SYSTEM_PROMPTS.reviewer,
        taskId: task.spec.id,
        ...(reviewerRef ? { resumeRef: reviewerRef } : {}),
      }, (structured, text) => parseReviewVerdictFromTurn(structured, text));
      const verdict = structuredReview.value;
      this.throwIfCancelled(active);
      const blocking = blockingFindings(verdict, REVIEW_STAGE);
      reviewRound += 1;
      task.review_rounds = reviewRound;
      this.persistRun(run);
      this.appendAssistant(run, {
        text: verdict.summary,
        card_kind: "review",
        verdict,
        blocking_count: blocking.length,
        review_round: reviewRound,
        max_task_review_rounds: run.config_snapshot.max_task_review_rounds,
        role: "reviewer",
        task_id: task.spec.id,
        task_title: task.spec.title,
        metrics: structuredReview.metrics,
      });
      if (blocking.length === 0) {
        task.status = "DONE";
        task.unsolved_findings = [];
        run.active_role = undefined;
        this.persistRun(run);
        return;
      }
      if (reviewRound >= run.config_snapshot.max_task_review_rounds || hasConverged(verdict, history, REVIEW_STAGE)) {
        task.unsolved_findings = blocking;
        task.status = "DONE";
        run.active_role = undefined;
        this.persistRun(run);
        this.appendNotice(run, `任务 ${task.spec.id} 达到审查上限或问题收敛，仍有 ${blocking.length} 个未决发现，已移交交付者终审。`, "collab_review_limit");
        return;
      }
      history.push(verdict.findings);
      previous = blocking;
    }
  }

  private async deliver(run: CollabRunRecord, active: ActiveRun): Promise<"final" | "rework"> {
    if (!run.plan) throw new Error("协作运行缺少落地方案");
    run.delivery_round += 1;
    run.phase = "DELIVERING";
    run.active_role = "deliverer";
    this.persistRun(run);
    const current = await captureWorkspaceSnapshot(run.cwd, this.options.paths.runtime);
    const totalDiff = await diffWorkspaceSnapshots(run.cwd, this.options.paths.runtime, run.base_snapshot, current);
    const diffArtifactUri = totalDiff.diffText.trim() ? this.options.artifacts.put("collab_diff", totalDiff.diffText, `collab:${run.id}:deliverer`).uri : undefined;
    const canRework = run.rework_round < run.config_snapshot.max_delivery_rounds;
    const historyText = run.delivery_history.map((item) => `- round ${item.round}: ${item.verdict.verdict} ${item.verdict.conclusion_markdown.split("\n")[0] ?? ""}`).join("\n");
    const delivererRef = run.delivery_round > 1 ? reusableCollabSessionRef(run, "deliverer") : undefined;
    const structuredDelivery = await this.runStructuredRoleTurn<DeliveryVerdict>(run, active, "deliverer", {
      text: (resumed) => delivererPrompt({
        requirement: run.requirement,
        planMarkdown: run.plan!.spec_markdown,
        ...(run.plan_artifact_uri ? { planArtifactUri: run.plan_artifact_uri } : {}),
        acceptance: run.plan!.acceptance_criteria,
        taskHistory: taskHistory(run),
        deliveryHistory: historyText,
        diffSummary: totalDiff.summary,
        diffText: totalDiff.diffText,
        ...(diffArtifactUri ? { diffArtifactUri } : {}),
        changedFiles: totalDiff.changedFiles,
        requireRework: canRework,
        reusedSession: resumed,
      }),
      outputSchema: deliveryVerdictJsonSchema,
      systemPrompt: COLLAB_ROLE_SYSTEM_PROMPTS.deliverer,
      ...(delivererRef ? { resumeRef: delivererRef } : {}),
    }, (structured, text) => parseDeliveryVerdict(structured, text, {
      expectedAcIds: run.plan?.acceptance_criteria.map((item) => item.id) ?? [],
      requireReworkOnFail: canRework,
    }));
    const verdict = structuredDelivery.value;
    this.throwIfCancelled(active);
    const artifact = this.options.artifacts.put("collab_delivery", verdict.conclusion_markdown, `collab:${run.id}:deliverer`, { round: run.delivery_round });
    const record: CollabDeliveryRoundRecord = { round: run.delivery_round, verdict, artifact_uri: artifact.uri, created_at: new Date().toISOString() };
    run.delivery_history.push(record);
    this.persistRun(run);
    const changedFiles = totalDiff.changedFiles.map((file) => `${file.status} ${file.path}`).join("\n") || "无文件变更";
    if (verdict.verdict === "PASS") {
      const report = passReport(run, verdict, changedFiles);
      const reportArtifact = this.options.artifacts.put("collab_report", report, `collab:${run.id}:final`, { round: run.delivery_round });
      run.report_artifact_uri = reportArtifact.uri;
      run.phase = "COMPLETED";
      run.finished_at = new Date().toISOString();
      run.active_role = undefined;
      this.finishThread(run, "IDLE");
      this.persistRun(run);
      this.appendAssistant(run, {
        text: report,
        card_kind: "delivery",
        is_final: true,
        passed: true,
        verdict,
        delivery_round: run.delivery_round,
        rework_round: run.rework_round,
        max_delivery_rounds: run.config_snapshot.max_delivery_rounds,
        role_usage: run.role_usage,
        changed_files: totalDiff.changedFiles,
        report_artifact_uri: reportArtifact.uri,
        role: "deliverer",
        metrics: structuredDelivery.metrics,
      });
      this.options.db.append("collab.completed", { run_id: run.id, thread_id: run.thread_id });
      this.options.db.append("thread.idle", { thread_id: run.thread_id });
      return "final";
    }
    if (canRework) {
      run.rework_round += 1;
      this.appendAssistant(run, {
        text: verdict.conclusion_markdown,
        card_kind: "delivery",
        is_final: false,
        passed: false,
        next_rework_round: run.rework_round,
        verdict,
        delivery_round: run.delivery_round,
        rework_round: run.rework_round,
        max_delivery_rounds: run.config_snapshot.max_delivery_rounds,
        role: "deliverer",
        metrics: structuredDelivery.metrics,
      });
      const additions: CollabTaskState[] = (verdict.rework_tasks ?? []).map((spec) => ({ spec, round: run.rework_round, status: "PENDING" as const, review_rounds: 0 }));
      run.tasks.push(...additions);
      run.current_task_index = run.tasks.length - additions.length;
      run.active_role = undefined;
      this.persistRun(run);
      return "rework";
    }
    const report = failReport(run, verdict, changedFiles);
    const reportArtifact = this.options.artifacts.put("collab_report", report, `collab:${run.id}:final`, { round: run.delivery_round });
    run.report_artifact_uri = reportArtifact.uri;
    run.phase = "FAILED_DELIVERY";
    run.finished_at = new Date().toISOString();
    run.active_role = undefined;
    this.finishThread(run, "IDLE");
    this.persistRun(run);
    this.appendAssistant(run, {
      text: report,
      card_kind: "delivery",
      is_final: true,
      passed: false,
      fused: true,
      verdict,
      delivery_round: run.delivery_round,
      rework_round: run.rework_round,
      max_delivery_rounds: run.config_snapshot.max_delivery_rounds,
      role_usage: run.role_usage,
      changed_files: totalDiff.changedFiles,
      report_artifact_uri: reportArtifact.uri,
      role: "deliverer",
      metrics: structuredDelivery.metrics,
    });
    this.options.db.append("collab.failed_delivery", { run_id: run.id, thread_id: run.thread_id });
    this.options.db.append("thread.idle", { thread_id: run.thread_id });
    return "final";
  }

  private async runWithTransientRetry<T>(run: CollabRunRecord, active: ActiveRun, role: CollabRoleId, taskId: string | undefined, fn: (attempt: number) => Promise<T>): Promise<T> {
    return runCollabWithTransientRetry({
      maxRetries: this.options.maxTransientRetries ?? DEFAULT_COLLAB_MAX_TRANSIENT_RETRIES,
      baseDelayMs: this.options.retryBaseDelayMs ?? DEFAULT_COLLAB_RETRY_BASE_MS,
      maxDelayMs: this.options.retryMaxDelayMs ?? DEFAULT_COLLAB_RETRY_MAX_MS,
      isCancelled: () => active.cancelled,
      onCancel: () => new CollabCancelled(),
      onRetry: ({ attempt, maxRetries, delayMs, error }) => {
        this.options.log.warn("collab.turn.retry", {
          run_id: run.id, thread_id: run.thread_id, role, ...(taskId ? { task_id: taskId } : {}),
          attempt, max_retries: maxRetries, kind: error.kind, delay_ms: delayMs, error: error.message,
        });
      },
      run: fn,
    });
  }

  private async runRoleTurnOnce(run: CollabRunRecord, active: ActiveRun, role: CollabRoleId, input: RoleTurnInput & { taskId?: string; resumeRef?: string }): Promise<RoleTurnResult> {
    return this.runWithTransientRetry(run, active, role, input.taskId, async (attempt) => {
      const session = await this.openRoleSession(run, active, role, input.systemPrompt ?? "", input.taskId, attempt === 1 ? input.resumeRef : undefined);
      try {
        return await this.sendOnSession(run, active, session, role, { ...input, text: resolveRoleTurnText(input.text, session.resumed) });
      } finally {
        await this.closeRoleSession(active, session);
      }
    });
  }

  private async runStructuredRoleTurn<T>(run: CollabRunRecord, active: ActiveRun, role: CollabRoleId, input: RoleTurnInput & { taskId?: string; resumeRef?: string }, parse: (structured: unknown, text: string) => T): Promise<StructuredRoleTurn<T>> {
    return this.runWithTransientRetry(run, active, role, input.taskId, async (attempt) => {
      const session = await this.openRoleSession(run, active, role, input.systemPrompt ?? "", input.taskId, attempt === 1 ? input.resumeRef : undefined);
      try {
        const resolvedInput = { ...input, text: resolveRoleTurnText(input.text, session.resumed) };
        const first = await this.sendOnSession(run, active, session, role, resolvedInput);
        try {
          return { value: parse(first.structured, first.text), metrics: first.metrics };
        } catch (firstError) {
          if (active.cancelled) throw new CollabCancelled();
          const message = firstError instanceof Error ? firstError.message : String(firstError);
          this.options.log.warn("collab.schema.retry", { run_id: run.id, thread_id: run.thread_id, role, error: message });
          const retry = await this.sendOnSession(run, active, session, role, { text: correctionPrompt(message), outputSchema: input.outputSchema, taskId: input.taskId });
          try {
            return { value: parse(retry.structured, retry.text), metrics: retry.metrics };
          } catch (secondError) {
            const detail = secondError instanceof Error ? secondError.message : String(secondError);
            throw new Error(`${COLLAB_ROLE_LABELS[role]}结构化输出两次均未通过 Schema 校验：${detail}`);
          }
        }
      } finally {
        await this.closeRoleSession(active, session);
      }
    });
  }

  private async closeRoleSession(active: ActiveRun, session: RoleSession): Promise<void> {
    try {
      await session.adapter.close(session.handle).catch(() => undefined);
    } finally {
      this.clearCurrent(active, session);
      await this.options.revokeCollabMcp?.(session.worker.id);
    }
  }

  private async openRoleSession(run: CollabRunRecord, active: ActiveRun, role: CollabRoleId, systemPrompt: string, taskId?: string, resumeRef?: string): Promise<RoleSession> {
    const profile = run.config_snapshot.roles[role];
    const adapter = this.options.adapters.get(profile.engine);
    if (!adapter) throw new Error(`Ensemble 角色「${COLLAB_ROLE_LABELS[role]}」引擎不可用：${profile.engine}`);
    const seq = ++active.turnSeq;
    const worker: WorkerRecord = {
      id: `cw-${run.id}-${role}-${seq}`,
      run_id: `collab:${run.id}`,
      role: `collab:${role}`,
      engine: profile.engine,
      ...(profile.model ? { model: profile.model } : {}),
      status: "RUNNING",
      worktree: run.cwd,
      sandbox: "L1",
      read_only: role !== "executor",
      permission_mode: "auto",
      ...(role === "deliverer" ? { allow_verification_commands: true } : {}),
      compacted_count: 0,
      leases: {},
    };
    this.options.db.put("worker", worker.id, worker);
    run.active_worker_id = worker.id;
    this.persistRun(run);
    const routed = buildRoutedSessionSpec({
      runtime: this.options.paths.runtime,
      projectRoot: this.requireThread(run.thread_id).project_root ?? run.cwd,
      cwd: run.cwd,
      taskId: taskId ?? run.id,
      sessionId: `${worker.id}-session`,
      workerId: worker.id,
      role: `collab:${role}`,
      engine: profile.engine,
      providerSource: profile.provider_source,
      ...(profile.provider_id ? { providerId: profile.provider_id } : {}),
      ...(profile.magpie_base_url ? { magpieBaseUrl: profile.magpie_base_url } : {}),
      ...(profile.model ? { model: profile.model } : {}),
      ...(profile.effort ? { effort: profile.effort } : {}),
      access: role === "executor" ? "write" : "read_only",
      sandbox: "L1",
      systemPrompt: composeRoleSystemPrompt(systemPrompt, profile.instructions),
      ...(resumeRef ? { engineSessionRef: resumeRef } : {}),
      environment: this.options.config.environment,
      worker,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      ...(this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === profile.model) ? { discoveredModel: this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === profile.model)! } : {}),
    });
    const initialRoSnapshot = role !== "executor" ? await captureWorkspaceSnapshot(run.cwd, this.options.paths.runtime) : undefined;
    const mcp = this.options.getCollabMcp?.(worker.id);
    const spec = { ...routed.spec, ...(mcp ? { mcpUrl: mcp.mcpUrl, mcpToken: mcp.mcpToken } : {}) };
    let handle: SessionHandle;
    let resumed = false;
    try {
      if (resumeRef) {
        try {
          handle = await adapter.resume(resumeRef, spec);
          resumed = true;
        } catch {
          handle = await adapter.open({ ...spec, engineSessionRef: undefined });
        }
      } else {
        handle = await adapter.open(spec);
      }
    } catch (error) {
      await this.options.revokeCollabMcp?.(worker.id);
      throw error;
    }
    active.currentWorkerId = worker.id;
    active.currentHandle = handle;
    active.currentAdapter = adapter;
    return { handle, adapter, worker, resumed, ...(initialRoSnapshot ? { initialRoSnapshot } : {}) };
  }

  private async sendOnSession(run: CollabRunRecord, active: ActiveRun, session: RoleSession, role: CollabRoleId, input: RoleTurnInput & { taskId?: string }): Promise<RoleTurnResult> {
    const promptText = resolveRoleTurnText(input.text, session.resumed);
    if (active.runningTurns !== 0) throw new Error("协作单航班约束被破坏：已有角色回合正在执行");
    active.runningTurns = 1;
    const startedAt = Date.now();
    let pausedMs = 0;
    let text = "";
    let structured: unknown;
    let usageTotals = { input_tokens: 0, output_tokens: 0, cost_usd: 0 };
    const openTools = new Map<string, { itemKey: string; name: string }>();
    let toolSeq = 0;
    const turnKey = `cturn:${run.id}:${++active.turnSeq}`;
    const timeoutMs = this.options.turnInactivityTimeoutMs ?? DEFAULT_COLLAB_TURN_INACTIVITY_MS;
    let lastRateLimitResetAt: string | undefined;
    const watchdog = createTurnWatchdog(timeoutMs, COLLAB_ROLE_LABELS[role], () => {
      this.options.log.warn("collab.turn.timeout", { run_id: run.id, thread_id: run.thread_id, role, timeout_ms: timeoutMs });
      void session.adapter.interrupt(session.handle).catch(() => undefined);
    });
    let consume: Promise<"done" | "blocked" | "needs_input" | "interrupted"> | undefined;
    try {
      const roBefore = role !== "executor" ? (session.initialRoSnapshot ?? await captureWorkspaceSnapshot(run.cwd, this.options.paths.runtime)) : undefined;
      session.initialRoSnapshot = undefined;
      watchdog.arm();
      consume = (async (): Promise<"done" | "blocked" | "needs_input" | "interrupted"> => {
        for await (const event of session.adapter.events(session.handle)) {
          watchdog.arm();
          if (event.type === "session.opened") {
            session.engineRef = event.ref;
            if (role === "executor") {
              run.role_session_refs = { ...(run.role_session_refs ?? {}), executor: event.ref };
              if (input.taskId) {
                const task = run.tasks.find((item) => item.spec.id === input.taskId);
                if (task) task.executor_session_ref = event.ref;
              }
            } else if (role === "reviewer" && input.taskId) {
              const task = run.tasks.find((item) => item.spec.id === input.taskId);
              if (task) task.reviewer_session_ref = event.ref;
            } else if (role === "deliverer") {
              run.role_session_refs = { ...(run.role_session_refs ?? {}), deliverer: event.ref };
            } else if (role === "analyst") {
              run.role_session_refs = { ...(run.role_session_refs ?? {}), analyst: event.ref };
            }
          } else if (event.type === "message.delta") {
            this.options.onDelta?.({ thread_id: run.thread_id, delta: event.text });
          } else if (event.type === "message.completed") {
            text = event.text;
            structured = event.structured;
          } else if (event.type === "tool.started") {
            const key = event.toolCallId ?? `tool-${++toolSeq}`;
            const itemKey = `${turnKey}:${key}`;
            openTools.set(key, { itemKey, name: event.name });
            this.upsertTool(run, role, session, input.taskId, itemKey, event, "running");
          } else if (event.type === "tool.completed") {
            const key = event.toolCallId ?? [...openTools.keys()].at(-1) ?? `tool-${++toolSeq}`;
            const itemKey = openTools.get(key)?.itemKey ?? `${turnKey}:${key}`;
            openTools.delete(key);
            this.upsertTool(run, role, session, input.taskId, itemKey, event, "completed");
            this.options.onWorkspaceChanged?.(run.thread_id);
          } else if (event.type === "question.asked") {
            const autoDecision = buildUnattendedQuestionDecision(event.detail);
            this.options.log.info("collab.question.auto_answered", { run_id: run.id, thread_id: run.thread_id, role, request_id: event.requestId, summary: autoDecision.summary });
            await session.adapter.respond(session.handle, event.requestId, { approved: autoDecision.approved, value: autoDecision.value });
          } else if (event.type === "approval.requested") {
            const pauseStarted = Date.now();
            watchdog.pause();
            const waitingThread = this.requireThread(run.thread_id);
            waitingThread.status = "WAITING_APPROVAL";
            waitingThread.updated_at = new Date().toISOString();
            this.options.db.put("thread", waitingThread.id, waitingThread);
            this.options.db.append("thread.waiting", { thread_id: run.thread_id, request_id: event.requestId, collab_run_id: run.id });
            try {
              const decision = await this.options.approvals.request(session.worker.id, {
                requestId: event.requestId,
                kind: "permission",
                detail: event.detail,
              });
              pausedMs += Date.now() - pauseStarted;
              await session.adapter.respond(session.handle, event.requestId, decision);
            } finally {
              watchdog.resume();
              const latest = this.requireThread(run.thread_id);
              if (latest.status === "WAITING_APPROVAL") {
                latest.status = "RUNNING";
                latest.updated_at = new Date().toISOString();
                this.options.db.put("thread", latest.id, latest);
                this.options.db.append("thread.resumed", { thread_id: run.thread_id, request_id: event.requestId, collab_run_id: run.id });
              }
            }
          } else if (event.type === "rate_limited") {
            lastRateLimitResetAt = event.resetAt;
            this.options.log.warn("collab.turn.rate_limited", { run_id: run.id, thread_id: run.thread_id, role, ...(event.resetAt ? { reset_at: event.resetAt } : {}), ...(event.message ? { message: event.message } : {}) });
          } else if (event.type === "turn.retrying") {
            this.options.log.warn("collab.turn.retrying", { run_id: run.id, thread_id: run.thread_id, role, ...(event.attempt ? { attempt: event.attempt } : {}), ...(event.message ? { message: event.message } : {}) });
          } else if (event.type === "usage.reported") {
            this.accumulateUsage(run, role, event.usage);
            usageTotals = {
              input_tokens: usageTotals.input_tokens + event.usage.input_tokens,
              output_tokens: usageTotals.output_tokens + event.usage.output_tokens,
              cost_usd: usageTotals.cost_usd + (event.usage.cost_usd ?? 0),
            };
          } else if (event.type === "turn.failed") {
            const msg = `${COLLAB_ROLE_LABELS[role]}（${session.worker.engine}）执行失败：${event.message}`;
            if (isTransientFailureMessage(event.message, event.kind)) {
              throw new CollabTransientError(event.kind === "rate_limit" ? "rate_limit" : "transient_failure", msg, lastRateLimitResetAt);
            }
            throw new Error(msg);
          } else if (event.type === "turn.completed") {
            return event.outcome;
          }
        }
        throw new CollabTransientError("session_closed", `${COLLAB_ROLE_LABELS[role]}会话在回合完成前关闭`, lastRateLimitResetAt);
      })();
      await session.adapter.sendTurn(session.handle, {
        text: promptText,
        ...(input.images?.length ? { images: input.images } : {}),
        messageId: `${turnKey}:message`,
        ...(input.outputSchema ? { outputSchema: input.outputSchema } : {}),
      });
      const outcome = await Promise.race([consume, watchdog.promise]);
      watchdog.clear();
      if (role !== "executor" && !active.cancelled && outcome !== "interrupted") {
        const roAfter = await captureWorkspaceSnapshot(run.cwd, this.options.paths.runtime);
        const roDiff = await diffWorkspaceSnapshots(run.cwd, this.options.paths.runtime, roBefore ?? "", roAfter);
        const { violations, artifacts } = filterReadOnlyViolations(role, roDiff.changedFiles);
        if (artifacts.length > 0) {
          this.options.log.info("collab.deliverer.verification_artifacts", { run_id: run.id, thread_id: run.thread_id, count: artifacts.length, sample: artifacts.slice(0, 10) });
        }
        if (violations.length > 0) {
          this.options.log.error("collab.readonly.violation", { run_id: run.id, thread_id: run.thread_id, role, files: violations });
          throw new Error(`只读角色「${COLLAB_ROLE_LABELS[role]}」违规修改了工作区文件：${violations.join(", ")}`);
        }
      }
      for (const tool of openTools.values()) {
        this.upsertTool(run, role, session, input.taskId, tool.itemKey, { type: "tool.completed", name: tool.name, output: "回合结束，工具未显式关闭" }, "completed");
      }
      const duration = Math.max(0, Date.now() - startedAt - pausedMs);
      run.role_usage[role].turns += 1;
      run.role_usage[role].duration_ms += duration;
      this.markWorker(session.worker, outcome === "interrupted" ? "ERROR" : "IDLE");
      this.persistRun(run);
      if (active.cancelled || outcome === "interrupted") throw new CollabCancelled();
      if (outcome === "blocked" || outcome === "needs_input") throw new Error(`${COLLAB_ROLE_LABELS[role]}回合异常结束：${outcome}`);
      const metrics: AssistantTurnMetrics = {
        model: session.worker.model ?? session.worker.engine,
        duration_ms: duration,
        ...(usageTotals.input_tokens || usageTotals.output_tokens ? {
          input_tokens: usageTotals.input_tokens,
          output_tokens: usageTotals.output_tokens,
          cost_usd: usageTotals.cost_usd,
        } : {}),
      };
      const result: RoleTurnResult = { text, metrics };
      if (structured !== undefined) result.structured = structured;
      return result;
    } catch (error) {
      void consume?.catch(() => undefined);
      this.markWorker(session.worker, "ERROR");
      throw error;
    } finally {
      watchdog.clear();
      active.runningTurns = 0;
    }
  }

  private accumulateUsage(run: CollabRunRecord, role: CollabRoleId, usage: Usage): void {
    const target = run.role_usage[role];
    target.input_tokens += usage.input_tokens;
    target.output_tokens += usage.output_tokens;
    target.cost_usd += usage.cost_usd ?? 0;
    if (usage.cached_input_tokens !== undefined) target.cached_input_tokens = (target.cached_input_tokens ?? 0) + usage.cached_input_tokens;
    if (usage.cache_write_input_tokens !== undefined) target.cache_write_input_tokens = (target.cache_write_input_tokens ?? 0) + usage.cache_write_input_tokens;
    if (usage.context_tokens !== undefined) target.context_tokens = usage.context_tokens;
    if (usage.context_window !== undefined) target.context_window = usage.context_window;
    const thread = this.requireThread(run.thread_id);
    const current = thread.usage ?? { input_tokens: 0, output_tokens: 0, cost_usd: 0, updated_at: new Date().toISOString() };
    thread.usage = {
      input_tokens: current.input_tokens + usage.input_tokens,
      output_tokens: current.output_tokens + usage.output_tokens,
      cost_usd: (current.cost_usd ?? 0) + (usage.cost_usd ?? 0),
      ...(current.cached_input_tokens !== undefined || usage.cached_input_tokens !== undefined ? { cached_input_tokens: (current.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) } : {}),
      ...(current.cache_write_input_tokens !== undefined || usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (current.cache_write_input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0) } : {}),
      ...(current.last_cache_hit_rate !== undefined ? { last_cache_hit_rate: current.last_cache_hit_rate } : {}),
      ...(current.low_cache_streak !== undefined ? { low_cache_streak: current.low_cache_streak } : {}),
      ...(usage.context_tokens !== undefined ? { context_tokens: usage.context_tokens } : current.context_tokens !== undefined ? { context_tokens: current.context_tokens } : {}),
      ...(usage.context_window !== undefined ? { context_window: usage.context_window } : current.context_window !== undefined ? { context_window: current.context_window } : {}),
      updated_at: new Date().toISOString(),
    };
    thread.collab_summary = buildCollabSummary(run);
    this.options.db.put("thread", thread.id, thread);
    this.options.db.append("thread.usage", { thread_id: thread.id, usage: thread.usage, collab_run_id: run.id });
  }

  private upsertTool(run: CollabRunRecord, role: CollabRoleId, session: RoleSession, taskId: string | undefined, itemKey: string, event: { type: string; name?: string; input?: unknown; output?: unknown }, state: "running" | "completed"): void {
    const base = this.badge(run, role, session.worker, taskId);
    const existing = this.options.db.getThreadItemByKey(run.thread_id, itemKey);
    const name = event.name ?? String(existing?.data.name ?? "tool");
    this.options.db.upsertThreadItemWithEvent(run.thread_id, itemKey, "tool", {
      ...(existing?.data ?? {}),
      name,
      tool: name,
      state,
      status: state === "running" ? "running" : "done",
      summary: name,
      ...(state === "running" ? { input_preview: previewJson(event.input) } : { output_preview: previewJson(event.output) }),
      ...base,
    });
  }

  private appendAssistant(run: CollabRunRecord, data: Record<string, unknown> & { role: CollabRoleId; text: string }): ThreadItemRecord {
    const profile = run.config_snapshot.roles[data.role];
    return this.options.db.appendThreadItemWithEvent(run.thread_id, "assistant", {
      completed: true,
      ...data,
      ...this.badge(run, data.role, undefined, typeof data.task_id === "string" ? data.task_id : undefined, profile.engine, profile.model),
    });
  }

  private appendNotice(run: CollabRunRecord, message: string, kind = "collab_notice"): ThreadItemRecord {
    return this.options.db.appendThreadItemWithEvent(run.thread_id, "notice", { kind, run_id: run.id, collab_run_id: run.id, message });
  }

  private badge(run: CollabRunRecord, role: CollabRoleId, worker?: WorkerRecord, taskId?: string, engineOverride?: string, modelOverride?: string): Record<string, unknown> {
    const profile = run.config_snapshot.roles[role];
    const engine = engineOverride ?? worker?.engine ?? profile.engine;
    const model = modelOverride ?? worker?.model ?? profile.model;
    return {
      run_id: run.id,
      role,
      role_label: COLLAB_ROLE_LABELS[role],
      engine,
      ...(model ? { model } : {}),
      ...(taskId ? { task_id: taskId } : {}),
      collab: { run_id: run.id, role, role_label: COLLAB_ROLE_LABELS[role], engine, ...(model ? { model } : {}), ...(taskId ? { task_id: taskId } : {}) },
    };
  }

  private persistRun(run: CollabRunRecord): void {
    run.updated_at = new Date().toISOString();
    this.options.db.put("collab_run", run.id, run);
    const thread = this.options.db.get<ThreadRecord>("thread", run.thread_id);
    if (thread) {
      thread.collab_summary = buildCollabSummary(run);
      thread.updated_at = run.updated_at;
      this.options.db.put("thread", thread.id, thread);
    }
    this.options.db.append("collab.updated", { run_id: run.id, thread_id: run.thread_id, phase: run.phase });
  }

  private finishThread(run: CollabRunRecord, status: ThreadRecord["status"]): void {
    const thread = this.requireThread(run.thread_id);
    thread.status = status;
    thread.needs_context_handoff = true;
    thread.collab_summary = buildCollabSummary(run);
    thread.updated_at = new Date().toISOString();
    this.options.db.put("thread", thread.id, thread);
  }

  private finalizeCancelled(active: ActiveRun, reason: "manual" | "shutdown"): void {
    const run = active.run;
    if (isTerminal(run.phase)) return;
    const now = new Date().toISOString();
    run.phase = "CANCELLED";
    run.recoverable = reason === "shutdown";
    run.interrupted_reason = reason === "shutdown" ? "daemon_restart" : undefined;
    run.finished_at = now;
    run.active_role = undefined;
    run.active_worker_id = undefined;
    for (const task of run.tasks) if (task.status === "EXECUTING" || task.status === "REVIEWING") task.status = "PENDING";
    this.finishThread(run, "IDLE");
    this.persistRun(run);
    this.appendNotice(run, reason === "manual"
      ? "Ensemble 已手动停止，已保留工作区改动与已完成产出，可切回「编码」继续接管。"
      : "守护进程停止，Ensemble 运行已安全中断，可在重启后恢复。", reason === "manual" ? "collab_stopped" : "collab_interrupted");
    this.options.db.append("collab.cancelled", { run_id: run.id, thread_id: run.thread_id, reason });
    this.options.db.append("thread.idle", { thread_id: run.thread_id });
  }

  private finalizeError(run: CollabRunRecord, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    run.phase = "ERROR";
    run.error = message;
    run.finished_at = new Date().toISOString();
    run.active_role = undefined;
    run.active_worker_id = undefined;
    const thread = this.requireThread(run.thread_id);
    thread.status = "ERROR";
    thread.error = message;
    thread.needs_context_handoff = true;
    thread.collab_summary = buildCollabSummary(run);
    thread.updated_at = new Date().toISOString();
    this.options.db.put("thread", thread.id, thread);
    this.persistRun(run);
    this.appendNotice(run, message, "error");
    this.options.db.append("collab.error", { run_id: run.id, thread_id: run.thread_id, error: message });
    this.options.db.append("thread.failed", { thread_id: run.thread_id, error: message });
    this.options.log.error("collab.error", { run_id: run.id, thread_id: run.thread_id, error: message });
  }

  private resolveImage(image: ImageAttachment): ResolvedImageAttachment {
    return { ...image, local_path: this.options.artifacts.pathFor(image.uri) };
  }

  private requireThread(threadId: string): ThreadRecord {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) throw new Error(`Thread not found: ${threadId}`);
    return thread;
  }

  private markWorker(worker: WorkerRecord, status: WorkerRecord["status"]): void {
    worker.status = status;
    this.options.db.put("worker", worker.id, worker);
  }

  private clearCurrent(active: ActiveRun, session: RoleSession): void {
    if (active.currentHandle?.sessionId === session.handle.sessionId) active.currentHandle = undefined;
    if (active.currentWorkerId === session.worker.id) active.currentWorkerId = undefined;
    if (active.currentAdapter === session.adapter) active.currentAdapter = undefined;
  }

  private throwIfCancelled(active: ActiveRun): void {
    if (active.cancelled || this.stopping) throw new CollabCancelled();
  }
}




