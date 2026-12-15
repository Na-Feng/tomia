import { randomUUID } from "node:crypto";
import type { ApprovalManager } from "./approvals.js";
import type { ArtifactStore } from "./artifacts.js";
import type { AssistantStore } from "./assistants.js";
import { formatSidekickBriefPrompt } from "./fusion-prompts.js";
import { buildAssistantRunPrompt, buildAssistantSystemPrompt, buildContextDigest, buildRelaySummary } from "./assistant-prompts.js";
import { budgetExceeded } from "./budget.js";
import { captureWorkspaceSnapshot, diffWorkspaceSnapshots, type SnapshotDiff } from "./collab-snapshot.js";
import type { Database } from "./db.js";
import { errorMessage, type Logger } from "./log.js";
import type { RuntimePaths } from "./paths.js";
import type { ProviderStore } from "./providers.js";
import { buildRoutedSessionSpec } from "./session-routing.js";
import { extractToolCompleteMeta, extractToolStartMeta } from "./tool-meta.js";
import { DEFAULT_IDLE_SUSPEND_MS, previewJson } from "./thread-utils.js";
import { emptyFusionActorUsage } from "./fusion.js";
import type {
  AssistantRecord, AssistantRunRecord, AssistantRunStatus, ContextAttachment, DiscoverySnapshot, EngineAdapter,
  EngineEvent, FusionActorUsage, FusionDelegationInput, FusionDelegationResult, ImageGenerationToolHandlers, ProjectConfig, ResolvedImageAttachment, SessionHandle, ThreadRecord, Usage, WorkerRecord,
} from "./types.js";

export const MAX_ASSISTANTS_PER_DISPATCH = 5;
export const MAX_ASSISTANT_PARALLEL = 3;
const MAX_SUMMARY_CHARS = 4000;
const MAX_DELEGATE_SUMMARY_CHARS = 3500;
const MAX_INLINE_DIFF_CHARS = 4000;
const FLUSH_INTERVAL_MS = 200;

const RUN_KIND = "assistant_run";

export interface AssistantManagerOptions {
  paths: RuntimePaths;
  db: Database;
  log: Logger;
  config: ProjectConfig;
  adapters: Map<string, EngineAdapter>;
  artifacts: ArtifactStore;
  approvals: ApprovalManager;
  assistants: AssistantStore;
  providers?: ProviderStore;
  getDiscovery?: () => DiscoverySnapshot | undefined;
  getInteractiveMcp?: (workerId: string) => { mcpUrl: string; mcpToken: string } | undefined;
  getImageTools?: (workerId: string) => ImageGenerationToolHandlers | undefined;
  onWorkspaceChanged?: (threadId: string) => void;
  onDispatchFinished?: (threadId: string) => void;
}

interface ActiveSession {
  key: string;
  threadId: string;
  assistantId: string;
  worker: WorkerRecord;
  adapter: EngineAdapter;
  handle: SessionHandle;
  signature: string;
  engineRef?: string;
  closed: boolean;
  lastActivityAt: number;
  activeRun?: ActiveRun;
  consumer: Promise<void>;
}

interface ActiveRun {
  record: AssistantRunRecord;
  text: string;
  usage: FusionActorUsage;
  cancelled: boolean;
  readOnly: boolean;
  lastFlushAt: number;
  openToolsById: Map<string, string>;
  toolSeq: number;
  onProgress?: (message: string) => void;
  resolve: (outcome: { outcome: string } | { failed: string }) => void;
}

export class AssistantManager {
  private readonly sessions = new Map<string, ActiveSession>();
  private readonly chains = new Map<string, Promise<unknown>>();
  private readonly threadsWithDispatch = new Set<string>();
  private readonly cancelledThreads = new Set<string>();
  private readonly cancelledRuns = new Set<string>();
  private readonly workerToThread = new Map<string, string>();
  private stopping = false;

  constructor(private readonly options: AssistantManagerOptions) {}

  validateDispatch(thread: ThreadRecord, assistantIds: string[]): AssistantRecord[] {
    const mode = thread.interaction_mode ?? "code";
    if (mode === "collab") throw new Error("协作模式不支持唤起助手，请切换到编码、规划或 Fusion 模式");
    if (assistantIds.length === 0) throw new Error("至少需要选择一个助手");
    if (assistantIds.length > MAX_ASSISTANTS_PER_DISPATCH) throw new Error(`单次最多唤起 ${MAX_ASSISTANTS_PER_DISPATCH} 个助手`);
    if (new Set(assistantIds).size !== assistantIds.length) throw new Error("重复的助手");
    const records = assistantIds.map((id) => {
      const record = this.options.assistants.get(id);
      if (!record) throw new Error(`助手不存在：${id}`);
      if (!record.enabled) throw new Error(`助手「${record.name}」已停用`);
      const issue = this.options.assistants.profileIssue(record);
      if (issue) throw new Error(`助手「${record.name}」配置不可用：${issue}`);
      return record;
    });
    const budget = this.options.config.pipeline.defaults.budget;
    const exceeded = budget && budgetExceeded(budget, { usd: thread.usage?.cost_usd ?? 0, input_tokens: thread.usage?.input_tokens ?? 0, output_tokens: thread.usage?.output_tokens ?? 0, turns: 0 });
    if (exceeded) throw new Error(`本会话预算已用尽（${exceeded}），无法唤起助手`);
    return records;
  }

  dispatch(thread: ThreadRecord, assistantIds: string[], text: string, images?: ResolvedImageAttachment[], attachments?: ContextAttachment[]): { dispatchId: string; done: Promise<void> } {
    if (this.stopping) throw new Error("守护进程正在停止，无法唤起助手");
    if ((thread.interaction_mode ?? "code") === "fusion") throw new Error("Fusion 模式下助手由主引擎委派，不能直接唤起");
    const assistants = this.validateDispatch(thread, assistantIds);
    const dispatchId = `ad-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const now = new Date().toISOString();
    const runs: AssistantRunRecord[] = assistants.map((assistant, order) => ({
      id: `ar-${randomUUID().slice(0, 8)}`,
      dispatch_id: dispatchId,
      thread_id: thread.id,
      assistant_id: assistant.id,
      assistant_name: assistant.name,
      avatar: assistant.avatar,
      order,
      status: "queued",
      task: text,
      ...(images?.length ? { images } : {}),
      ...(attachments?.length ? { attachments } : {}),
      text: "",
      item_key: "",
      started_at: now,
    }));
    for (const run of runs) run.item_key = `assistant:${run.id}`;
    for (const run of runs) { this.saveRun(run); this.syncItem(run); }
    this.options.db.append("assistant.dispatch.created", {
      thread_id: thread.id, dispatch_id: dispatchId,
      assistant_ids: assistantIds, task: text.slice(0, 280),
      mode: assistants.every((item) => this.isReadOnly(thread, item)) ? "parallel" : "serial",
    }, { worker_id: thread.worker_id });
    this.setThreadStatus(thread.id, "RUNNING", "thread.running", { thread_id: thread.id, dispatch_id: dispatchId });
    this.threadsWithDispatch.add(thread.id);
    this.cancelledThreads.delete(thread.id);
    const payload = { threadId: thread.id, dispatchId, task: text, images, attachments, previous: [] as string[] };
    const done = this.enqueue(thread.id, () => this.executeDispatch(payload));
    return { dispatchId, done };
  }

  async interrupt(threadId: string, runId?: string): Promise<{ interrupted: string[] }> {
    const runs = this.listRuns(threadId).filter((run) => this.isActiveStatus(run.status) && (!runId || run.id === runId));
    if (runId) for (const run of runs) this.cancelledRuns.add(run.id);
    else this.cancelledThreads.add(threadId);
    for (const run of runs) {
      const session = this.sessions.get(`${threadId}:${run.assistant_id}`);
      if (session?.activeRun?.record.id !== run.id) continue;
      session.activeRun.cancelled = true;
      this.options.approvals.cancelPendingForWorker(session.worker.id, "助手运行已停止");
      await session.adapter.interrupt(session.handle).catch(() => undefined);
    }
    this.options.log.info("assistant.run.interrupt", { thread_id: threadId, run_id: runId, runs: runs.map((run) => run.id) });
    return { interrupted: runs.map((run) => run.id) };
  }

  async continueDispatch(threadId: string, dispatchId: string): Promise<{ started: boolean; resumed: string[] }> {
    const thread = this.requireThread(threadId);
    const pending = this.listRuns(threadId).filter((run) => run.dispatch_id === dispatchId && run.status === "skipped");
    if (pending.length === 0) return { started: false, resumed: [] };
    for (const run of pending) {
      run.status = "queued";
      run.error = undefined;
      run.ended_at = undefined;
      this.saveRun(run);
      this.syncItem(run);
    }
    this.cancelledThreads.delete(threadId);
    this.setThreadStatus(threadId, "RUNNING", "thread.running", { thread_id: threadId, dispatch_id: dispatchId });
    this.threadsWithDispatch.add(threadId);
    const previous = this.listRuns(threadId).filter((run) => run.dispatch_id === dispatchId && run.status === "done").map((run) => `${run.assistant_name}：${this.summarize(run.text)}`);
    const first = pending[0]!;
    this.options.log.info("assistant.dispatch.continued", { thread_id: threadId, dispatch_id: dispatchId, runs: pending.map((run) => run.id) });
    this.enqueue(threadId, () => this.executeDispatch({ threadId, dispatchId, task: first.task ?? "", images: first.images, attachments: first.attachments, previous, only: pending.map((run) => run.id), thread }));
    return { started: true, resumed: pending.map((run) => run.id) };
  }

  async delegate(threadId: string, input: FusionDelegationInput, hooks: { timeoutMs?: number; onProgress?: (message: string) => void } = {}): Promise<FusionDelegationResult> {
    if (this.stopping) throw new Error("守护进程正在停止，无法委派助手");
    const thread = this.requireThread(threadId);
    const assistantId = input.assistant_id!;
    try {
      if ((thread.interaction_mode ?? "code") !== "fusion") throw new Error("只有 Fusion 会话的主引擎可以委派助手");
      this.validateDispatch(thread, [assistantId]);
    } catch (error) {
      this.options.log.warn("assistant.delegate.rejected", { thread_id: threadId, assistant_id: assistantId, error: errorMessage(error) });
      throw error;
    }
    const assistant = this.options.assistants.get(assistantId)!;
    if (input.reset_context) await this.resetSession(threadId, assistantId);
    const mode = input.mode ?? "execute";
    const run: AssistantRunRecord = {
      id: `ar-${randomUUID().slice(0, 8)}`, dispatch_id: `ad-lead-${Date.now()}-${randomUUID().slice(0, 6)}`, thread_id: threadId,
      assistant_id: assistant.id, assistant_name: assistant.name, avatar: assistant.avatar, order: 0, status: "queued",
      delegated_by: "lead", task: input.brief, text: "", item_key: "", started_at: new Date().toISOString(),
    };
    run.item_key = `assistant:${run.id}`;
    this.saveRun(run);
    this.syncItem(run);
    this.options.log.info("assistant.delegate.started", { thread_id: threadId, run_id: run.id, assistant_id: assistant.id, mode, engine: assistant.profile.engine, model: assistant.profile.model });
    let timedOut = false;
    const timer = hooks.timeoutMs ? setTimeout(() => { timedOut = true; void this.interrupt(threadId, run.id); }, hooks.timeoutMs) : undefined;
    timer?.unref();
    const sessionRef = thread.assistant_sessions?.[assistant.id]?.session_ref;
    const outcome = await this.enqueue(threadId, () => this.runOne(thread, run, formatSidekickBriefPrompt(input), undefined, undefined, [], {
      forceReadOnly: mode === "explore", ...(hooks.onProgress ? { onProgress: hooks.onProgress } : {}),
    })).finally(() => { if (timer) clearTimeout(timer); this.cancelledRuns.delete(run.id); });
    let summary = run.text || run.error || "助手已完成委派任务。";
    let summaryArtifactUri: string | undefined;
    if (summary.length > MAX_DELEGATE_SUMMARY_CHARS) {
      summaryArtifactUri = this.options.artifacts.put("assistant_summary", summary, `assistant:${threadId}:${run.id}`).uri;
      summary = `${summary.slice(0, MAX_DELEGATE_SUMMARY_CHARS)}\n\n…（完整摘要已截断，请通过 artifact_get 读取 ${summaryArtifactUri}）`;
    }
    const diffText = outcome.diff?.diffText.trim() ? outcome.diff.diffText : "";
    const diffArtifactUri = diffText ? this.options.artifacts.put("assistant_diff", diffText, `assistant:${threadId}:${run.id}`).uri : undefined;
    const changed = run.changed_files ?? [];
    const status: FusionDelegationResult["status"] = timedOut ? "error"
      : run.status === "done" ? (outcome.outcome === "blocked" || outcome.outcome === "needs_input" ? "blocked" : "done")
        : run.status === "interrupted" || run.status === "skipped" ? "interrupted" : "error";
    const usage = run.usage ?? emptyFusionActorUsage();
    const result: FusionDelegationResult = {
      delegation_id: run.id, status, mode, summary,
      ...(summaryArtifactUri ? { summary_artifact_uri: summaryArtifactUri } : {}),
      diff_summary: outcome.diff?.summary ?? "无文件变更",
      changed_files: changed.slice(0, 30),
      ...(changed.length > 30 ? { changed_files_total: changed.length, changed_files_truncated: true } : {}),
      ...(diffText && diffText.length <= MAX_INLINE_DIFF_CHARS ? { inline_diff: diffText } : {}),
      ...(diffArtifactUri ? { diff_artifact_uri: diffArtifactUri } : {}),
      ...(timedOut ? { error: `助手委派超过时间上限已自动中断` } : run.error ? { error: run.error } : {}),
      usage: {
        input_tokens: usage.input_tokens, output_tokens: usage.output_tokens, cost_usd: usage.cost_usd, duration_ms: usage.duration_ms,
        ...(usage.cached_input_tokens !== undefined ? { cached_input_tokens: usage.cached_input_tokens } : {}),
        ...(usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: usage.cache_write_input_tokens } : {}),
      },
      sidekick_engine: assistant.profile.engine,
      ...(assistant.profile.model ? { sidekick_model: assistant.profile.model } : {}),
      reused_session: Boolean(sessionRef) && !input.reset_context,
      assistant_id: assistant.id, assistant_name: assistant.name,
    };
    this.options.log.info("assistant.delegate.completed", {
      thread_id: threadId, run_id: run.id, assistant_id: assistant.id, mode, status, changed_files: changed.length,
      duration_ms: usage.duration_ms, cost_usd: usage.cost_usd,
    });
    return result;
  }

  async resetSession(threadId: string, assistantId: string): Promise<void> {
    await this.closeSession(`${threadId}:${assistantId}`, true);
    const thread = this.requireThread(threadId);
    if (thread.assistant_sessions?.[assistantId]) {
      delete thread.assistant_sessions[assistantId];
      thread.updated_at = new Date().toISOString();
      this.options.db.put("thread", thread.id, thread);
    }
    this.options.log.info("assistant.session.reset", { thread_id: threadId, assistant_id: assistantId });
  }

  takeRelay(threadId: string): string | undefined {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) return;
    const afterSeq = thread.assistant_relay_seq ?? 0;
    const items = this.options.db.listThreadItems(threadId);
    const completed = items.filter((item) => item.kind === "assistant" && item.seq > afterSeq && item.data.actor && item.data.completed === true && item.data.delegated_by !== "lead" && String(item.data.text ?? "").trim());
    if (completed.length === 0) return undefined;
    const entries = completed.map((item) => {
      const actor = item.data.actor as { name?: string };
      const changed = Array.isArray(item.data.changed_files) ? (item.data.changed_files as Array<{ path: string }>).map((file) => file.path) : [];
      return { name: actor.name ?? "助手", text: String(item.data.text ?? ""), changedFiles: changed, ...(item.data.status !== "done" ? { status: String(item.data.status) } : {}) };
    });
    thread.assistant_relay_seq = completed[completed.length - 1]!.seq;
    thread.updated_at = new Date().toISOString();
    this.options.db.put("thread", thread.id, thread);
    return buildRelaySummary(entries);
  }

  recover(): void {
    for (const run of this.options.db.list<AssistantRunRecord>(RUN_KIND)) {
      if (!this.isActiveStatus(run.status)) continue;
      run.status = "interrupted";
      run.error = "守护进程已重启，本次助手运行已中断。";
      run.ended_at = new Date().toISOString();
      this.saveRun(run);
      this.syncItem(run);
      this.options.db.append("assistant.run.status", { thread_id: run.thread_id, run_id: run.id, dispatch_id: run.dispatch_id, assistant_id: run.assistant_id, status: run.status });
      const thread = this.options.db.get<ThreadRecord>("thread", run.thread_id);
      if (thread && (thread.status === "RUNNING" || thread.status === "WAITING_APPROVAL" || thread.status === "WAITING_INPUT")) {
        this.setThreadStatus(thread.id, "IDLE", "thread.idle", { thread_id: thread.id, reason: "assistant_recovered" });
      }
    }
  }

  threadIdForWorker(workerId: string): string | undefined {
    const cached = this.workerToThread.get(workerId);
    if (cached) return cached;
    const worker = this.options.db.get<WorkerRecord>("worker", workerId);
    return worker?.run_id.startsWith("assistant:") ? worker.run_id.slice(10) : undefined;
  }

  async reapIdleSessions(now = Date.now(), idleMs = DEFAULT_IDLE_SUSPEND_MS): Promise<number> {
    let count = 0;
    for (const [key, session] of [...this.sessions]) {
      if (session.closed || now - session.lastActivityAt < idleMs) continue;
      await this.closeSession(key, false);
      count += 1;
    }
    return count;
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    await Promise.allSettled([...this.sessions.keys()].map((key) => this.closeSession(key, false)));
    await Promise.allSettled([...this.chains.values()]);
  }

  private enqueue<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(threadId) ?? Promise.resolve();
    const next = prev.catch(() => undefined).then(task);
    this.chains.set(threadId, next);
    next.finally(() => { if (this.chains.get(threadId) === next) this.chains.delete(threadId); });
    return next;
  }

  syncPermissionMode(threadId: string, mode: ThreadRecord["permission_mode"]): void {
    for (const key of this.sessions.keys()) {
      if (!key.startsWith(`${threadId}:`)) continue;
      const session = this.sessions.get(key);
      if (!session) continue;
      session.worker.permission_mode = mode ?? "ask";
      this.options.db.put("worker", session.worker.id, session.worker);
      if (mode === "auto") this.options.approvals.reevaluatePendingForWorker(session.worker.id);
    }
  }

  isBusy(threadId: string): boolean {
    return this.threadsWithDispatch.has(threadId);
  }

  hasActiveRuns(assistantId: string): boolean {
    return this.options.db.list<AssistantRunRecord>(RUN_KIND).some((run) => run.assistant_id === assistantId && this.isActiveStatus(run.status));
  }

  async closeAssistant(assistantId: string): Promise<void> {
    for (const [key, session] of [...this.sessions]) if (session.assistantId === assistantId) await this.closeSession(key, true);
  }

  async closeThread(threadId: string): Promise<void> {
    this.cancelledThreads.add(threadId);
    for (const key of [...this.sessions.keys()]) {
      if (!key.startsWith(`${threadId}:`)) continue;
      const session = this.sessions.get(key);
      if (session) this.options.approvals.cancelPendingForWorker(session.worker.id, "会话已归档");
      await this.closeSession(key, false);
    }
  }

  private async executeDispatch(payload: { threadId: string; dispatchId: string; task: string; images?: ResolvedImageAttachment[]; attachments?: ContextAttachment[]; previous: string[]; only?: string[]; thread?: ThreadRecord }): Promise<void> {
    const thread = this.options.db.get<ThreadRecord>("thread", payload.threadId);
    if (!thread) return;
    const only = payload.only ? new Set(payload.only) : undefined;
    const runs = this.listRuns(payload.threadId).filter((run) => run.dispatch_id === payload.dispatchId && (!only || only.has(run.id))).sort((a, b) => a.order - b.order);
    const assistants = runs.map((run) => this.options.assistants.get(run.assistant_id));
    const parallel = assistants.every((assistant) => assistant && this.isReadOnly(thread, assistant));
    const previous = [...payload.previous];
    try {
      if (parallel) {
        const queue = [...runs];
        const workers = Array.from({ length: Math.min(MAX_ASSISTANT_PARALLEL, queue.length) }, async () => {
          for (let next = queue.shift(); next; next = queue.shift()) await this.runOne(thread, next, payload.task, payload.images, payload.attachments, previous);
        });
        await Promise.all(workers);
      } else {
        for (const run of runs) {
          if (this.cancelledThreads.has(payload.threadId)) { this.markSkipped(run, "已停止"); continue; }
          const { ok } = await this.runOne(thread, run, payload.task, payload.images, payload.attachments, previous);
          const latest = this.listRuns(payload.threadId).find((item) => item.id === run.id);
          if (latest?.status === "done") previous.push(`${run.assistant_name}：${this.summarize(latest.text)}`);
          else if (this.cancelledRuns.has(run.id)) continue;
          else if (!ok) {
            for (const rest of this.listRuns(payload.threadId).filter((item) => item.dispatch_id === payload.dispatchId && item.order > run.order && item.status === "queued")) this.markSkipped(rest, `前序助手「${run.assistant_name}」未完成`);
            break;
          }
        }
      }
    } finally {
      this.threadsWithDispatch.delete(payload.threadId);
      this.cancelledThreads.delete(payload.threadId);
      for (const run of runs) this.cancelledRuns.delete(run.id);
      const remaining = this.listRuns(payload.threadId).filter((run) => run.dispatch_id === payload.dispatchId && this.isActiveStatus(run.status));
      if (remaining.length === 0) {
        this.setThreadStatus(payload.threadId, "IDLE", "thread.idle", { thread_id: payload.threadId, dispatch_id: payload.dispatchId });
        this.options.onDispatchFinished?.(payload.threadId);
      }
    }
  }

  private async runOne(thread: ThreadRecord, run: AssistantRunRecord, task: string, images: ResolvedImageAttachment[] | undefined, attachments: ContextAttachment[] | undefined, previous: string[], opts: { forceReadOnly?: boolean; onProgress?: (message: string) => void } = {}): Promise<{ ok: boolean; diff?: SnapshotDiff; outcome?: string }> {
    const latestThread = this.options.db.get<ThreadRecord>("thread", thread.id) ?? thread;
    const assistant = this.options.assistants.get(run.assistant_id);
    if (!assistant) { this.finishRun(run, "error", "助手已删除"); return { ok: false }; }
    const readOnly = Boolean(opts.forceReadOnly) || this.isReadOnly(latestThread, assistant);
    const cancelled = () => this.cancelledThreads.has(thread.id) || this.cancelledRuns.has(run.id);
    if (cancelled()) { this.finishRun(run, "interrupted", "助手运行已中断"); return { ok: false }; }
    this.updateRunStatus(run, "starting");
    try {
      const { session } = await this.ensureSession(latestThread, assistant, readOnly);
      if (cancelled()) { this.finishRun(run, "interrupted", "助手运行已中断"); return { ok: false }; }
      this.markWorker(session.worker, "RUNNING");
      const beforeSnapshot = await this.snapshot(latestThread.cwd, run);
      const items = this.options.db.listThreadItems(thread.id);
      const lastSeq = latestThread.assistant_sessions?.[assistant.id]?.last_seq ?? latestThread.assistant_relay_seq ?? 0;
      const digest = buildContextDigest(items, lastSeq);
      const prompt = buildAssistantRunPrompt(task || "请基于上方对话继续你的工作。", digest, previous);
      const turn = this.createTurn(run, readOnly);
      turn.onProgress = opts.onProgress;
      const turnStartedAt = Date.now();
      const turnDone = new Promise<Parameters<ActiveRun["resolve"]>[0]>((resolve) => { turn.resolve = resolve; });
      session.activeRun = turn;
      session.lastActivityAt = Date.now();
      await session.adapter.sendTurn(session.handle, { text: prompt, messageId: `${run.id}:turn`, ...(images?.length ? { images } : {}), ...(attachments?.length ? { attachments } : {}) });
      if (run.status === "starting") this.updateRunStatus(run, "thinking", latestThread);
      const finished = await turnDone;
      session.activeRun = undefined;
      session.lastActivityAt = Date.now();
      this.markWorker(session.worker, "failed" in finished ? "ERROR" : "IDLE");
      let changedFiles: Array<{ status: string; path: string }> = [];
      let diff: SnapshotDiff | undefined;
      if (beforeSnapshot) {
        const after = await this.snapshot(latestThread.cwd, run);
        if (after) diff = await diffWorkspaceSnapshots(latestThread.cwd, this.options.paths.runtime, beforeSnapshot, after);
        if (diff) changedFiles = diff.changedFiles.map((file) => ({ status: file.status, path: file.path }));
      }
      if (changedFiles.length > 0) this.options.onWorkspaceChanged?.(thread.id);
      let status: AssistantRunStatus = "done";
      let error: string | undefined;
      if (turn.cancelled || cancelled() || this.stopping) { status = "interrupted"; error = "助手运行已中断"; }
      else if ("failed" in finished) { status = "error"; error = finished.failed; }
      else if (finished.outcome === "blocked") { status = "done"; }
      else if (finished.outcome === "needs_input") { status = "done"; }
      else if (finished.outcome === "interrupted") { status = "interrupted"; error = "助手运行已中断"; }
      else if (readOnly && changedFiles.length > 0) {
        status = "error";
        error = `只读助手违规修改了工作区文件：${changedFiles.map((file) => file.path).join(", ")}`;
        this.options.log.error("assistant.readonly.violation", { thread_id: thread.id, run_id: run.id, files: changedFiles.map((file) => file.path) });
      }
      run.text = turn.text.trim();
      turn.usage.duration_ms = Date.now() - turnStartedAt;
      turn.usage.turns = 1;
      this.recordUsage(thread.id, assistant.id, turn.usage);
      this.finishRun(run, status, error, changedFiles, turn.usage);
      const updated = this.options.db.get<ThreadRecord>("thread", thread.id);
      if (updated) {
        const sessions = { ...(updated.assistant_sessions ?? {}) };
        const existing = sessions[assistant.id];
        sessions[assistant.id] = { worker_id: session.worker.id, signature: session.signature, ...(session.engineRef ? { session_ref: session.engineRef } : {}), ...(existing ? { last_seq: existing.last_seq } : {}) };
        sessions[assistant.id]!.last_seq = this.options.db.listThreadItems(thread.id).at(-1)?.seq ?? existing?.last_seq ?? 0;
        updated.assistant_sessions = sessions;
        updated.updated_at = new Date().toISOString();
        this.options.db.put("thread", updated.id, updated);
      }
      this.options.log.info("assistant.run.completed", {
        thread_id: thread.id, run_id: run.id, status, changed_files: changedFiles.length,
        cost_usd: turn.usage.cost_usd, duration_ms: Date.now() - new Date(run.started_at).getTime(),
      });
      return { ok: status === "done", ...(diff ? { diff } : {}), outcome: "failed" in finished ? "failed" : finished.outcome };
    } catch (error) {
      const message = errorMessage(error);
      this.markWorkerSession(thread.id, assistant.id, this.stopping ? "IDLE" : "ERROR");
      this.finishRun(run, this.stopping ? "interrupted" : "error", this.stopping ? "助手运行已中断" : message);
      this.options.log.error("assistant.run.failed", { thread_id: thread.id, run_id: run.id, error: message });
      return { ok: false };
    }
  }

  private async snapshot(cwd: string, run: AssistantRunRecord): Promise<string | undefined> {
    try { return await captureWorkspaceSnapshot(cwd, this.options.paths.runtime); } catch (error) {
      this.options.log.warn("assistant.snapshot.failed", { thread_id: run.thread_id, run_id: run.id, error: errorMessage(error) });
      return undefined;
    }
  }

  private createTurn(run: AssistantRunRecord, readOnly: boolean): ActiveRun {
    return { record: run, text: "", usage: emptyFusionActorUsage(), cancelled: false, readOnly, lastFlushAt: 0, openToolsById: new Map(), toolSeq: 0, resolve: () => undefined };
  }

  private async ensureSession(thread: ThreadRecord, assistant: AssistantRecord, readOnly: boolean): Promise<{ session: ActiveSession; reused: boolean }> {
    const key = `${thread.id}:${assistant.id}`;
    const signature = JSON.stringify({ updated_at: assistant.updated_at, readOnly, cwd: thread.cwd });
    const existing = this.sessions.get(key);
    if (existing && !existing.closed && existing.signature === signature) {
      existing.worker.permission_mode = thread.permission_mode ?? "ask";
      this.options.db.put("worker", existing.worker.id, existing.worker);
      return { session: existing, reused: true };
    }
    if (existing) await this.closeSession(key, true);
    const adapter = this.options.adapters.get(assistant.profile.engine);
    if (!adapter) throw new Error(`助手引擎不可用：${assistant.profile.engine}`);
    const refs = thread.assistant_sessions?.[assistant.id];
    const workerId = refs?.worker_id ?? `ast-${thread.id}-${assistant.id}`;
    const worker: WorkerRecord = {
      id: workerId, run_id: `assistant:${thread.id}`, role: "assistant", engine: assistant.profile.engine,
      ...(assistant.profile.model ? { model: assistant.profile.model } : {}),
      status: "IDLE", worktree: thread.cwd, sandbox: "L1", read_only: readOnly,
      permission_mode: thread.permission_mode ?? "ask", compacted_count: 0, leases: {},
    };
    this.options.db.put("worker", worker.id, worker);
    this.workerToThread.set(worker.id, thread.id);
    const mcp = this.options.getInteractiveMcp?.(worker.id);
    const discoveredModel = assistant.profile.model ? this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === assistant.profile.model) : undefined;
    const routed = buildRoutedSessionSpec({
      runtime: this.options.paths.runtime,
      projectRoot: thread.workspace_mode === "none" ? thread.cwd : (thread.project_root || this.options.paths.project),
      cwd: thread.cwd, taskId: thread.id, sessionId: `${worker.id}-${randomUUID().slice(0, 6)}`, workerId: worker.id,
      role: "assistant", engine: assistant.profile.engine, providerSource: assistant.profile.provider_source,
      ...(assistant.profile.provider_id ? { providerId: assistant.profile.provider_id } : {}),
      ...(assistant.profile.magpie_base_url ? { magpieBaseUrl: assistant.profile.magpie_base_url } : {}),
      ...(assistant.profile.model ? { model: assistant.profile.model } : {}),
      ...(assistant.profile.effort ? { effort: assistant.profile.effort } : {}),
      access: readOnly ? "read_only" : "write", sandbox: "L1",
      systemPrompt: buildAssistantSystemPrompt(assistant, thread.cwd, readOnly),
      ...(refs?.session_ref ? { engineSessionRef: refs.session_ref } : {}),
      environment: this.options.config.environment, worker,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      ...(discoveredModel ? { discoveredModel } : {}),
    });
    const imageTools = this.options.getImageTools?.(worker.id);
    const spec = { ...routed.spec, ...(mcp ? { mcpUrl: mcp.mcpUrl, mcpToken: mcp.mcpToken } : {}), ...(imageTools ? { imageTools } : {}) };
    let handle: SessionHandle;
    let reused = false;
    if (refs?.session_ref) {
      try { handle = await adapter.resume(refs.session_ref, spec); reused = true; }
      catch (error) {
        this.options.log.warn("assistant.session.resume_failed", { thread_id: thread.id, assistant_id: assistant.id, error: errorMessage(error) });
        handle = await adapter.open({ ...spec, engineSessionRef: undefined });
      }
    } else {
      handle = await adapter.open(spec);
    }
    const session: ActiveSession = { key, threadId: thread.id, assistantId: assistant.id, worker, adapter, handle, signature, closed: false, lastActivityAt: Date.now(), consumer: Promise.resolve() };
    session.consumer = this.consumeEvents(session);
    this.sessions.set(key, session);
    return { session, reused };
  }

  private async consumeEvents(session: ActiveSession): Promise<void> {
    try {
      for await (const event of session.adapter.events(session.handle)) {
        if (session.closed) break;
        this.handleEvent(session, event);
      }
    } catch (error) {
      if (!session.closed) {
        this.options.log.error("assistant.stream.failed", { thread_id: session.threadId, assistant_id: session.assistantId, error: errorMessage(error) });
        session.activeRun?.resolve({ failed: errorMessage(error) });
      }
    } finally {
      if (!session.closed && session.activeRun) session.activeRun.resolve({ failed: "助手会话在回合完成前意外关闭" });
      if (this.sessions.get(session.key) === session) this.sessions.delete(session.key);
    }
  }

  private handleEvent(session: ActiveSession, event: EngineEvent): void {
    if (event.type === "session.opened") { session.engineRef = event.ref; this.persistSessionRef(session, event.ref); return; }
    const run = session.activeRun;
    if (!run) return;
    const thread = this.options.db.get<ThreadRecord>("thread", session.threadId);
    if (!thread) return;
    if (event.type === "turn.started") { this.updateRunStatus(run.record, "thinking", thread); return; }
    if (event.type === "message.delta") { run.text += event.text; this.flushText(run); return; }
    if (event.type === "message.completed") { if (event.text.trim()) run.text = event.text; this.flushText(run, true); return; }
    if (event.type === "reasoning.delta") { this.updateRunStatus(run.record, "thinking", thread); return; }
    if (event.type === "tool.started") {
      const meta = extractToolStartMeta(event.name, event.input, thread.cwd);
      const key = `assistant:${run.record.id}:tool:${event.toolCallId ?? ++run.toolSeq}`;
      if (event.toolCallId) run.openToolsById.set(event.toolCallId, key);
      this.options.db.upsertThreadItemWithEvent(thread.id, key, "tool", {
        name: event.name, status: "running", started_at: new Date().toISOString(), ...meta, input_preview: previewJson(event.input), actor: this.actor(run.record),
      }, { worker_id: session.worker.id });
      this.updateRunStatus(run.record, "running_tool", thread);
      run.onProgress?.(`${run.record.assistant_name}: ${String(meta.summary ?? event.name)}`);
      return;
    }
    if (event.type === "tool.completed") {
      const key = (event.toolCallId && run.openToolsById.get(event.toolCallId)) || `assistant:${run.record.id}:tool:${++run.toolSeq}`;
      if (event.toolCallId) run.openToolsById.delete(event.toolCallId);
      const existing = this.options.db.listThreadItems(thread.id).find((row) => row.item_key === key);
      this.options.db.upsertThreadItemWithEvent(thread.id, key, "tool", {
        ...(existing?.data ?? { name: event.name, summary: event.name }),
        ...extractToolCompleteMeta(event.name, event.output, existing?.data ?? {}, thread.cwd),
        name: event.name, status: "done", output_preview: previewJson(event.output), actor: this.actor(run.record),
      }, { worker_id: session.worker.id });
      this.options.onWorkspaceChanged?.(thread.id);
      return;
    }
    if (event.type === "usage.reported") { this.accumulateUsage(run, event.usage); return; }
    if (event.type === "approval.requested" || event.type === "question.asked") {
      void this.handleApproval(session, run, event).catch((error) => this.options.log.error("assistant.approval.failed", { thread_id: session.threadId, error: errorMessage(error) }));
      return;
    }
    if (event.type === "turn.failed") { run.resolve({ failed: `${event.kind}: ${event.message}` }); return; }
    if (event.type === "turn.completed") {
      run.resolve({ outcome: event.outcome });
    }
  }

  private async handleApproval(session: ActiveSession, run: ActiveRun, event: Extract<EngineEvent, { type: "approval.requested" | "question.asked" }>): Promise<void> {
    const waiting: AssistantRunStatus = event.type === "question.asked" ? "waiting_input" : "waiting_approval";
    this.updateRunStatus(run.record, waiting);
    this.setThreadStatus(session.threadId, event.type === "question.asked" ? "WAITING_INPUT" : "WAITING_APPROVAL", "thread.waiting", { thread_id: session.threadId, request_id: event.requestId, assistant_id: session.assistantId });
    try {
      const detail = typeof event.detail === "object" && event.detail !== null ? { ...(event.detail as Record<string, unknown>), assistant: { id: session.assistantId, name: run.record.assistant_name } } : event.detail;
      const decision = await this.options.approvals.request(session.worker.id, { requestId: event.requestId, kind: event.type === "question.asked" ? "question" : "permission", detail });
      await session.adapter.respond(session.handle, event.requestId, decision);
    } finally {
      this.updateRunStatus(run.record, "running_tool");
      const latest = this.options.db.get<ThreadRecord>("thread", session.threadId);
      if (latest && (latest.status === "WAITING_APPROVAL" || latest.status === "WAITING_INPUT")) this.setThreadStatus(latest.id, "RUNNING", "thread.resumed", { thread_id: latest.id, request_id: event.requestId, assistant_id: session.assistantId });
    }
  }

  private flushText(run: ActiveRun, force = false): void {
    run.record.text = run.text;
    const now = Date.now();
    if (!force && now - run.lastFlushAt < FLUSH_INTERVAL_MS) return;
    run.lastFlushAt = now;
    if (run.record.status !== "generating") this.updateRunStatus(run.record, "generating");
    else this.syncItem(run.record);
  }

  private syncItem(run: AssistantRunRecord): void {
    this.options.db.upsertThreadItemWithEvent(run.thread_id, run.item_key, "assistant", {
      text: run.text, completed: !this.isActiveStatus(run.status), status: run.status, run_id: run.id, dispatch_id: run.dispatch_id,
      assistant_id: run.assistant_id, actor: this.actor(run),
      ...(run.task ? { task: run.task.slice(0, 2000) } : {}),
      ...(run.delegated_by ? { delegated_by: run.delegated_by } : {}),
      ...(run.error ? { error: run.error } : {}),
      ...(run.usage ? { usage: run.usage } : {}),
      ...(run.changed_files ? { changed_files: run.changed_files } : {}),
    }, { worker_id: this.options.db.get<ThreadRecord>("thread", run.thread_id)?.worker_id });
  }

  private actor(run: AssistantRunRecord): Record<string, unknown> {
    return { kind: "assistant", assistant_id: run.assistant_id, run_id: run.id, dispatch_id: run.dispatch_id, name: run.assistant_name, avatar: run.avatar, ...(run.delegated_by ? { delegated_by: run.delegated_by } : {}) };
  }

  private isReadOnly(thread: ThreadRecord, assistant: AssistantRecord): boolean {
    return assistant.access === "read_only" || (thread.interaction_mode ?? "code") === "plan" || thread.workspace_mode === "none";
  }

  private accumulateUsage(run: ActiveRun, usage: Usage): void {
    run.usage.input_tokens += usage.input_tokens;
    run.usage.output_tokens += usage.output_tokens;
    run.usage.cost_usd += usage.cost_usd ?? 0;
    if (usage.cached_input_tokens !== undefined) run.usage.cached_input_tokens = (run.usage.cached_input_tokens ?? 0) + usage.cached_input_tokens;
    if (usage.cache_write_input_tokens !== undefined) run.usage.cache_write_input_tokens = (run.usage.cache_write_input_tokens ?? 0) + usage.cache_write_input_tokens;
  }

  private recordUsage(threadId: string, assistantId: string, usage: FusionActorUsage): void {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) return;
    const now = new Date().toISOString();
    const perAssistant = { ...(thread.assistant_usage ?? {}) };
    const current = perAssistant[assistantId] ?? emptyFusionActorUsage();
    perAssistant[assistantId] = {
      ...current,
      input_tokens: current.input_tokens + usage.input_tokens,
      output_tokens: current.output_tokens + usage.output_tokens,
      cost_usd: current.cost_usd + usage.cost_usd,
      duration_ms: current.duration_ms + usage.duration_ms,
      turns: current.turns + 1,
      ...(current.cached_input_tokens !== undefined || usage.cached_input_tokens !== undefined ? { cached_input_tokens: (current.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) } : {}),
      ...(current.cache_write_input_tokens !== undefined || usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (current.cache_write_input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0) } : {}),
    };
    thread.assistant_usage = perAssistant;
    const prev = thread.usage;
    thread.usage = {
      input_tokens: (prev?.input_tokens ?? 0) + usage.input_tokens,
      output_tokens: (prev?.output_tokens ?? 0) + usage.output_tokens,
      cost_usd: (prev?.cost_usd ?? 0) + usage.cost_usd,
      ...(prev?.cached_input_tokens !== undefined || usage.cached_input_tokens !== undefined ? { cached_input_tokens: (prev?.cached_input_tokens ?? 0) + (usage.cached_input_tokens ?? 0) } : {}),
      ...(prev?.cache_write_input_tokens !== undefined || usage.cache_write_input_tokens !== undefined ? { cache_write_input_tokens: (prev?.cache_write_input_tokens ?? 0) + (usage.cache_write_input_tokens ?? 0) } : {}),
      ...(prev?.context_tokens !== undefined ? { context_tokens: prev.context_tokens } : {}),
      ...(prev?.context_window !== undefined ? { context_window: prev.context_window } : {}),
      updated_at: now,
    };
    thread.updated_at = now;
    this.options.db.commit("thread", thread.id, thread, "thread.usage", { thread_id: thread.id, usage: thread.usage, assistant_usage: thread.assistant_usage }, { worker_id: thread.worker_id });
  }

  private finishRun(run: AssistantRunRecord, status: AssistantRunStatus, error?: string, changedFiles?: Array<{ status: string; path: string }>, usage?: FusionActorUsage): void {
    run.status = status;
    run.ended_at = new Date().toISOString();
    if (error) run.error = error;
    if (changedFiles) run.changed_files = changedFiles;
    if (usage) run.usage = { ...usage };
    this.saveRun(run);
    this.syncItem(run);
    this.options.db.append("assistant.run.status", { thread_id: run.thread_id, run_id: run.id, dispatch_id: run.dispatch_id, assistant_id: run.assistant_id, status, ...(error ? { error } : {}) }, { worker_id: this.options.db.get<ThreadRecord>("thread", run.thread_id)?.worker_id });
  }

  private markSkipped(run: AssistantRunRecord, reason: string): void {
    this.finishRun(run, "skipped", reason);
  }

  private updateRunStatus(run: AssistantRunRecord, status: AssistantRunStatus, thread?: ThreadRecord): void {
    if (run.status === status) return;
    run.status = status;
    this.saveRun(run);
    this.syncItem(run);
    this.options.db.append("assistant.run.status", { thread_id: run.thread_id, run_id: run.id, dispatch_id: run.dispatch_id, assistant_id: run.assistant_id, status }, { worker_id: thread?.worker_id ?? this.options.db.get<ThreadRecord>("thread", run.thread_id)?.worker_id });
  }

  private persistSessionRef(session: ActiveSession, ref: string): void {
    const thread = this.options.db.get<ThreadRecord>("thread", session.threadId);
    if (!thread) return;
    const sessions = { ...(thread.assistant_sessions ?? {}) };
    sessions[session.assistantId] = { worker_id: session.worker.id, session_ref: ref, signature: session.signature, ...(sessions[session.assistantId]?.last_seq !== undefined ? { last_seq: sessions[session.assistantId]!.last_seq } : {}) };
    thread.assistant_sessions = sessions;
    thread.updated_at = new Date().toISOString();
    this.options.db.put("thread", thread.id, thread);
  }

  private saveRun(run: AssistantRunRecord): void {
    this.options.db.put(RUN_KIND, run.id, run);
  }

  private listRuns(threadId: string): AssistantRunRecord[] {
    return this.options.db.list<AssistantRunRecord>(RUN_KIND).filter((run) => run.thread_id === threadId).sort((a, b) => a.order - b.order);
  }

  private isActiveStatus(status: AssistantRunStatus): boolean {
    return ["queued", "starting", "thinking", "running_tool", "generating", "waiting_approval", "waiting_input"].includes(status);
  }

  private summarize(text: string): string {
    return text.replace(/\s+/g, " ").trim().slice(0, MAX_SUMMARY_CHARS);
  }

  private setThreadStatus(threadId: string, status: ThreadRecord["status"], event: string, payload: Record<string, unknown>): void {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread || thread.status === status) return;
    thread.status = status;
    thread.updated_at = new Date().toISOString();
    this.options.db.commit("thread", thread.id, thread, event, payload, { worker_id: thread.worker_id });
  }

  private markWorker(worker: WorkerRecord, status: WorkerRecord["status"]): void {
    worker.status = status;
    this.options.db.put("worker", worker.id, worker);
  }

  private markWorkerSession(threadId: string, assistantId: string, status: WorkerRecord["status"]): void {
    const session = this.sessions.get(`${threadId}:${assistantId}`);
    if (session) this.markWorker(session.worker, status);
  }

  private async closeSession(key: string, clearRef: boolean): Promise<void> {
    const session = this.sessions.get(key);
    if (!session) return;
    session.closed = true;
    this.sessions.delete(key);
    if (session.activeRun) { session.activeRun.cancelled = true; session.activeRun.resolve({ failed: "助手会话已关闭" }); }
    await session.adapter.close(session.handle).catch(() => undefined);
    if (clearRef) {
      const thread = this.options.db.get<ThreadRecord>("thread", session.threadId);
      if (thread?.assistant_sessions?.[session.assistantId]) {
        delete thread.assistant_sessions[session.assistantId];
        thread.updated_at = new Date().toISOString();
        this.options.db.put("thread", thread.id, thread);
      }
    }
    this.options.log.info("assistant.session.closed", { thread_id: session.threadId, assistant_id: session.assistantId, cleared: clearRef });
  }

  private requireThread(id: string): ThreadRecord {
    const thread = this.options.db.get<ThreadRecord>("thread", id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    return thread;
  }
}
