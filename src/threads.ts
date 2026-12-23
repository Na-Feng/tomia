import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { errorMessage } from "./log.js";
import { assertEngineProviderSource } from "./session-routing.js";
import { projectPath } from "./isolation.js";
import { createWorktree, isGitRepository, removeWorktree, tryCurrentCommit } from "./git.js";
import { captureWorkingTreeOid, recordTurnSnapshotPayload } from "./git-turn-snapshot.js";
import { isEphemeralWorkspacePath } from "./workspace.js";
import { resolveMagpieBaseUrl, resolveMagpieConfigDir } from "./discovery.js";
import { executeDirectImageTurn, isKnownImageModelId, isMagpieImageModel, storeBase64Image } from "./image-gen.js";
import { isCustomImageModel } from "./image-service.js";
import { extractToolCompleteMeta, extractToolStartMeta } from "./tool-meta.js";
import { buildErrorNoticePayload, buildInteractiveSessionSpec, buildTurnMetrics, closeRemainingTools as closeToolsUtil, flushAssistantSegment as flushAssistantUtil, flushThinkingSegment as flushThinkingUtil, formatConfigureNotice, analyzeConfigureSession, applyConfigureTarget, applyThreadUsageReport, configureCoreSame, handleTransientEngineEvent, listRecentWorkspaces, resolveConfigureTarget, resolveThreadProjectRoot, safeDefaultProjectPath, upsertConfigureNotice, usageAfterConfigureReset, loadPersistedThreadQueue, materializeFinalAssistantText, netTimestamp, normalizeCollabOverrides, normalizeThreadRecord, persistThreadQueue, previewJson, queueSummaries, removeOpenToolKey, resetActiveTurnState, emitContextGovernanceHints, tryHotUpdateActiveSession, prependModeReminder, buildHotUpdatePatch, resolveNextModeReminder, acknowledgeModeReminder } from "./thread-utils.js";
import { normalizeFusionOverrides, sidekickProfileSignature } from "./fusion-config.js";
import { ensureFusionUsage } from "./fusion.js";
import { formatAttachmentsForPrompt } from "./attachments.js";
import { predictNextPrompt } from "./prompt-suggestion.js";
import { shouldSuggestColdResumeCompact } from "./usage-metrics.js";
import type { ActiveThread, PendingMessage, ThreadConfigureInput, ThreadManagerOptions } from "./thread-utils.js";
import { applyHandoffPrompt, buildLiveSnapshotsOp, enqueuePending, generateHotHandoffSummaryOp, nativeCompactOp, reapIdleSessionsOp, reapStalledTurnsOp, type LiveStreamSnapshot, type ThreadHostOps } from "./thread-session-ops.js";
import { cancelQueuedOp, promoteQueuedOp, resumeQueueOp, sendMessageOp, type ThreadQueueHost } from "./thread-queue-ops.js";
import type {
  ApprovalRecord, BoundWorkspace, EngineAdapter, EngineEvent, EngineName, FusionOverrides, ImageAttachment,
  CollabOverrides, ProviderSource, QueuedMessageSummary, ResolvedImageAttachment, SessionHandle, SessionSpec, ThreadInteractionMode, ThreadItemRecord,
  ThreadPermissionMode, ThreadRecord, WorkerRecord, ContextAttachment, WorkspaceMode,
} from "./types.js";
export class ThreadManager {
  private readonly active = new Map<string, ActiveThread>();
  private readonly closing = new Map<string, Promise<void>>();
  private readonly consumers = new Set<Promise<void>>();
  private readonly imageAborts = new Map<string, AbortController>();
  private readonly imageQueues = new Map<string, PendingMessage[]>();
  private readonly suggestions = new Map<string, string>();
  private readonly unsubEvents: () => void;
  private stopping = false;

  constructor(private readonly options: ThreadManagerOptions) {
    this.unsubEvents = options.db.onEvent((event) => {
      if (event.type !== "approval.pending" && event.type !== "approval.decided") return;
      if (!event.worker_id) return;
      const resolved = this.options.resolveWorkerThread?.(event.worker_id);
      const thread = this.byWorkerId(event.worker_id) ?? (resolved ? this.options.db.get<ThreadRecord>("thread", resolved) : undefined);
      if (!thread) return;
      const approvalId = String(event.payload.approval_id ?? "");
      const approval = this.options.db.get<ApprovalRecord>("approval", approvalId);
      if (!approval) return;
      this.options.db.upsertThreadItemWithEvent(thread.id, `approval:${approval.id}`, "approval", {
        approval_id: approval.id, kind: approval.kind, request: approval.request,
        state: approval.state, decided_by: approval.decided_by, decision: approval.decision,
      }, { worker_id: thread.worker_id });
    });
  }

  recover(): void {
    for (const thread of this.options.db.list<ThreadRecord>("thread")) {
      if (["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(thread.status)) {
        thread.status = "IDLE";
        thread.updated_at = new Date().toISOString();
        const item = this.options.db.appendThreadItem(thread.id, "notice", { kind: "interrupted", message: "守护进程已重启，中断的回合已复位，可继续发送消息。" });
        this.saveThread(thread, "thread.recovered", { item });
      }
    }
    for (const threadId of this.options.db.listQueuedThreadIds()) {
      const thread = this.options.db.get<ThreadRecord>("thread", threadId);
      const items = this.options.db.listThreadQueue(threadId);
      if (!thread || items.length === 0) continue;
      if (thread.status === "ARCHIVED") {
        this.options.db.clearThreadQueue(threadId);
        continue;
      }
      this.options.db.upsertThreadItemWithEvent(threadId, "notice:queued_recovered", "notice", {
        kind: "queued_recovered", count: items.length,
        message: `守护进程已重启，保留了 ${items.length} 条未发送排队消息，可点击「继续发送队列」继续执行。`,
      }, { worker_id: thread.worker_id });
      this.options.db.append("thread.queue", { thread_id: threadId, queued_messages: queueSummaries(items) }, { worker_id: thread.worker_id });
    }
  }

  private hasDefaultProject(): boolean { return this.options.hasDefaultProject !== false; }

  private fallbackProject(): string { return this.hasDefaultProject() ? this.options.paths.project : ""; }

  list(includeArchived = false): ThreadRecord[] {
    const fallback = this.fallbackProject();
    return this.options.db.list<ThreadRecord>("thread")
      .filter((item) => includeArchived || item.status !== "ARCHIVED")
      .map((item) => normalizeThreadRecord(item, fallback))
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  recentWorkspaces(): Promise<BoundWorkspace[]> {
    return listRecentWorkspaces(this.options.db, this.options.paths, this.hasDefaultProject());
  }

  async removeRecentWorkspace(rawPath: string): Promise<BoundWorkspace[]> {
    const trimmed = rawPath.trim();
    if (trimmed) {
      this.options.db.delete("workspace", trimmed);
      try {
        const real = realpathSync(trimmed);
        if (real !== trimmed) this.options.db.delete("workspace", real);
      } catch { /* ignore */ }
    }
    return this.recentWorkspaces();
  }

  get(id: string): { thread: ThreadRecord; items: ThreadItemRecord[]; pending_approvals: ApprovalRecord[]; queued_messages: QueuedMessageSummary[] } {
    const thread = normalizeThreadRecord(this.requireThread(id), this.fallbackProject());
    const items = this.options.db.listThreadItems(id);
    const pending = this.options.approvals.pending().filter((item) => item.worker_id === thread.worker_id || this.options.resolveWorkerThread?.(item.worker_id) === thread.id);
    const memoryQueue = this.imageAborts.has(id) ? this.imageQueues.get(id) : this.active.get(id)?.queue;
    const suggestion = this.suggestions.get(id);
    return { thread, items, pending_approvals: pending, queued_messages: queueSummaries(memoryQueue ?? this.options.db.listThreadQueue(id)), ...(suggestion ? { prompt_suggestion: suggestion } : {}) };
  }

  async create(input: {
    engine?: EngineName;
    provider_source?: ProviderSource;
    provider_id?: string;
    magpie_base_url?: string;
    model?: string;
    effort?: string;
    project_root?: string;
    workspace_mode?: WorkspaceMode;
    title?: string;
    interaction_mode?: ThreadInteractionMode;
    permission_mode?: ThreadPermissionMode;
    collab_overrides?: CollabOverrides;
    fusion_overrides?: FusionOverrides;
  }): Promise<ThreadRecord> {
    const interactionMode: ThreadInteractionMode = input.interaction_mode === "plan" || input.interaction_mode === "collab" || input.interaction_mode === "fusion" ? input.interaction_mode : "code";
    const requestedMode: WorkspaceMode = input.workspace_mode ?? "project";
    if (requestedMode === "none" && (interactionMode === "collab" || interactionMode === "fusion")) {
      throw new Error("自由对话未绑定工作目录，不支持 Tandem 或 Ensemble 模式");
    }
    const fusionOverrides = normalizeFusionOverrides(input.fusion_overrides);
    const fusionLead = interactionMode === "fusion" && this.options.resolveFusionConfig
      ? this.options.resolveFusionConfig({ ...(fusionOverrides ? { fusion_overrides: fusionOverrides } : {}) } as ThreadRecord).lead
      : undefined;
    const engine = fusionLead?.engine ?? input.engine ?? this.defaultEngine();
    this.adapter(engine);
    const providerSource: ProviderSource = fusionLead?.provider_source ?? (input.provider_source === "magpie" || input.provider_source === "custom" ? input.provider_source : "native");
    const providerId = fusionLead ? fusionLead.provider_id : input.provider_id;
    const magpieBaseUrl = fusionLead ? fusionLead.magpie_base_url : input.magpie_base_url;
    const model = fusionLead ? fusionLead.model : input.model;
    const effort = fusionLead ? fusionLead.effort : input.effort;
    assertEngineProviderSource(engine, providerSource);
    const id = `th-${Date.now()}-${randomUUID().slice(0, 6)}`;
    const mode: WorkspaceMode = requestedMode === "none" ? "none" : (interactionMode === "collab" ? "project" : requestedMode);
    let projectRoot: string | undefined;
    let isGit = false;
    let baseCommit = "";
    let cwd: string;
    let branch: string | undefined;
    if (mode === "none") {
      cwd = projectPath(this.options.paths.runtime, `chats/${id}`);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
    } else {
      projectRoot = resolveThreadProjectRoot(input.project_root, this.options.paths, this.hasDefaultProject());
      isGit = await isGitRepository(projectRoot);
      baseCommit = isGit ? (await tryCurrentCommit(projectRoot)) ?? "" : "";
      cwd = projectRoot;
      if (mode === "worktree") {
        if (!isGit) throw new Error("Worktree 模式要求所选目录是 Git 仓库");
        if (!baseCommit) throw new Error("该 Git 仓库还没有任何提交，请先完成首次提交后再使用 Worktree 模式");
        branch = `tomia/thread/${id}`;
        cwd = projectPath(this.options.paths.worktrees, `threads/${id}`);
        await createWorktree(projectRoot, cwd, branch, baseCommit);
      }
    }
    const collabOverrides = normalizeCollabOverrides(input.collab_overrides);
    const now = new Date().toISOString();
    const workerId = `tw-${id}`;
    const permissionMode: ThreadPermissionMode = input.permission_mode === "auto" ? "auto" : "ask";
    const worker: WorkerRecord = {
      id: workerId, run_id: "interactive", role: interactionMode === "fusion" ? "fusion:lead" : "interactive", engine,
      ...(model ? { model } : {}),
      status: "IDLE", worktree: cwd, sandbox: "L1", read_only: interactionMode === "plan" || mode === "none", permission_mode: permissionMode, compacted_count: 0, leases: {},
    };
    const thread: ThreadRecord = {
      id, title: input.title?.trim() || "新会话", engine,
      provider_source: providerSource,
      ...(providerId ? { provider_id: providerId } : {}),
      ...(providerSource === "magpie" && magpieBaseUrl ? { magpie_base_url: magpieBaseUrl } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(projectRoot ? { project_root: projectRoot } : {}),
      is_git: isGit,
      interaction_mode: interactionMode, permission_mode: permissionMode,
      workspace_mode: mode, cwd, ...(branch ? { branch } : {}), base_commit: baseCommit,
      worker_id: workerId, status: "IDLE",
      ...(collabOverrides ? { collab_overrides: collabOverrides } : {}),
      ...(fusionOverrides ? { fusion_overrides: fusionOverrides } : {}),
      created_at: now, updated_at: now,
    };
    const defaultProject = safeDefaultProjectPath(this.options.paths, this.hasDefaultProject());
    this.options.db.transaction(() => {
      const isDefaultProject = Boolean(projectRoot && defaultProject && (projectRoot === defaultProject || projectRoot === this.options.paths.project));
      if (projectRoot && (isDefaultProject || !isEphemeralWorkspacePath(projectRoot))) {
        const bound: BoundWorkspace = { path: projectRoot, name: basename(projectRoot) || projectRoot, is_git: isGit, last_used_at: now };
        this.options.db.put("workspace", bound.path, bound);
      }
      this.options.db.put("worker", worker.id, worker);
      this.options.db.put("thread", thread.id, thread);
      this.options.db.append("thread.created", { thread_id: thread.id, engine, provider_source: providerSource, ...(projectRoot ? { project_root: projectRoot } : {}), workspace_mode: mode }, { worker_id: workerId });
    });
    this.options.log.info("thread.created", { thread_id: id, engine, provider_source: providerSource, ...(projectRoot ? { project_root: projectRoot } : {}), workspace_mode: mode, cwd });
    return thread;
  }

  rename(id: string, title: string): ThreadRecord {
    const clean = title.trim();
    if (!clean) throw new Error("Thread title cannot be empty");
    const thread = this.requireThread(id);
    thread.title = clean.slice(0, 120);
    thread.updated_at = new Date().toISOString();
    this.saveThread(thread, "thread.updated");
    return thread;
  }

  async configure(id: string, input: ThreadConfigureInput): Promise<{ thread: ThreadRecord; item?: ThreadItemRecord }> {
    const thread = normalizeThreadRecord(this.requireThread(id), this.fallbackProject());
    if (thread.status === "ARCHIVED") throw new Error(`Thread is archived: ${id}`);
    const nextMode: ThreadInteractionMode = input.interaction_mode === "plan" || input.interaction_mode === "code" || input.interaction_mode === "collab" || input.interaction_mode === "fusion" ? input.interaction_mode : (thread.interaction_mode ?? "code");
    const fusionOverridesProvided = input.fusion_overrides !== undefined;
    const nextFusionOverrides = normalizeFusionOverrides(input.fusion_overrides);
    const fusionOverridesChanged = fusionOverridesProvided && JSON.stringify(nextFusionOverrides ?? null) !== JSON.stringify(thread.fusion_overrides ?? null);
    const prevFusionConfig = (thread.interaction_mode ?? "code") === "fusion" && this.options.resolveFusionConfig ? this.options.resolveFusionConfig(thread) : undefined;
    const nextFusionConfig = nextMode === "fusion" && this.options.resolveFusionConfig
      ? this.options.resolveFusionConfig({ ...thread, fusion_overrides: fusionOverridesProvided ? nextFusionOverrides : thread.fusion_overrides })
      : undefined;
    const target = resolveConfigureTarget(thread, input, nextMode, nextFusionConfig);
    assertEngineProviderSource(target.engine, target.provider_source);
    if (thread.workspace_mode === "none" && (target.interaction_mode === "collab" || target.interaction_mode === "fusion")) {
      throw new Error("自由对话未绑定工作目录，不支持切换为 Tandem 或 Ensemble 模式");
    }
    if (target.interaction_mode === "collab" && thread.workspace_mode === "worktree") {
      throw new Error("Worktree 会话不支持切换为 Ensemble 模式，请新建本地目录会话");
    }
    const overridesProvided = input.collab_overrides !== undefined;
    const nextOverrides = normalizeCollabOverrides(input.collab_overrides);
    const overridesChanged = overridesProvided && JSON.stringify(nextOverrides ?? null) !== JSON.stringify(thread.collab_overrides ?? null);
    const coreSame = configureCoreSame(thread, target);
    if (coreSame && !fusionOverridesChanged && target.permission_mode !== (thread.permission_mode ?? "ask")) {
      if (overridesChanged) {
        thread.collab_overrides = nextOverrides;
        thread.updated_at = new Date().toISOString();
        this.saveThread(thread, "thread.updated");
      }
      return { thread: this.setPermissionMode(id, target.permission_mode) };
    }
    if (coreSame && target.permission_mode === (thread.permission_mode ?? "ask") && !fusionOverridesChanged) {
      if (overridesChanged) { thread.collab_overrides = nextOverrides; thread.updated_at = new Date().toISOString(); this.saveThread(thread, "thread.updated"); }
      return { thread };
    }

    const active = this.active.get(id);
    if (active?.running || ["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(thread.status)) {
      throw new Error("当前回合正在执行或等待确认，请先停止或处理后再切换模型");
    }
    this.adapter(target.engine);
    const sidekickChanged = Boolean(prevFusionConfig && (!nextFusionConfig || sidekickProfileSignature(prevFusionConfig.sidekick, prevFusionConfig.sidekick_tier) !== sidekickProfileSignature(nextFusionConfig.sidekick, nextFusionConfig.sidekick_tier)));
    if (sidekickChanged) await this.options.onFusionResetSidekick?.(id, true);
    const magpieModels = this.options.getDiscovery?.()?.magpie.models ?? [];
    const plan = analyzeConfigureSession(thread, target, magpieModels, this.options.providers);
    const { nextDiscovered, nextIsImage, prevIsImage, crossSession, prevContextTokens, sessionReset } = plan;
    const remainingActive = this.active.get(id);
    const prevMode = thread.interaction_mode ?? "code";
    const hotPatch = buildHotUpdatePatch(thread, target);
    const nextModeReminder = thread.workspace_mode === "none" && nextMode !== "plan" ? undefined : resolveNextModeReminder({ prevMode, nextMode, current: thread.pending_mode_reminder, hasPriorContext: Boolean(thread.engine_session_ref || thread.needs_context_handoff || this.options.db.listThreadItems(id).some((item) => item.kind === "user" || item.kind === "assistant")) });
    const hotUpdated = await tryHotUpdateActiveSession({
      ...(remainingActive ? { active: remainingActive } : {}), sessionReset, nextIsImage, prevIsImage,
      sameUpstream: plan.prevUpstream === plan.nextUpstream, prevMode, nextMode,
      canHotUpdate: hotPatch.canHotUpdate, patch: hotPatch.patch, nextModeReminder,
    });
    if (!hotUpdated && remainingActive && !nextIsImage) this.closeActiveInBackground(id, remainingActive);
    if (sessionReset) {
      thread.engine_session_ref = undefined;
      thread.needs_context_handoff = plan.crossUpstreamCompact || this.options.db.listThreadItems(id).some((row) => row.kind === "user" || row.kind === "assistant");
    }
    applyConfigureTarget(this.options.db, thread, target, { overridesProvided, ...(nextOverrides ? { nextOverrides } : {}), fusionOverridesProvided, ...(nextFusionOverrides ? { nextFusionOverrides } : {}) });
    thread.pending_mode_reminder = nextModeReminder;
    if (thread.usage) thread.usage = usageAfterConfigureReset(thread.usage, sessionReset, nextDiscovered?.context_window);
    thread.updated_at = new Date().toISOString();

    let message = formatConfigureNotice(thread);
    if (plan.crossUpstreamCompact) message += `。跨上游切换大上下文（约 ${Math.round(prevContextTokens / 1000)}K），已重置会话，下轮将自动注入结构化交接上下文`;
    const notice = upsertConfigureNotice(this.options.db, id, message);
    this.saveThread(thread, "thread.item", { thread_id: id, item: notice });
    this.options.log.info("thread.configured", { thread_id: id, engine: thread.engine, provider_source: target.provider_source, model: thread.model, effort: thread.effort, cross_session: crossSession, interaction_mode: nextMode, hot_updated: hotUpdated, pending_mode_reminder: nextModeReminder });
    return { thread, item: notice };
  }

  async archive(id: string): Promise<ThreadRecord> {
    const thread = this.requireThread(id);
    const active = this.active.get(id);
    if (active) {
      await active.adapter.close(active.handle);
      this.active.delete(id);
    }
    await this.closing.get(id);
    await this.options.onFusionResetSidekick?.(id, false);
    this.options.onAssistantThreadArchived?.(id);
    this.imageAborts.get(id)?.abort();
    this.imageQueues.delete(id);
    this.options.db.clearThreadQueue(id);
    const repoRoot = thread.project_root || this.options.paths.project;
    if (!thread.pipeline_task_id && thread.workspace_mode === "worktree" && thread.cwd && thread.cwd !== repoRoot) {
      await removeWorktree(repoRoot, thread.cwd);
    }
    thread.status = "ARCHIVED";
    thread.updated_at = new Date().toISOString();
    const worker = this.options.db.get<WorkerRecord>("worker", thread.worker_id);
    if (worker) {
      worker.status = "ARCHIVED";
      this.options.db.put("worker", worker.id, worker);
    }
    this.saveThread(thread, "thread.archived");
    this.options.log.info("thread.archived", { thread_id: id });
    return thread;
  }

  async send(id: string, input: { text: string; images?: ImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[]; delivery?: "queue" | "steer" | "interrupt" }): Promise<{ thread: ThreadRecord; item: ThreadItemRecord; delivery: string; reason?: string }> {
    return sendMessageOp(this.queueHost(), id, input);
  }

  setPermissionMode(id: string, mode: ThreadPermissionMode): ThreadRecord {
    const thread = this.requireThread(id);
    if (thread.status === "ARCHIVED") throw new Error(`Thread is archived: ${id}`);
    thread.permission_mode = mode === "auto" ? "auto" : "ask";
    thread.updated_at = new Date().toISOString();
    const worker = this.options.db.get<WorkerRecord>("worker", thread.worker_id);
    if (worker) {
      worker.permission_mode = thread.permission_mode;
      this.options.db.put("worker", worker.id, worker);
    }
    this.saveThread(thread, "thread.updated");
    this.options.onFusionPermissionChanged?.(id, thread.permission_mode);
    this.options.onAssistantPermissionChanged?.(id, thread.permission_mode);
    const autoResolved = thread.permission_mode === "auto" ? this.options.approvals.reevaluatePendingForWorker(thread.worker_id) : 0;
    this.options.log.info("thread.permission", { thread_id: id, permission_mode: thread.permission_mode, auto_resolved: autoResolved });
    return thread;
  }

  cancelQueued(id: string, messageId: string): { removed: QueuedMessageSummary | null; queued_messages: QueuedMessageSummary[] } {
    return cancelQueuedOp(this.queueHost(), id, messageId);
  }

  async promoteQueued(id: string, messageId: string): Promise<{ queued_messages: QueuedMessageSummary[] }> {
    return promoteQueuedOp(this.queueHost(), id, messageId);
  }

  async resumeQueue(id: string): Promise<{ started: boolean; queued_messages: QueuedMessageSummary[] }> {
    return resumeQueueOp(this.queueHost(), id);
  }

  async resumeQueueIfIdle(id: string): Promise<boolean> {
    const thread = this.options.db.get<ThreadRecord>("thread", id);
    if (!thread || thread.status !== "IDLE") return false;
    if (this.active.get(id)?.running || this.imageAborts.has(id)) return false;
    const queue = loadPersistedThreadQueue(this.options.db, this.options.artifacts, this.options.log, id);
    const first = queue.shift();
    if (!first) return false;
    persistThreadQueue(this.options.db, id, queue);
    this.emitQueueState(id, queue);
    await this.startTurn(thread, first, queue);
    return true;
  }

  async switchModelAndRetry(id: string, input: Parameters<ThreadManager["configure"]>[1]): Promise<{ thread: ThreadRecord; item?: ThreadItemRecord }> {
    const existing = normalizeThreadRecord(this.requireThread(id), this.fallbackProject());
    if (existing.status === "ARCHIVED") throw new Error(`Thread is archived: ${id}`);
    const activeBefore = this.active.get(id);
    if (activeBefore?.running || this.imageAborts.has(id) || ["RUNNING", "WAITING_APPROVAL", "WAITING_INPUT"].includes(existing.status)) {
      throw new Error("当前回合正在执行或等待确认，请停止后再切换模型续跑");
    }
    const items = this.options.db.listThreadItems(id);
    const lastUser = [...items].reverse().find((item) => item.kind === "user");
    if (!lastUser) throw new Error("没有可续跑的用户消息");
    const hadError = existing.status === "ERROR";
    const configured = await this.configure(id, input);
    const activeNow = this.active.get(id);
    if (hadError && activeNow) {
      await activeNow.adapter.close(activeNow.handle);
      this.active.delete(id);
    }
    const thread = this.requireThread(id);
    if (hadError) thread.engine_session_ref = undefined;
    thread.needs_context_handoff = true;
    thread.error = undefined;
    thread.updated_at = new Date().toISOString();
    this.saveThread(thread, "thread.updated");
    const text = String(lastUser.data.text ?? "");
    const rawImages = Array.isArray(lastUser.data.images) ? lastUser.data.images as ImageAttachment[] : [];
    const images: ResolvedImageAttachment[] = [];
    for (const image of rawImages) {
      try {
        images.push({ ...image, local_path: this.options.artifacts.pathFor(image.uri) });
      } catch (error) {
        this.options.log.warn("thread.retry.image_missing", { thread_id: id, uri: image.uri, error: errorMessage(error) });
      }
    }
    await this.startTurn(thread, { text, ...(images.length ? { images } : {}) });
    return { thread: this.requireThread(id), ...(configured.item ? { item: configured.item } : {}) };
  }

  private emitQueueState(threadId: string, queue: Array<{ id: string; text: string; created_at: string; images?: ImageAttachment[] }>): void {
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    this.options.db.append("thread.queue", { thread_id: threadId, queued_messages: queueSummaries(queue) }, ...(thread ? [{ worker_id: thread.worker_id }] : []));
  }

  private async applyHandoff(thread: ThreadRecord, promptText: string): Promise<string> {
    return applyHandoffPrompt(this.host(), thread, promptText);
  }

  enqueue(active: ActiveThread, threadId: string, message: { text: string; images?: ResolvedImageAttachment[] }, front = false): void {
    enqueuePending(this.host(), active, threadId, message, front);
  }

  async reapIdleSessions(now = Date.now()): Promise<number> { return reapIdleSessionsOp(this.host(), now); }
  async reapStalledTurns(now = Date.now(), stallMs?: number): Promise<number> { return reapStalledTurnsOp(this.host(), now, stallMs); }
  liveSnapshots(): Record<string, LiveStreamSnapshot> { return buildLiveSnapshotsOp(this.host()); }

  async nativeCompact(id: string, focus?: string): Promise<{ thread: ThreadRecord; summary?: string }> {
    await this.closing.get(id);
    return nativeCompactOp(this.host(), id, focus);
  }

  async generateHotHandoffSummary(id: string, options: { focus?: string; explicit?: boolean } = {}): Promise<{ summary: string; artifactUri: string; source: string } | undefined> {
    await this.closing.get(id);
    return generateHotHandoffSummaryOp(this.host(), id, options);
  }

  private closeActiveInBackground(threadId: string, active: ActiveThread): void {
    if (this.active.get(threadId) === active) this.active.delete(threadId);
    const prev = this.closing.get(threadId);
    const task = (async () => {
      if (prev) await prev;
      try { await active.adapter.close(active.handle); }
      catch (error) { this.options.log.warn("thread.close_failed", { thread_id: threadId, engine: active.adapter.engine, error: errorMessage(error) }); }
    })().finally(() => { if (this.closing.get(threadId) === task) this.closing.delete(threadId); this.consumers.delete(task); });
    this.closing.set(threadId, task);
    this.consumers.add(task);
  }

  private host(): ThreadHostOps {
    return this as unknown as ThreadHostOps;
  }

  private queueHost(): ThreadQueueHost {
    return this as unknown as ThreadQueueHost;
  }

  async interrupt(id: string): Promise<void> {
    this.imageAborts.get(id)?.abort();
    await this.options.onFusionInterrupt?.(id);
    await this.options.onAssistantInterrupt?.(id);
    const active = this.active.get(id);
    if (!active?.running) return;
    await active.adapter.interrupt(active.handle);
  }

  async shutdown(): Promise<void> {
    this.stopping = true;
    this.unsubEvents();
    for (const controller of this.imageAborts.values()) controller.abort();
    for (const active of this.active.values()) await active.adapter.close(active.handle);
    this.active.clear();
    await Promise.allSettled([...this.consumers]);
  }

  private async startTurn(thread: ThreadRecord, input: { text: string; images?: ResolvedImageAttachment[]; attachments?: ContextAttachment[]; assistants?: string[] }, queueRest: PendingMessage[] = []): Promise<void> {
    if (input.assistants?.length && (thread.interaction_mode ?? "code") !== "fusion") {
      const dispatch = this.options.runAssistantTurn?.(thread, input.assistants, input.text, input.images, input.attachments);
      if (dispatch) void dispatch.done.catch(() => undefined);
      return;
    }
    this.suggestions.delete(thread.id);
    this.options.onSuggestion?.({ thread_id: thread.id, suggestion: null });
    const payload: PendingMessage = { id: randomUUID(), created_at: new Date().toISOString(), ...input };
    const discoveredModel = this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === thread.model);
    const customProvider = thread.provider_source === "custom" && thread.provider_id
      ? this.options.providers?.getRecord(thread.provider_id)
      : undefined;
    const customModel = customProvider?.models.find((model) => model.id === thread.model);
    const isDirectMagpieImage = thread.provider_source === "magpie" && isMagpieImageModel(thread.model, discoveredModel);
    const isDirectCustomImage = Boolean(
      thread.provider_source === "custom" && customProvider?.enabled && customProvider.protocol !== "anthropic-messages"
      && ((customModel && isCustomImageModel(customModel)) || (!customModel && isKnownImageModelId(thread.model))),
    );
    if (isDirectMagpieImage || isDirectCustomImage) {
      if (queueRest.length) {
        const merged = [...(this.imageQueues.get(thread.id) ?? [])];
        for (const item of queueRest) if (!merged.some((q) => q.id === item.id)) merged.push(item);
        this.imageQueues.set(thread.id, merged);
      }
      const controller = new AbortController();
      const turnKey = `assistant:${Date.now()}-${randomUUID().slice(0, 6)}`;
      this.imageAborts.set(thread.id, controller);
      thread.status = "RUNNING";
      thread.updated_at = new Date().toISOString();
      this.saveThread(thread, "thread.running");
      this.options.onPhase?.({ thread_id: thread.id, phase: "generating_image" });
      const baseUrl = isDirectCustomImage && customProvider
        ? customProvider.base_url
        : (thread.magpie_base_url || resolveMagpieBaseUrl(resolveMagpieConfigDir(), this.options.providers?.getEngineSettings().magpie_url_override));
      const apiKey = isDirectCustomImage && customProvider ? (this.options.providers?.getSecret(customProvider.id) ?? "") : undefined;
      const headers = isDirectCustomImage && customProvider ? customProvider.headers : undefined;
      const sourceLabel = isDirectCustomImage && customProvider ? customProvider.name : "Magpie";
      const promise = (async () => {
        try {
          await executeDirectImageTurn({
            db: this.options.db,
            log: this.options.log,
            thread,
            turnKey,
            prompt: payload.text || "请根据附带的图片生成或编辑图片。",
            ...(payload.images?.length ? { inputImages: payload.images } : {}),
            baseUrl,
            ...(apiKey !== undefined ? { apiKey } : {}),
            ...(headers ? { headers } : {}),
            sourceLabel,
            ...(discoveredModel ? { discovered: discoveredModel } : {}),
            artifacts: this.options.artifacts,
            signal: controller.signal,
          });
        } finally {
          this.imageAborts.delete(thread.id);
        }
        const queue = this.imageQueues.get(thread.id) ?? [];
        const next = queue.shift();
        if (queue.length === 0) this.imageQueues.delete(thread.id);
        persistThreadQueue(this.options.db, thread.id, queue);
        this.emitQueueState(thread.id, queue);
        const latest = this.options.db.get<ThreadRecord>("thread", thread.id);
        if (next && latest && !this.stopping) await this.startTurn(latest, next);
      })().finally(() => { this.consumers.delete(promise); });
      this.consumers.add(promise);
      return;
    }
    if (thread.provider_source !== "magpie" && thread.provider_source !== "custom" && isKnownImageModelId(thread.model)) {
      throw new Error("当前生图模型不支持原生直连，请切换为文本对话模型（由对话 Agent 自动调用生图工具）或切换至 Magpie / 自定义供应商渠道");
    }
    await this.closing.get(thread.id);
    const adapter = this.adapter(thread.engine);
    let active = this.active.get(thread.id);
    const coldStart = !active;
    this.options.onPhase?.({ thread_id: thread.id, phase: coldStart ? "starting" : "thinking" });
    let promptText = payload.text || "请查看附带的图片并协助处理。";
    const relay = this.options.takeAssistantRelay?.(thread.id);
    if (relay) promptText = `${relay}\n\n[Current request]\n${promptText}`;
    if (input.assistants?.length && this.options.buildAssistantDirective) promptText = `${this.options.buildAssistantDirective(input.assistants)}\n\n${promptText}`;
    if (!active) {
      const spec = this.sessionSpec(thread);
      let handle: SessionHandle;
      if (thread.engine_session_ref) {
        if (shouldSuggestColdResumeCompact(thread)) {
          this.options.db.upsertThreadItemWithEvent(thread.id, "notice:cold_resume_hint", "notice", { kind: "context_hint", message: `当前长会话（约 ${Math.round((thread.usage?.context_tokens ?? 0) / 1000)}K tokens）距上次对话已超过 2 小时，如需节省冷预填充开销可先执行 /compact` }, { worker_id: thread.worker_id });
        }
        try {
          handle = await adapter.resume(thread.engine_session_ref, spec);
        } catch (error) {
          this.options.log.warn("thread.resume.fallback", { thread_id: thread.id, error: errorMessage(error) });
          promptText = await this.applyHandoff(thread, promptText);
          handle = await adapter.open({ ...spec, engineSessionRef: undefined });
        }
      } else {
        if (thread.needs_context_handoff) {
          promptText = await this.applyHandoff(thread, promptText);
        }
        handle = await adapter.open(spec);
      }
      active = { handle, adapter, running: false, turnKey: "", text: "", openTools: new Map(), openToolsById: new Map(), toolCounter: 0, segmentIndex: 0, segmentText: "", flushedSegments: [], toolStartTimes: new Map(), thinkingIndex: 0, thinkingText: "", toolOutputBuffers: new Map(), startedAt: 0, pausedMs: 0, pendingApprovals: 0, deltaChars: 0, images: [], queue: [], skipLowCacheOnce: true, lastActivityAt: Date.now(), pendingModeReminder: thread.pending_mode_reminder ?? ((thread.interaction_mode ?? "code") === "plan" ? "plan" : thread.workspace_mode !== "none" && (thread.engine_session_ref || thread.needs_context_handoff) ? "code" : undefined) };
      this.active.set(thread.id, active);
      this.trackConsumer(thread.id, active);
    }
    for (const item of queueRest) if (!active.queue.some((q) => q.id === item.id)) active.queue.push(item);
    resetActiveTurnState(active, `assistant:${Date.now()}-${randomUUID().slice(0, 6)}`);
    active.beforeTreeOid = thread.workspace_mode !== "none" && thread.interaction_mode !== "plan" && thread.cwd ? await captureWorkingTreeOid(thread.cwd, this.options.paths.runtime).catch((error) => { this.options.log.warn("thread.snapshot.failed", { thread_id: thread.id, error: errorMessage(error) }); return undefined; }) : undefined;
    thread.status = "RUNNING";
    thread.updated_at = new Date().toISOString();
    this.saveThread(thread, "thread.running", { cold_start: coldStart });
    if (active.pendingModeReminder) {
      promptText = prependModeReminder(promptText, active.pendingModeReminder);
    }
    const modeReminder = active.pendingModeReminder;
    active.lastActivityAt = Date.now();
    active.lastUserImages = payload.images?.length ? payload.images : undefined;
    const attachmentBlock = formatAttachmentsForPrompt(payload.attachments, this.options.artifacts);
    const receipt = await adapter.sendTurn(active.handle, {
      text: attachmentBlock ? `${attachmentBlock}\n\n${promptText}` : promptText,
      messageId: randomUUID(),
      ...(payload.images?.length ? { images: payload.images } : {}),
    });
    if (!receipt.accepted) {
      active.running = false;
      thread.status = "ERROR";
      thread.error = receipt.reason ?? "Engine rejected turn";
      this.saveThread(thread, "thread.failed", { error: thread.error });
      throw new Error(`Engine rejected turn for thread ${thread.id}: ${thread.error}`);
    }
    acknowledgeModeReminder(this.options.db, thread.id, active, modeReminder);
  }

  private trackConsumer(threadId: string, active: ActiveThread): void {
    const promise = (async () => {
      try {
        for await (const event of active.adapter.events(active.handle)) {
          await this.onEngineEvent(threadId, active, event);
        }
      } catch (error) {
        if (this.stopping) return;
        this.options.log.error("thread.events.failed", { thread_id: threadId, error: errorMessage(error) });
        const thread = this.options.db.get<ThreadRecord>("thread", threadId);
        if (thread && thread.status !== "ARCHIVED") {
          closeToolsUtil(this.options.db, threadId, active, "interrupted");
          active.running = false;
          thread.status = "ERROR";
          thread.error = errorMessage(error);
          this.saveThread(thread, "thread.failed", { error: thread.error });
        }
      }
    })().finally(() => { this.consumers.delete(promise); });
    this.consumers.add(promise);
  }

  private async onEngineEvent(threadId: string, active: ActiveThread, event: EngineEvent): Promise<void> {
    active.lastActivityAt = Date.now();
    const thread = this.options.db.get<ThreadRecord>("thread", threadId);
    if (!thread) return;
    if (event.type === "session.opened") {
      thread.engine_session_ref = event.ref;
      this.saveThread(thread, "thread.session_opened", { ref: event.ref });
      this.options.onPhase?.({ thread_id: threadId, phase: "thinking" });
      return;
    }
    if (event.type === "turn.started") {
      this.options.onPhase?.({ thread_id: threadId, phase: "thinking" });
      return;
    }
    if (event.type === "turn.status") {
      active.inRetry = false;
      this.options.onPhase?.({ thread_id: threadId, phase: event.phase });
      return;
    }
    if (event.type === "turn.retrying" || event.type === "rate_limited" || event.type === "diagnostic") {
      handleTransientEngineEvent(this.options, thread, active, event);
      return;
    }
    if (event.type === "reasoning.delta") {
      active.inRetry = false;
      active.thinkingStartedAt ??= Date.now();
      active.thinkingText += event.text;
      this.options.onThinkingDelta?.({ thread_id: threadId, delta: event.text, started_at: active.thinkingStartedAt });
      return;
    }
    if (event.type === "reasoning.completed") {
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id, event.text, event.durationMs);
      return;
    }
    if (event.type === "tool.output") {
      let key: string | undefined;
      if (event.toolCallId) key = active.openToolsById.get(event.toolCallId)?.key;
      if (!key && event.name) key = active.openTools.get(event.name)?.at(-1);
      if (!key) key = [...active.openTools.values()].at(-1)?.at(-1);
      if (key) {
        const buffered = (active.toolOutputBuffers.get(key) ?? "") + event.delta;
        active.toolOutputBuffers.set(key, buffered.slice(-16000));
        this.options.onToolOutput?.({ thread_id: threadId, item_key: key, delta: event.delta });
      }
      return;
    }
    if (event.type === "message.image") {
      const image = storeBase64Image(event.data, event.mimeType, this.options.artifacts, "assistant", event.alt);
      if (image && !active.images.some((item) => item.uri === image.uri)) active.images.push(image);
      if (!image) this.options.log.warn("thread.image.invalid", { thread_id: threadId });
      return;
    }
    if (event.type === "message.delta") {
      active.inRetry = false;
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id);
      const now = Date.now();
      if (active.firstDeltaAt === undefined) active.firstDeltaAt = netTimestamp(active, now);
      active.deltaChars += event.text.length;
      active.text += event.text;
      active.segmentText += event.text;
      this.options.onDelta?.({ thread_id: threadId, delta: event.text });
      return;
    }
    if (event.type === "tool.started") {
      if (active.inRetry) {
        active.inRetry = false;
        this.options.onPhase?.({ thread_id: threadId, phase: "thinking" });
      }
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id);
      flushAssistantUtil(this.options.db, this.options.artifacts, threadId, active, thread.worker_id);
      const key = event.toolCallId ? `tool:${active.turnKey}:${event.toolCallId}` : `tool:${active.turnKey}:${++active.toolCounter}`;
      active.toolStartTimes.set(key, Date.now());
      if (event.toolCallId) active.openToolsById.set(event.toolCallId, { name: event.name, key });
      const list = active.openTools.get(event.name) ?? [];
      list.push(key);
      active.openTools.set(event.name, list);
      this.options.db.upsertThreadItemWithEvent(threadId, key, "tool", {
        name: event.name, status: "running", started_at: new Date().toISOString(), ...extractToolStartMeta(event.name, event.input, thread.cwd), input_preview: previewJson(event.input),
      }, { worker_id: thread.worker_id });
      return;
    }
    if (event.type === "tool.completed") {
      let key: string | undefined;
      if (event.toolCallId) {
        const tracked = active.openToolsById.get(event.toolCallId);
        if (tracked) {
          key = tracked.key;
          active.openToolsById.delete(event.toolCallId);
          removeOpenToolKey(active, tracked.name, tracked.key);
        }
      }
      if (!key) {
        const list = active.openTools.get(event.name);
        key = list?.shift();
        if (list?.length === 0) active.openTools.delete(event.name);
      }
      key ??= `tool:${active.turnKey}:${++active.toolCounter}`;
      const existing = this.options.db.listThreadItems(threadId).find((row) => row.item_key === key);
      const name = event.name === "tool" && typeof existing?.data.name === "string" ? existing.data.name : event.name;
      const started = active.toolStartTimes.get(key);
      active.toolStartTimes.delete(key);
      const durationMs = started === undefined ? undefined : Date.now() - started;
      const completeMeta = extractToolCompleteMeta(name, event.output, existing?.data ?? {}, thread.cwd, durationMs);
      if (!completeMeta.output_text) {
        const buffered = active.toolOutputBuffers.get(key);
        if (buffered) completeMeta.output_text = buffered.slice(-4000);
      }
      active.toolOutputBuffers.delete(key);
      this.options.db.upsertThreadItemWithEvent(threadId, key, "tool", {
        ...(existing?.data ?? { name, summary: name }),
        ...completeMeta,
        name, status: "done", output_preview: previewJson(event.output),
      }, { worker_id: thread.worker_id });
      this.options.onWorkspaceChanged?.(threadId);
      return;
    }
    if (event.type === "approval.requested" || event.type === "question.asked") {
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id);
      flushAssistantUtil(this.options.db, this.options.artifacts, threadId, active, thread.worker_id);
      void this.handleApproval(thread, active, event).catch((error) => {
        this.options.log.error("thread.approval.failed", { thread_id: threadId, error: errorMessage(error) });
      });
      return;
    }
    if (event.type === "usage.reported") {
      applyThreadUsageReport(thread, active, event.usage);
      if ((thread.interaction_mode ?? "code") === "fusion") {
        const fu = ensureFusionUsage(thread.fusion_usage);
        fu.lead.input_tokens += event.usage.input_tokens;
        fu.lead.output_tokens += event.usage.output_tokens;
        fu.lead.cost_usd += event.usage.cost_usd ?? 0;
        if (event.usage.cached_input_tokens !== undefined) fu.lead.cached_input_tokens = (fu.lead.cached_input_tokens ?? 0) + event.usage.cached_input_tokens;
        if (event.usage.cache_write_input_tokens !== undefined) fu.lead.cache_write_input_tokens = (fu.lead.cache_write_input_tokens ?? 0) + event.usage.cache_write_input_tokens;
        thread.fusion_usage = fu;
      }
      this.saveThread(thread, "thread.usage", { usage: thread.usage });
      this.options.log.info("thread.usage", { thread_id: threadId, engine: thread.engine, ...thread.usage });
      return;
    }
    if (event.type === "context.compacted") {
      active.skipLowCacheOnce = true;
      active.highContextHinted = false;
      active.lowCacheAlerted = false;
      if ((active.suppressCompactNotice ?? 0) > 0) active.suppressCompactNotice = (active.suppressCompactNotice ?? 0) - 1;
      else {
        this.options.db.appendThreadItemWithEvent(threadId, "notice", { kind: "compacted", message: "对话上下文已自动压缩。" }, { worker_id: thread.worker_id });
      }
      this.options.onPhase?.({ thread_id: threadId, phase: "thinking" });
      return;
    }
    if (event.type === "message.completed") {
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id);
      if (active.segmentText.trim()) {
        active.segmentText = active.flushedSegments.length === 0 && event.text && event.text.length >= active.segmentText.length ? event.text : active.segmentText;
        flushAssistantUtil(this.options.db, this.options.artifacts, threadId, active, thread.worker_id);
      } else if (event.text.trim()) {
        const finalText = event.text.trim();
        const duplicate = active.flushedSegments.length > 0 && (
          finalText === active.lastAssistantText?.trim() ||
          finalText === active.flushedSegments.join("").trim() ||
          finalText === active.flushedSegments.join("\n\n").trim()
        );
        if (!duplicate) {
          active.segmentText = event.text;
          flushAssistantUtil(this.options.db, this.options.artifacts, threadId, active, thread.worker_id);
          if (!active.text) active.text = event.text;
        }
      }
      return;
    }
    if (event.type === "turn.failed") {
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id);
      closeToolsUtil(this.options.db, threadId, active, "interrupted");
      active.running = false;
      active.inRetry = false;
      const noticeData = buildErrorNoticePayload(this.options.db, thread, event.kind, event.message, active.retryCount ?? 0);
      const item = this.options.db.appendThreadItem(threadId, "notice", noticeData);
      thread.status = "ERROR";
      thread.error = event.message;
      thread.updated_at = new Date().toISOString();
      this.saveThread(thread, "thread.item", { thread_id: threadId, item });
      this.options.log.warn("thread.turn.failed", { thread_id: threadId, engine: thread.engine, model: thread.model, kind: event.kind, retry_attempts: active.retryCount ?? 0, consecutive_errors: noticeData.consecutive_errors, message: event.message });
      return;
    }
    if (event.type === "prompt.suggestion") {
      if (!active.running && thread.status === "IDLE" && event.suggestion.trim()) {
        const clean = event.suggestion.trim();
        this.suggestions.set(threadId, clean);
        this.options.onSuggestion?.({ thread_id: threadId, suggestion: clean });
      }
      return;
    }
    if (event.type === "turn.completed") {
      flushThinkingUtil(this.options.db, threadId, active, thread.worker_id);
      closeToolsUtil(this.options.db, threadId, active, event.outcome === "interrupted" ? "interrupted" : "done");
      flushAssistantUtil(this.options.db, this.options.artifacts, threadId, active, thread.worker_id);
      const metrics = buildTurnMetrics(thread, active);
      const snapshotPayload = thread.workspace_mode !== "none" ? await recordTurnSnapshotPayload({ db: this.options.db, artifacts: this.options.artifacts, log: this.options.log, runtimeDir: this.options.paths.runtime, threadId, turnKey: active.lastAssistantKey || active.turnKey, cwd: thread.cwd, beforeTree: active.beforeTreeOid, workerId: thread.worker_id }) : {};
      active.beforeTreeOid = undefined;
      if (active.lastAssistantKey) {
        const text = materializeFinalAssistantText(active.lastAssistantText ?? "", active, this.options.artifacts);
        const imagePayload = active.images.length ? { images: active.images } : {};
        this.options.db.upsertThreadItemWithEvent(threadId, active.lastAssistantKey, "assistant", { text, completed: true, metrics, ...imagePayload, ...snapshotPayload }, { worker_id: thread.worker_id });
      } else if (active.text || active.images.length) {
        const text = materializeFinalAssistantText(active.text, active, this.options.artifacts);
        const imagePayload = active.images.length ? { images: active.images } : {};
        this.options.db.upsertThreadItemWithEvent(threadId, active.turnKey, "assistant", { text, completed: true, metrics, ...imagePayload, ...snapshotPayload }, { worker_id: thread.worker_id });
      }
      active.running = false;
      thread.status = "IDLE";
      if ((thread.interaction_mode ?? "code") === "fusion") {
        const fu = ensureFusionUsage(thread.fusion_usage);
        fu.lead.turns += 1;
        fu.lead.duration_ms += metrics.duration_ms;
        thread.fusion_usage = fu;
      }
      thread.updated_at = new Date().toISOString();
      this.saveThread(thread, "thread.idle", { outcome: event.outcome });
      emitContextGovernanceHints(this.options.db, thread, active);
      this.options.log.info("thread.turn.completed", { thread_id: threadId, outcome: event.outcome, metrics });
      this.options.onWorkspaceChanged?.(threadId);
      const next = active.queue.shift();
      if (next) {
        persistThreadQueue(this.options.db, threadId, active.queue);
        this.emitQueueState(threadId, active.queue);
      }
      if (next && !this.stopping) await this.startTurn(thread, next);
      else if (event.outcome === "done" && (thread.interaction_mode ?? "code") !== "collab") {
        const assistantText = active.lastAssistantText || active.text;
        const predicted = predictNextPrompt({
          assistantText,
          interactionMode: thread.interaction_mode,
          workspaceMode: thread.workspace_mode,
          items: this.options.db.listThreadItems(threadId),
        });
        if (predicted) {
          this.suggestions.set(threadId, predicted);
          this.options.onSuggestion?.({ thread_id: threadId, suggestion: predicted });
        }
      }
    }
  }

  private async handleApproval(thread: ThreadRecord, active: ActiveThread, event: Extract<EngineEvent, { type: "approval.requested" | "question.asked" }>): Promise<void> {
    const turnKey = active.turnKey;
    active.pendingApprovals++;
    if (active.pendingApprovals === 1) active.pauseStartedAt = Date.now();
    try {
      if (active.pendingApprovals === 1) {
        thread.status = event.type === "question.asked" ? "WAITING_INPUT" : "WAITING_APPROVAL";
        thread.updated_at = new Date().toISOString();
        this.saveThread(thread, "thread.waiting", { request_id: event.requestId });
      }
      const decision = await this.options.approvals.request(thread.worker_id, {
        requestId: event.requestId, kind: event.type === "question.asked" ? "question" : "permission", detail: event.detail,
      });
      await active.adapter.respond(active.handle, event.requestId, decision);
    } finally {
      if (active.turnKey === turnKey) {
        active.pendingApprovals--;
        if (active.pendingApprovals === 0 && active.pauseStartedAt !== undefined) {
          active.pausedMs += Date.now() - active.pauseStartedAt;
          active.pauseStartedAt = undefined;
        }
      }
    }
    const latest = this.options.db.get<ThreadRecord>("thread", thread.id);
    if (latest && active.turnKey === turnKey && (latest.status === "WAITING_APPROVAL" || latest.status === "WAITING_INPUT")) {
      if (active.pendingApprovals === 0) {
        latest.status = "RUNNING";
        latest.updated_at = new Date().toISOString();
        this.saveThread(latest, "thread.resumed", { request_id: event.requestId });
      } else {
        const nextPending = this.options.approvals.pending()
          .filter((record) => record.worker_id === thread.worker_id)
          .sort((a, b) => a.created_at.localeCompare(b.created_at))[0];
        if (nextPending) {
          const nextStatus = nextPending.kind === "question" ? "WAITING_INPUT" : "WAITING_APPROVAL";
          if (latest.status !== nextStatus) {
            latest.status = nextStatus;
            latest.updated_at = new Date().toISOString();
            this.saveThread(latest, "thread.waiting", { request_id: nextPending.request.requestId });
          }
        }
      }
    }
  }

  private sessionSpec(thread: ThreadRecord): SessionSpec {
    const worker = this.options.db.get<WorkerRecord>("worker", thread.worker_id);
    const mcp = this.options.getInteractiveMcp?.(thread.worker_id);
    const fusionConfig = (thread.interaction_mode ?? "code") === "fusion" ? this.options.resolveFusionConfig?.(thread) : undefined;
    return buildInteractiveSessionSpec(thread, {
      ...(worker ? { worker } : {}),
      runtime: this.options.paths.runtime,
      projectRoot: thread.workspace_mode === "none" ? thread.cwd : (thread.project_root || this.options.paths.project),
      environment: this.options.config.environment,
      ...(this.options.providers ? { providers: this.options.providers } : {}),
      ...(mcp ? { mcp } : {}),
      ...(this.options.getImageTools?.(thread.worker_id) ? { imageTools: this.options.getImageTools(thread.worker_id)! } : {}),
      ...(fusionConfig ? { fusionConfig } : {}),
      ...(this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === (fusionConfig?.lead.model ?? thread.model)) ? { discoveredModel: this.options.getDiscovery?.()?.magpie.models.find((model) => model.id === (fusionConfig?.lead.model ?? thread.model))! } : {}),
      ...(fusionConfig && this.options.onSidekickRun ? { onSidekickRun: (input) => this.options.onSidekickRun!(thread.id, input) } : {}),
      ...(fusionConfig && this.options.getAssistantRoster?.() ? { assistantRoster: this.options.getAssistantRoster()! } : {}),
    });
  }

  findByWorkerId(workerId: string): ThreadRecord | undefined { return this.byWorkerId(workerId); }

  attachGeneratedImages(workerId: string, images: ImageAttachment[]): void {
    const thread = this.byWorkerId(workerId);
    if (!thread) return;
    const active = this.active.get(thread.id);
    if (!active) return;
    for (const image of images) {
      if (!active.images.some((item) => item.uri === image.uri)) active.images.push(image);
    }
  }

  setWorkerPhase(workerId: string, phase: "generating_image" | "thinking"): void {
    const thread = this.byWorkerId(workerId);
    if (!thread) return;
    this.options.onPhase?.({ thread_id: thread.id, phase });
  }

  recentImagesForWorker(workerId: string): ResolvedImageAttachment[] {
    const thread = this.byWorkerId(workerId);
    if (!thread) return [];
    const active = this.active.get(thread.id);
    if (active?.lastUserImages?.length) return active.lastUserImages;
    const items = this.options.db.listThreadItems(thread.id);
    for (let i = items.length - 1; i >= 0; i--) {
      const row = items[i];
      if (!row || (row.kind !== "user" && row.kind !== "assistant")) continue;
      const raw = Array.isArray(row.data.images) ? row.data.images as ImageAttachment[] : [];
      if (raw.length === 0) continue;
      const resolved: ResolvedImageAttachment[] = [];
      for (const img of raw) {
        if (!img?.uri) continue;
        try {
          resolved.push({ ...img, local_path: this.options.artifacts.pathFor(img.uri) });
        } catch { /* ignore missing artifact */ }
      }
      if (resolved.length > 0) return resolved;
    }
    return [];
  }

  private defaultEngine(): EngineName {
    const first = Object.values(this.options.config.pipeline.roles)[0]?.engine;
    return first ?? "codex";
  }

  private adapter(engine: string): EngineAdapter {
    const adapter = this.options.adapters.get(engine);
    if (!adapter) throw new Error(`Engine adapter unavailable: ${engine}`);
    return adapter;
  }

  private byWorkerId(workerId: string): ThreadRecord | undefined {
    return this.options.db.list<ThreadRecord>("thread").find((item) => item.worker_id === workerId);
  }

  private requireThread(id: string): ThreadRecord {
    const thread = this.options.db.get<ThreadRecord>("thread", id);
    if (!thread) throw new Error(`Thread not found: ${id}`);
    return thread;
  }

  private saveThread(thread: ThreadRecord, event: string, payload: Record<string, unknown> = {}): void {
    this.options.db.commit("thread", thread.id, thread, event, { thread_id: thread.id, ...payload }, { worker_id: thread.worker_id });
  }
}
