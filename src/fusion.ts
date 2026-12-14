import { randomUUID } from "node:crypto";
import type { ApprovalManager } from "./approvals.js";
import type { ArtifactStore } from "./artifacts.js";
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots } from "./collab-snapshot.js";
import type { Database } from "./db.js";
import {
  fusionDelegationInputSchema, mergeFusionConfig, sidekickProfileSignature, validateFusionConfig,
  type FusionConfigStore,
} from "./fusion-config.js";
import { buildFusionSidekickSystemPrompt, formatSidekickBriefPrompt } from "./fusion-prompts.js";
import { DEFAULT_IDLE_SUSPEND_MS } from "./thread-utils.js";
import { errorMessage, type Logger } from "./log.js";
import type { RuntimePaths } from "./paths.js";
import type { ProviderStore } from "./providers.js";
import { buildRoutedSessionSpec } from "./session-routing.js";
import { extractToolCompleteMeta, extractToolStartMeta } from "./tool-meta.js";
import { previewJson } from "./thread-utils.js";
import type {
  DiscoverySnapshot, EngineAdapter, EngineEvent, FusionActorUsage, FusionConfig, FusionDelegationInput,
  FusionDelegationMode, FusionDelegationResult, FusionDelegationStep, FusionUsage, ProjectConfig,
  SessionHandle, ThreadPermissionMode, ThreadRecord, Usage, WorkerRecord,
} from "./types.js";

const MAX_SUMMARY_CHARS = 3500;
const MAX_INLINE_DIFF_CHARS = 4000;

export interface FusionManagerOptions {
  paths: RuntimePaths;
  db: Database;
  log: Logger;
  config: ProjectConfig;
  adapters: Map<string, EngineAdapter>;
  artifacts: ArtifactStore;
  approvals: ApprovalManager;
  fusionConfig: FusionConfigStore;
  providers?: ProviderStore;
  getDiscovery?: () => DiscoverySnapshot | undefined;
  onWorkspaceChanged?: (threadId: string) => void;
  delegateToAssistant?: (threadId: string, input: FusionDelegationInput, hooks: { timeoutMs: number; onProgress?: (message: string) => void }) => Promise<FusionDelegationResult>;
}

interface ActiveTurn {
  delegationId: string;
  itemKey: string;
  mode: FusionDelegationMode;
  brief: string;
  startedAt: number;
  pausedMs: number;
  pauseStartedAt?: number;
  pendingApprovals: number;
  text: string;
  usage: { input_tokens: number; output_tokens: number; cached_input_tokens?: number; cache_write_input_tokens?: number; cost_usd: number };
  steps: FusionDelegationStep[];
  openToolsById: Map<string, number>;
  openToolsByName: Map<string, number[]>;
  toolStartTimes: Map<string, number>;
  toolSeq: number;
  cancelled: boolean;
  timedOut: boolean;
  onProgress?: (message: string) => void;
  resolve: (outcome: { outcome: "done" | "blocked" | "needs_input" | "interrupted" } | { failed: string }) => void;
}

interface ActiveSidekickSession {
  threadId: string;
  worker: WorkerRecord;
  adapter: EngineAdapter;
  handle: SessionHandle;
  signature: string;
  engineRef?: string;
  lastContextTokens?: number;
  contextWindow?: number;
  closed: boolean;
  lastActivityAt: number;
  currentTurn?: ActiveTurn;
  consumer: Promise<void>;
}

export class FusionManager {
  private readonly sessions = new Map<string, ActiveSidekickSession>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly workerToThread = new Map<string, string>();
  private stopping = false;

  constructor(private readonly options: FusionManagerOptions) {}

  resolveConfigForThread(thread: ThreadRecord): FusionConfig {
    const discovery = this.options.getDiscovery?.();
    const defaultEngine = (Object.values(this.options.config.pipeline.roles)[0]?.engine ?? "codex") as WorkerRecord["engine"];
    const base = this.options.fusionConfig.get({ defaultEngine, ...(discovery ? { discovery } : {}) });
    return mergeFusionConfig(base, thread.fusion_overrides);
  }

  threadIdForWorker(workerId: string): string | undefined {
    const cached = this.workerToThread.get(workerId);
    if (cached) return cached;
    const worker = this.options.db.get<WorkerRecord>("worker", workerId);
    return worker?.run_id.startsWith("fusion:") ? worker.run_id.slice(7) : undefined;
  }

  isDelegating(threadId: string): boolean {
    return Boolean(this.sessions.get(threadId)?.currentTurn);
  }

  syncPermissionMode(threadId: string, mode: ThreadPermissionMode): void {
    const workerId = this.options.db.get<ThreadRecord>("thread", threadId)?.fusion_sidekick_worker_id ?? `fsk-${threadId}`;
    const worker = this.options.db.get<WorkerRecord>("worker", workerId);
    if (worker) {
      worker.permission_mode = mode;
      this.options.db.put("worker", worker.id, worker);
    }
    const session = this.sessions.get(threadId);
    if (session) session.worker.permission_mode = mode;
    if (mode === "auto") this.options.approvals.reevaluatePendingForWorker(workerId);
  }

  recover(): void {
    for (const thread of this.options.db.list<ThreadRecord>("thread")) {
      const items = this.options.db.listThreadItems(thread.id);
      for (const item of items) {
        if (item.kind !== "notice" || item.data.kind !== "fusion_delegation" || item.data.status !== "running" || !item.item_key) continue;
        this.options.db.upsertThreadItemWithEvent(thread.id, item.item_key, "notice", {
          ...item.data,
          status: "interrupted",
          error: "守护进程已重启，本次副手委派已中断。",
        }, { worker_id: thread.worker_id });
      }
    }
  }

  async delegate(
    threadId: string,
    rawInput: FusionDelegationInput,
    hooks?: { onProgress?: (message: string) => void },
  ): Promise<FusionDelegationResult> {
    const input = fusionDelegationInputSchema.parse(rawInput) as FusionDelegationInput;
    if (input.assistant_id && !this.options.delegateToAssistant) throw new Error("助手委派服务不可用");
    const run = input.assistant_id
      ? () => this.options.delegateToAssistant!(threadId, input, { timeoutMs: this.resolveConfigForThread(this.requireThread(threadId)).max_delegation_minutes * 60_000, ...(hooks?.onProgress ? { onProgress: hooks.onProgress } : {}) })
      : () => this.runDelegation(threadId, input, hooks);
    const prev = this.chains.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(run);
    this.chains.set(threadId, next);
    try {
      return await next;
    } finally {
      if (this.chains.get(threadId) === next) this.chains.delete(threadId);
    }
  }

  async interrupt(threadId: string): Promise<void> {
    const session = this.sessions.get(threadId);
    if (!session) return;
    this.options.approvals.cancelPendingForWorker(session.worker.id, "会话已停止");
    const turn = session.currentTurn;
    if (turn) {
      turn.cancelled = true;
      await session.adapter.interrupt(session.handle).catch(() => undefined);
    }
  }

  async reapIdleSessions(now = Date.now(), idleMs = DEFAULT_IDLE_SUSPEND_MS): Promise<number> {
    let count = 0;
    for (const [threadId, session] of [...this.sessions]) {
      if (session.currentTurn || now - session.lastActivityAt < idleMs) continue;
      count += 1;
      await this.closeSession(threadId, false);
      this.options.log.info("fusion.sidekick.suspended", { thread_id: threadId, engine: session.adapter.engine, idle_ms: now - session.lastActivityAt });
    }
    return count;
  }

  async closeSession(threadId: string, clearRef = false): Promise<void> {
    const session = this.sessions.get(threadId);
    if (session) {
      this.sessions.delete(threadId);
      session.closed = true;
      this.options.approvals.cancelPendingForWorker(session.worker.id, "副手会话已关闭");
      if (session.currentTurn) {
        session.currentTurn.cancelled = true;
        session.currentTurn.resolve({ outcome: "interrupted" });
        session.currentTurn = undefined;
      }
      await session.adapter.close(session.handle).catch(() => undefined);
      await session.consumer.catch(() => undefined);
    }
    if (clearRef) {
      const thread = this.options.db.get<ThreadRecord>("thread", threadId);
      if (thread?.fusion_sidekick_session_ref) {
        thread.fusion_sidekick_session_ref = undefined;
        thread.updated_at = new Date().toISOString();
        this.options.db.put("thread", thread.id, thread);
      }
    }
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    const ids = [...this.sessions.keys()];
    await Promise.allSettled(ids.map((id) => this.closeSession(id, false)));
  }

  private async runDelegation(
    threadId: string,
    input: FusionDelegationInput,
    hooks?: { onProgress?: (message: string) => void },
  ): Promise<FusionDelegationResult> {
    const thread = this.requireThread(threadId);
    if (thread.status === "ARCHIVED") throw new Error(`Thread is archived: ${threadId}`);
    if (this.stopping) throw new Error("守护进程正在停止，无法派发副手任务");
    const config = this.resolveConfigForThread(thread);
    const discovery = this.options.getDiscovery?.();
    validateFusionConfig(config, {
      adapters: this.options.adapters,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      ...(discovery ? { discovery } : {}),
    });

    const mode: FusionDelegationMode = input.mode ?? "execute";
    const delegationId = `fd-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const itemKey = `fusion:${delegationId}`;
    const signature = sidekickProfileSignature(config.sidekick, config.sidekick_tier);
    const { session, reused } = await this.ensureSession(thread, config, signature, Boolean(input.reset_context));

    const beforeSnapshot = await captureWorkspaceSnapshot(thread.cwd, this.options.paths.runtime);
    const startedAt = Date.now();
    let resolveTurn!: ActiveTurn["resolve"];
    const turnDone = new Promise<Parameters<ActiveTurn["resolve"]>[0]>((resolve) => { resolveTurn = resolve; });
    const turn: ActiveTurn = {
      delegationId, itemKey, mode, brief: input.brief, startedAt, pausedMs: 0, pendingApprovals: 0,
      text: "", usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 }, steps: [],
      openToolsById: new Map(), openToolsByName: new Map(), toolStartTimes: new Map(), toolSeq: 0,
      cancelled: false, timedOut: false, ...(hooks?.onProgress ? { onProgress: hooks.onProgress } : {}),
      resolve: resolveTurn,
    };
    session.lastActivityAt = Date.now();
    session.currentTurn = turn;
    this.markWorker(session.worker, "RUNNING");
    this.upsertCard(thread, session, turn, { status: "running", reused });
    this.options.log.info("fusion.delegate.started", {
      thread_id: threadId, delegation_id: delegationId, mode, reused,
      sidekick_engine: config.sidekick.engine, sidekick_model: config.sidekick.model,
    });

    const timeoutMs = config.max_delegation_minutes * 60_000;
    const timer = setTimeout(() => {
      if (session.currentTurn !== turn) return;
      turn.timedOut = true;
      turn.cancelled = true;
      this.options.approvals.cancelPendingForWorker(session.worker.id, "副手委派超时");
      void session.adapter.interrupt(session.handle).catch(() => undefined);
    }, timeoutMs);
    timer.unref();

    try {
      await session.adapter.sendTurn(session.handle, {
        text: formatSidekickBriefPrompt(input),
        messageId: `${delegationId}:turn`,
      });
      const finished = await turnDone;
      clearTimeout(timer);
      for (const step of turn.steps) {
        if (step.status === "running") step.status = turn.cancelled ? "interrupted" : "done";
      }
      const durationMs = Math.max(1, Date.now() - turn.startedAt - turn.pausedMs);
      this.recordSidekickTurn(threadId, durationMs);
      this.markWorker(session.worker, "failed" in finished ? "ERROR" : "IDLE");

      const afterSnapshot = await captureWorkspaceSnapshot(thread.cwd, this.options.paths.runtime);
      const diff = await diffWorkspaceSnapshots(thread.cwd, this.options.paths.runtime, beforeSnapshot, afterSnapshot);
      const changedFiles = diff.changedFiles.map((file) => ({ status: file.status, path: file.path }));
      if (changedFiles.length > 0) this.options.onWorkspaceChanged?.(threadId);

      let diffArtifactUri: string | undefined;
      let inlineDiff: string | undefined;
      if (diff.diffText.trim()) {
        const artifact = this.options.artifacts.put("fusion_diff", diff.diffText, `fusion:${threadId}:${delegationId}`);
        diffArtifactUri = artifact.uri;
        if (diff.diffText.length <= MAX_INLINE_DIFF_CHARS) inlineDiff = diff.diffText;
      }

      const rawSummary = turn.text.trim() || ("failed" in finished ? finished.failed : "Sidekick 已完成委派任务。");
      let summary = rawSummary;
      let summaryArtifactUri: string | undefined;
      if (rawSummary.length > MAX_SUMMARY_CHARS) {
        summaryArtifactUri = this.options.artifacts.put("fusion_summary", rawSummary, `fusion:${threadId}:${delegationId}`).uri;
        summary = `${rawSummary.slice(0, MAX_SUMMARY_CHARS)}\n\n…（完整摘要已截断，请通过 artifact_get 读取 ${summaryArtifactUri}）`;
      }

      let status: FusionDelegationResult["status"] = "done";
      let errorText: string | undefined;
      if (turn.timedOut) {
        status = "error";
        errorText = `副手委派超过 ${config.max_delegation_minutes} 分钟上限已自动中断`;
      } else if (turn.cancelled || ("outcome" in finished && finished.outcome === "interrupted")) {
        status = "interrupted";
        errorText = "副手委派已中断";
      } else if ("failed" in finished) {
        status = "error";
        errorText = finished.failed;
      } else if (finished.outcome === "blocked" || finished.outcome === "needs_input") {
        status = "blocked";
      } else if (mode === "explore" && changedFiles.length > 0) {
        const files = changedFiles.map((file) => file.path).join(", ");
        this.options.log.error("fusion.readonly.violation", { thread_id: threadId, delegation_id: delegationId, files: changedFiles.map((f) => f.path) });
        status = "error";
        errorText = `只读探索委派违规修改了工作区文件：${files}`;
      }

      const result: FusionDelegationResult = {
        delegation_id: delegationId,
        status,
        mode,
        summary,
        ...(summaryArtifactUri ? { summary_artifact_uri: summaryArtifactUri } : {}),
        diff_summary: diff.summary,
        changed_files: changedFiles.length > 30 ? changedFiles.slice(0, 30) : changedFiles,
        ...(changedFiles.length > 30 ? { changed_files_total: changedFiles.length, changed_files_truncated: true } : {}),
        ...(session.lastContextTokens !== undefined && session.contextWindow && session.contextWindow > 0 && session.lastContextTokens / session.contextWindow >= 0.75 ? { context_pressure: "high" as const } : {}),
        ...(inlineDiff ? { inline_diff: inlineDiff } : {}),
        ...(diffArtifactUri ? { diff_artifact_uri: diffArtifactUri } : {}),
        ...(errorText ? { error: errorText } : {}),
        usage: { ...turn.usage, duration_ms: durationMs },
        sidekick_engine: config.sidekick.engine,
        ...(config.sidekick.model ? { sidekick_model: config.sidekick.model } : {}),
        reused_session: reused,
      };
      this.upsertCard(this.requireThread(threadId), session, turn, { status, reused, result, durationMs });
      if (session.currentTurn === turn) session.currentTurn = undefined;
      session.lastActivityAt = Date.now();
      this.options.log.info("fusion.delegate.completed", {
        thread_id: threadId, delegation_id: delegationId, status, mode, reused,
        changed_files: changedFiles.length, duration_ms: durationMs,
        input_tokens: turn.usage.input_tokens, output_tokens: turn.usage.output_tokens, cost_usd: turn.usage.cost_usd,
      });
      return result;
    } catch (error) {
      clearTimeout(timer);
      if (session.currentTurn === turn) session.currentTurn = undefined;
      this.markWorker(session.worker, "ERROR");
      const message = errorMessage(error);
      this.upsertCard(this.requireThread(threadId), session, turn, {
        status: "error", reused, error: message, durationMs: Math.max(1, Date.now() - turn.startedAt - turn.pausedMs),
      });
      this.options.log.error("fusion.delegate.failed", { thread_id: threadId, delegation_id: delegationId, error: message });
      await this.closeSession(threadId, false);
      throw error;
    }
  }

  private async ensureSession(
    thread: ThreadRecord,
    config: FusionConfig,
    signature: string,
    resetContext: boolean,
  ): Promise<{ session: ActiveSidekickSession; reused: boolean }> {
    const existing = this.sessions.get(thread.id);
    if (existing && !existing.closed && !resetContext && existing.signature === signature) {
      existing.worker.permission_mode = thread.permission_mode ?? "ask";
      this.options.db.put("worker", existing.worker.id, existing.worker);
      return { session: existing, reused: true };
    }
    if (existing) await this.closeSession(thread.id, resetContext || existing.signature !== signature);
    else if (resetContext && thread.fusion_sidekick_session_ref) {
      thread.fusion_sidekick_session_ref = undefined;
      this.options.db.put("thread", thread.id, thread);
    }

    const latest = this.requireThread(thread.id);
    const adapter = this.options.adapters.get(config.sidekick.engine);
    if (!adapter) throw new Error(`副手引擎不可用：${config.sidekick.engine}`);
    const workerId = latest.fusion_sidekick_worker_id ?? `fsk-${latest.id}`;
    const worker: WorkerRecord = {
      id: workerId,
      run_id: `fusion:${latest.id}`,
      role: "fusion:sidekick",
      engine: config.sidekick.engine,
      ...(config.sidekick.model ? { model: config.sidekick.model } : {}),
      status: "IDLE",
      worktree: latest.cwd,
      sandbox: "L1",
      read_only: false,
      permission_mode: latest.permission_mode ?? "ask",
      compacted_count: 0,
      leases: {},
    };
    this.options.db.put("worker", worker.id, worker);
    this.workerToThread.set(worker.id, latest.id);
    if (latest.fusion_sidekick_worker_id !== worker.id) {
      latest.fusion_sidekick_worker_id = worker.id;
      this.options.db.put("thread", latest.id, latest);
    }

    const resumeRef = !resetContext ? latest.fusion_sidekick_session_ref : undefined;
    const routed = buildRoutedSessionSpec({
      runtime: this.options.paths.runtime,
      projectRoot: latest.project_root || latest.cwd,
      cwd: latest.cwd,
      taskId: latest.id,
      sessionId: `${worker.id}-${randomUUID().slice(0, 6)}`,
      workerId: worker.id,
      role: "fusion:sidekick",
      engine: config.sidekick.engine,
      providerSource: config.sidekick.provider_source,
      ...(config.sidekick.provider_id ? { providerId: config.sidekick.provider_id } : {}),
      ...(config.sidekick.magpie_base_url ? { magpieBaseUrl: config.sidekick.magpie_base_url } : {}),
      ...(config.sidekick.model ? { model: config.sidekick.model } : {}),
      ...(config.sidekick.effort ? { effort: config.sidekick.effort } : {}),
      access: "write",
      sandbox: "L1",
      systemPrompt: buildFusionSidekickSystemPrompt(latest.cwd, config.sidekick_tier, config.sidekick.instructions),
      ...(resumeRef ? { engineSessionRef: resumeRef } : {}),
      environment: this.options.config.environment,
      worker,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      ...(this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === config.sidekick.model) ? { discoveredModel: this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === config.sidekick.model)! } : {}),
    });

    let handle: SessionHandle;
    let reused = false;
    if (resumeRef) {
      try {
        handle = await adapter.resume(resumeRef, routed.spec);
        reused = true;
      } catch (error) {
        this.options.log.warn("fusion.sidekick.resume_failed", { thread_id: latest.id, error: errorMessage(error) });
        handle = await adapter.open({ ...routed.spec, engineSessionRef: undefined });
      }
    } else {
      handle = await adapter.open(routed.spec);
    }

    const session: ActiveSidekickSession = {
      threadId: latest.id, worker, adapter, handle, signature,
      ...(resumeRef ? { engineRef: resumeRef } : {}),
      closed: false, lastActivityAt: Date.now(),
      consumer: Promise.resolve(),
    };
    session.consumer = this.consumeEvents(session);
    this.sessions.set(latest.id, session);
    return { session, reused };
  }

  private async consumeEvents(session: ActiveSidekickSession): Promise<void> {
    try {
      for await (const event of session.adapter.events(session.handle)) {
        if (session.closed) break;
        this.handleEvent(session, event);
      }
    } catch (error) {
      if (!session.closed) {
        this.options.log.error("fusion.sidekick.stream_failed", { thread_id: session.threadId, error: errorMessage(error) });
        session.currentTurn?.resolve({ failed: errorMessage(error) });
      }
    } finally {
      if (!session.closed && session.currentTurn) {
        session.currentTurn.resolve({ failed: "副手会话在回合完成前意外关闭" });
      }
      if (this.sessions.get(session.threadId) === session) this.sessions.delete(session.threadId);
    }
  }

  private handleEvent(session: ActiveSidekickSession, event: EngineEvent): void {
    const turn = session.currentTurn;
    if (event.type === "session.opened") {
      session.engineRef = event.ref;
      const thread = this.options.db.get<ThreadRecord>("thread", session.threadId);
      if (thread && thread.fusion_sidekick_session_ref !== event.ref) {
        thread.fusion_sidekick_session_ref = event.ref;
        thread.updated_at = new Date().toISOString();
        this.options.db.put("thread", thread.id, thread);
      }
      return;
    }
    if (!turn) return;
    const thread = this.options.db.get<ThreadRecord>("thread", session.threadId);
    if (!thread) return;

    if (event.type === "message.delta") {
      turn.text += event.text;
      return;
    }
    if (event.type === "message.completed") {
      if (event.text.trim()) turn.text = event.text;
      return;
    }
    if (event.type === "tool.started") {
      const meta = extractToolStartMeta(event.name, event.input, thread.cwd);
      const key = event.toolCallId ?? `step-${++turn.toolSeq}`;
      const step: FusionDelegationStep = {
        key,
        name: event.name,
        summary: String(meta.summary ?? event.name),
        status: "running",
        ...(typeof meta.category === "string" ? { category: meta.category } : {}),
      };
      const index = turn.steps.push(step) - 1;
      turn.toolStartTimes.set(key, Date.now());
      if (event.toolCallId) turn.openToolsById.set(event.toolCallId, index);
      const bucket = turn.openToolsByName.get(event.name) ?? [];
      bucket.push(index);
      turn.openToolsByName.set(event.name, bucket);
      this.upsertCard(thread, session, turn, { status: "running", reused: false });
      turn.onProgress?.(`Sidekick: ${step.summary}`);
      return;
    }
    if (event.type === "tool.completed") {
      let index: number | undefined;
      if (event.toolCallId) {
        index = turn.openToolsById.get(event.toolCallId);
        if (index !== undefined) turn.openToolsById.delete(event.toolCallId);
      }
      if (index === undefined) index = turn.openToolsByName.get(event.name)?.shift();
      const existing = index !== undefined ? turn.steps[index] : undefined;
      if (existing) {
        const started = turn.toolStartTimes.get(existing.key);
        const duration = started !== undefined ? Math.max(0, Date.now() - started) : undefined;
        const completeMeta = extractToolCompleteMeta(existing.name, event.output, { name: existing.name, summary: existing.summary }, thread.cwd, duration);
        existing.status = "done";
        if (typeof completeMeta.summary === "string" && completeMeta.summary.trim()) existing.summary = completeMeta.summary;
        if (duration !== undefined) existing.duration_ms = duration;
        turn.toolStartTimes.delete(existing.key);
      } else {
        turn.steps.push({ key: `step-${++turn.toolSeq}`, name: event.name, summary: previewJson(event.output).slice(0, 120) || event.name, status: "done" });
      }
      this.upsertCard(thread, session, turn, { status: "running", reused: false });
      this.options.onWorkspaceChanged?.(session.threadId);
      return;
    }
    if (event.type === "approval.requested" || event.type === "question.asked") {
      void this.handleApproval(session, turn, event).catch((error) => {
        this.options.log.error("fusion.sidekick.approval_failed", { thread_id: session.threadId, error: errorMessage(error) });
      });
      return;
    }
    if (event.type === "usage.reported") {
      if (event.usage.context_tokens !== undefined) session.lastContextTokens = event.usage.context_tokens;
      if (event.usage.context_window !== undefined) session.contextWindow = event.usage.context_window;
      this.accumulateUsage(session.threadId, turn, event.usage);
      return;
    }
    if (event.type === "turn.failed") {
      turn.resolve({ failed: `${event.kind}: ${event.message}` });
      return;
    }
    if (event.type === "turn.completed") {
      turn.resolve({ outcome: event.outcome });
    }
  }

  private async handleApproval(
    session: ActiveSidekickSession,
    turn: ActiveTurn,
    event: Extract<EngineEvent, { type: "approval.requested" | "question.asked" }>,
  ): Promise<void> {
    turn.pendingApprovals++;
    if (turn.pendingApprovals === 1) turn.pauseStartedAt = Date.now();
    const waitingStatus = event.type === "question.asked" ? "WAITING_INPUT" as const : "WAITING_APPROVAL" as const;
    const thread = this.options.db.get<ThreadRecord>("thread", session.threadId);
    if (thread) {
      thread.status = waitingStatus;
      thread.updated_at = new Date().toISOString();
      this.options.db.commit("thread", thread.id, thread, "thread.waiting", { thread_id: thread.id, request_id: event.requestId, fusion_actor: "sidekick" }, { worker_id: session.worker.id });
    }
    try {
      const detail = typeof event.detail === "object" && event.detail !== null
        ? { ...(event.detail as Record<string, unknown>), fusion_actor: "sidekick" }
        : event.detail;
      const decision = await this.options.approvals.request(session.worker.id, {
        requestId: event.requestId,
        kind: event.type === "question.asked" ? "question" : "permission",
        detail,
      });
      await session.adapter.respond(session.handle, event.requestId, decision);
    } finally {
      turn.pendingApprovals--;
      if (turn.pendingApprovals === 0 && turn.pauseStartedAt !== undefined) {
        turn.pausedMs += Date.now() - turn.pauseStartedAt;
        turn.pauseStartedAt = undefined;
      }
      const latest = this.options.db.get<ThreadRecord>("thread", session.threadId);
      if (latest && turn.pendingApprovals === 0 && latest.status === waitingStatus) {
        latest.status = "RUNNING";
        latest.updated_at = new Date().toISOString();
        this.options.db.commit("thread", latest.id, latest, "thread.resumed", { thread_id: latest.id, request_id: event.requestId, fusion_actor: "sidekick" }, { worker_id: session.worker.id });
      }
    }
  }

  private accumulateUsage(threadId: string, turn: ActiveTurn, usage: Usage): void {
    turn.usage.input_tokens += usage.input_tokens;
    turn.usage.output_tokens += usage.output_tokens;
    turn.usage.cost_usd += usage.cost_usd ?? 0;
    if (usage.cached_input_tokens !== undefined) turn.usage.cached_input_tokens = (turn.usage.cached_input_tokens ?? 0) + usage.cached_input_tokens;
    if (usage.cache_write_input_tokens !== undefined) turn.usage.cache_write_input_tokens = (turn.usage.cache_write_input_tokens ?? 0) + usage.cache_write_input_tokens;
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) return;
    const now = new Date().toISOString();
    const prev = thread.usage;
    thread.usage = {
      input_tokens: (prev?.input_tokens ?? 0) + usage.input_tokens,
      output_tokens: (prev?.output_tokens ?? 0) + usage.output_tokens,
      cost_usd: (prev?.cost_usd ?? 0) + (usage.cost_usd ?? 0),
      ...(prev?.cached_input_tokens !== undefined || usage.cached_input_tokens !== undefined ? { cached_input_tokens: (prev?.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) } : {}),
      ...(prev?.cache_write_input_tokens !== undefined || usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (prev?.cache_write_input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0) } : {}),
      ...(prev?.last_cache_hit_rate !== undefined ? { last_cache_hit_rate: prev.last_cache_hit_rate } : {}),
      ...(prev?.low_cache_streak !== undefined ? { low_cache_streak: prev.low_cache_streak } : {}),
      ...(prev?.context_tokens !== undefined ? { context_tokens: prev.context_tokens } : {}),
      ...(prev?.context_window !== undefined ? { context_window: prev.context_window } : {}),
      updated_at: now,
    };
    const fusionUsage = ensureFusionUsage(thread.fusion_usage);
    fusionUsage.sidekick.input_tokens += usage.input_tokens;
    fusionUsage.sidekick.output_tokens += usage.output_tokens;
    fusionUsage.sidekick.cost_usd += usage.cost_usd ?? 0;
    if (usage.cached_input_tokens !== undefined) fusionUsage.sidekick.cached_input_tokens = (fusionUsage.sidekick.cached_input_tokens ?? 0) + usage.cached_input_tokens;
    if (usage.cache_write_input_tokens !== undefined) fusionUsage.sidekick.cache_write_input_tokens = (fusionUsage.sidekick.cache_write_input_tokens ?? 0) + usage.cache_write_input_tokens;
    thread.fusion_usage = fusionUsage;
    thread.updated_at = now;
    this.options.db.commit("thread", thread.id, thread, "thread.usage", { thread_id: thread.id, usage: thread.usage, fusion_usage: thread.fusion_usage }, { worker_id: thread.worker_id });
  }

  private recordSidekickTurn(threadId: string, durationMs: number): void {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) return;
    const fusionUsage = ensureFusionUsage(thread.fusion_usage);
    fusionUsage.sidekick.turns += 1;
    fusionUsage.sidekick.duration_ms += durationMs;
    thread.fusion_usage = fusionUsage;
    thread.updated_at = new Date().toISOString();
    this.options.db.put("thread", thread.id, thread);
  }

  private upsertCard(
    thread: ThreadRecord,
    session: ActiveSidekickSession,
    turn: ActiveTurn,
    opts: { status: "running" | "done" | "blocked" | "interrupted" | "error"; reused?: boolean; result?: FusionDelegationResult; durationMs?: number; error?: string },
  ): void {
    const existing = this.options.db.listThreadItems(thread.id).find((row) => row.item_key === turn.itemKey);
    const reused = existing?.data.reused_session !== undefined ? Boolean(existing.data.reused_session) : Boolean(opts.reused);
    const briefLine = turn.brief.replace(/\s+/g, " ").trim().slice(0, 140);
    this.options.db.upsertThreadItemWithEvent(thread.id, turn.itemKey, "notice", {
      kind: "fusion_delegation",
      delegation_id: turn.delegationId,
      message: `副手委派（${turn.mode}）：${briefLine}`,
      brief: turn.brief,
      mode: turn.mode,
      status: opts.status,
      reused_session: reused,
      sidekick_engine: session.worker.engine,
      ...(session.worker.model ? { sidekick_model: session.worker.model } : {}),
      steps: turn.steps.slice(-40),
      started_at: new Date(turn.startedAt).toISOString(),
      ...(opts.durationMs !== undefined ? { duration_ms: opts.durationMs } : {}),
      ...(opts.result ? {
        summary: opts.result.summary,
        diff_summary: opts.result.diff_summary,
        changed_files: opts.result.changed_files,
        ...(opts.result.diff_artifact_uri ? { diff_artifact_uri: opts.result.diff_artifact_uri } : {}),
        ...(opts.result.summary_artifact_uri ? { summary_artifact_uri: opts.result.summary_artifact_uri } : {}),
        usage: opts.result.usage,
      } : {}),
      ...(opts.error ?? opts.result?.error ? { error: opts.error ?? opts.result?.error } : {}),
    }, { worker_id: thread.worker_id });
  }

  private markWorker(worker: WorkerRecord, status: WorkerRecord["status"]): void {
    worker.status = status;
    this.options.db.put("worker", worker.id, worker);
  }

  private requireThread(id: string): ThreadRecord {
    const thread = this.options.db.get<ThreadRecord>("thread", id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    return thread;
  }
}

export function emptyFusionActorUsage(): FusionActorUsage {
  return { input_tokens: 0, output_tokens: 0, cost_usd: 0, duration_ms: 0, turns: 0 };
}

export function ensureFusionUsage(current?: FusionUsage): FusionUsage {
  return {
    lead: current?.lead ? { ...current.lead } : emptyFusionActorUsage(),
    sidekick: current?.sidekick ? { ...current.sidekick } : emptyFusionActorUsage(),
  };
}
