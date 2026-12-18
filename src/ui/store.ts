import { useSyncExternalStore } from "react";
import type {
  ApprovalRecord, AssistantRecord, BoundWorkspace, DiscoverySnapshot, EventRecord, FusionConfig, FusionOverrides, RememberRuleInput,
  CollabConfig, CollabOverrides, CollabRunRecord, CustomModelConfig, CustomProviderRecord, EngineSettingsRecord, ImageAttachment, ProviderPreset, QueuedMessageSummary, RunRecord, SafeCustomProvider, PipelineSpec, RoleSpec, TaskBrief, ThreadInteractionMode, ThreadItemRecord, ThreadPermissionMode, ThreadRecord, WorkspaceFileChange, WorkspaceMode,
} from "../types";
import { EventStream, UnauthorizedError, loginWithToken, rpc, scrubTokenFromUrl, workspaceImageUrl } from "./api";
import { isPreviewableImagePath } from "./markdown";
import { readBrowserRoute, syncBrowserUrl } from "./router";
import type { AppRoute, InspectorDoc, SettingsTab, WorkbenchRoute } from "./router";
import { reconcileBootstrapRoute, routeViewPatch } from "./storeNavigation";
import { bindDesktopFocusTarget, pickDesktopDirectory, type DesktopFocusTarget } from "./desktop";
import { checkForUpdatesAuto } from "./update";
import { applyDurableEvent, mergeThreadItem, reconcileThreadsList, refreshThreadsListOp, type StoreEventsHost } from "./storeEvents";
import { PipelineStoreController } from "./pipelineStore";
import { useStoreSelector } from "./storeHooks";
import type { ModelSelection } from "./components/ModelSelector";
export { shallowEqual, subscribeNowTick, useMediaQuery, useNowTick } from "./storeHooks";
import { applyDomTheme, formatRpcError, loadInspectorOpen, loadInspectorTab, loadPreferences, type InspectorTab, loadSavedDraftModel, loadSavedTheme, resolveBootstrapWorkspaceCandidates, resolveDraftStateWhenNoWorkspace, resolveInitialDraftModel, resolveNewThreadDraftPatch, threadConfigureInput, upsertById } from "./storeTypes";
import type {
  BootstrapResult, DirectoryBrowseResult, DraftModelSpec, StreamStats, ThemeMode, ThreadConfigureInput, ThreadCreateInput, UserPreferences, WorkerQueueMessage, WorkspaceInspectResult, WorkbenchState,
} from "./storeTypes";

export type { AppRoute, InspectorDoc, SettingsTab, WorkbenchRoute } from "./router";
export type {
  DirectoryBrowseResult, DraftModelSpec, PipelineConfigPayload, PipelineStatusPayload, PipelineTasksPayload, RunDetailPayload, RunDiffPayload,
  RunMergeResult, StreamStats, TaskDetailPayload, ThemeMode, UserPreferences, WorkerQueueMessage, WorkspaceInspectResult, WorkbenchState,
} from "./storeTypes";
export type { ActiveKind } from "./storeNavigation";

declare const __TOMIA_UI_BUILD_ID__: string | undefined;

const initialRoute = readBrowserRoute();
const initialWorkbenchRoute: WorkbenchRoute = initialRoute.view === "workbench" ? initialRoute : { view: "workbench", kind: "draft" };
const initialThreadId = initialRoute.view === "workbench" && initialRoute.kind === "thread" ? initialRoute.threadId : null;
const initialTaskId = initialRoute.view === "workbench" && initialRoute.kind === "task" ? initialRoute.taskId : null;
const initialRunId = initialRoute.view === "workbench" && (initialRoute.kind === "run" || initialRoute.kind === "task") ? initialRoute.runId ?? null : null;
const initialActiveKind = initialRoute.view === "workbench" && initialRoute.kind !== "draft" ? initialRoute.kind : "thread";

class WorkbenchStore {
  private state: WorkbenchState = {
    theme: loadSavedTheme(), auth: "loading", connection: "connecting", project: "", appliedSeq: 0,
    threads: [], unreadCompletedThreadIds: [], archivedCount: 0, archivedRevision: 0, recentWorkspaces: [], runs: [], tasks: [], workers: [], approvals: [],
    activeKind: initialActiveKind,
    activeThreadId: initialThreadId,
    activeRunId: initialRunId,
    activeTaskId: initialTaskId,
    draftWorkspace: null, draftMode: loadPreferences().defaultWorkspaceMode, draftModel: loadSavedDraftModel(),
    draftInteractionMode: loadPreferences().defaultInteractionMode, draftPermissionMode: loadPreferences().defaultPermissionMode,
    queuedByThread: {}, itemsByThread: {}, liveDeltaByThread: {}, livePhaseByThread: {}, liveThinkingByThread: {}, liveToolOutputByKey: {}, promptSuggestionByThread: {},
    filePreview: null, streamStatsByThread: {}, taskDetail: null,
    pipelineInitialized: false, pipelineStatus: null, pipelineConfig: null, pipelineTasks: null,
    runDetail: null, runDiff: null, runDiffSelectedFile: null, runReport: null, planningActive: false, plannedDraftTasks: null,
    branch: "", changes: [], selectedFile: null, diffText: "", discovery: null, discoveryLoading: false,
    collabConfig: null, collabRunsByThread: {}, draftCollabOverrides: {}, fusionConfig: null, draftFusionOverrides: {}, assistants: [], prefs: loadPreferences(), presets: [],
    route: initialRoute, lastWorkbenchRoute: initialWorkbenchRoute, lastThreadId: initialThreadId, settingsDirty: false,
    inspector: { open: loadInspectorOpen(), maximized: false, content: { kind: "diff" }, tab: loadInspectorTab() },
  };
  private readonly listeners = new Set<() => void>();
  private draftWorkspaceSeq = 0;
  private threadsVersion = 0;
  private threadsRefreshTimer?: ReturnType<typeof globalThis.setTimeout>;
  private threadReloadTimers = new Map<string, ReturnType<typeof globalThis.setTimeout>>();
  private loadThreadSeq = new Map<string, number>();
  private stream?: EventStream;
  private deltaQueue = new Map<string, string>();
  private thinkingQueue = new Map<string, { text: string; startedAt: number }>();
  private toolOutputQueue = new Map<string, string>();
  private rafScheduled = false;
  private lastStreamActivityAt = 0;
  private watchdogTimer?: number;
  private rateSamples = new Map<string, Array<{ ts: number; tokens: number }>>();
  private lastRateAt = new Map<string, number>();
  private popstateBound = false;
  private desktopFocusBound = false;
  private leaveSettingsHandler?: () => void;
  private readonly pipeline = new PipelineStoreController({
    getState: () => this.getSnapshot(),
    setState: (patch) => this.set(patch),
    selectThread: (threadId) => this.selectThread(threadId),
    refreshThreadsList: () => this.refreshThreadsList(),
    syncUrl: (route, mode) => syncBrowserUrl(route, mode),
  });

  getSnapshot = (): WorkbenchState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(partial: Partial<WorkbenchState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) listener();
  }

  setTheme(theme: ThemeMode): void {
    localStorage.setItem("tomia.theme", theme);
    applyDomTheme(theme);
    this.set({ theme });
  }

  async init(): Promise<void> {
    applyDomTheme(this.state.theme);
    scrubTokenFromUrl();
    if (typeof window !== "undefined" && !this.popstateBound) {
      this.popstateBound = true;
      window.addEventListener("popstate", () => this.applyRoute(readBrowserRoute(), "none"));
    }
    if (!this.desktopFocusBound) { this.desktopFocusBound = true; bindDesktopFocusTarget((target) => this.focusNotificationTarget(target)); }
    await this.bootstrap();
    if (this.state.auth === "ready") {
      this.startStream();
      void this.loadDiscovery(false);
      void this.loadPresets();
      void checkForUpdatesAuto();
    }
  }

  async authenticate(token: string): Promise<void> {
    this.set({ error: undefined });
    await loginWithToken(token);
    await this.bootstrap();
    if (this.state.auth === "ready") {
      this.startStream();
      void this.loadDiscovery(false);
      void this.loadPresets();
      void checkForUpdatesAuto();
    }
  }

  async bootstrap(): Promise<void> {
    try {
      const data = await rpc<BootstrapResult>("bootstrap");
      const uiBuildId = typeof __TOMIA_UI_BUILD_ID__ === "string" ? __TOMIA_UI_BUILD_ID__ : "dev";
      const buildMismatch = uiBuildId !== "dev" && data.daemon_build_id !== "dev" && data.daemon_build_id !== uiBuildId;
      const reconciled = reconcileBootstrapRoute({
        route: this.state.route,
        lastWorkbenchRoute: this.state.lastWorkbenchRoute,
        lastThreadId: this.state.lastThreadId,
        activeKind: this.state.activeKind,
        activeThreadId: this.state.activeThreadId,
        activeRunId: this.state.activeRunId,
        activeTaskId: this.state.activeTaskId,
        threads: data.threads,
        tasks: data.tasks,
        runs: data.runs,
      });
      const { route, lastWorkbenchRoute, lastThreadId, activeKind, activeThreadId, activeRunId, activeTaskId } = reconciled;
      const draft: WorkbenchRoute = { view: "workbench", kind: "draft" };
      if (reconciled.replaceRoute) syncBrowserUrl(draft, "replace");
      this.threadsVersion += 1;
      this.set({
        auth: "ready", error: buildMismatch ? "前端已更新但守护进程未重启，请运行 tomia daemon stop && tomia daemon start" : undefined,
        appVersion: data.app_version, daemonBuildId: data.daemon_build_id, buildMismatch, project: data.project, threads: reconcileThreadsList(this.state.threads, data.threads),
        archivedCount: data.archived_count ?? this.state.archivedCount, archivedRevision: this.state.archivedRevision + 1,
        recentWorkspaces: data.recent_workspaces ?? [], runs: data.runs, tasks: data.tasks, workers: data.workers ?? [], approvals: data.approvals,
        pipelineInitialized: data.pipeline_initialized ?? false, appliedSeq: data.latest_seq,
        collabConfig: data.collab_config ?? this.state.collabConfig, fusionConfig: data.fusion_config ?? this.state.fusionConfig, assistants: data.assistants ?? this.state.assistants,
        route, lastWorkbenchRoute, lastThreadId, activeKind, activeThreadId, activeRunId, activeTaskId,
      });
      if (!this.state.collabConfig) void rpc<CollabConfig>("collab.config.get").then((collabConfig) => this.set({ collabConfig })).catch(() => undefined);
      if (!this.state.fusionConfig) void rpc<FusionConfig>("fusion.config.get").then((fusionConfig) => this.set({ fusionConfig })).catch(() => undefined);
      if (!this.state.draftWorkspace?.valid) {
        let resolved: WorkspaceInspectResult | null = null;
        for (const candidate of resolveBootstrapWorkspaceCandidates(data)) {
          const inspected = await this.inspectWorkspace(candidate);
          if (inspected.valid) { resolved = inspected; break; }
        }
        if (resolved) this.set({ draftWorkspace: resolved });
        else this.set(resolveDraftStateWhenNoWorkspace(this.state.draftInteractionMode));
      }
      if (this.state.activeKind === "thread" && activeThreadId) {
        await Promise.all([this.loadThread(activeThreadId), this.refreshWorkspace(activeThreadId)]);
      } else if (this.state.activeKind === "pipeline_new") {
        await this.loadPipelineLaunchData();
      } else if (this.state.activeKind === "run" && activeRunId) {
        await Promise.all([this.loadRunDetail(activeRunId), this.loadRunDiff(activeRunId)]);
      } else if (this.state.activeKind === "task" && activeTaskId) {
        await this.loadTaskDetail(activeTaskId);
      } else {
        await this.refreshWorkspace(null);
      }
    } catch (error) {
      if (error instanceof UnauthorizedError) {
        this.stream?.stop();
        this.set({ auth: "unauthorized" });
        return;
      }
      this.set({ auth: "ready", error: error instanceof Error ? error.message : String(error) });
    }
  }

  async loadDiscovery(forceRefresh = false): Promise<void> {
    this.set({ discoveryLoading: true });
    try {
      const discovery = await rpc<DiscoverySnapshot>("providers.discover", { force_refresh: forceRefresh });
      const hasSaved = typeof localStorage !== "undefined" && Boolean(localStorage.getItem("tomia.draftModel"));
      const nextDraft = hasSaved ? this.state.draftModel : resolveInitialDraftModel(this.state.draftModel, discovery);
      this.set({ discovery, discoveryLoading: false, draftModel: nextDraft });
    } catch {
      this.set({ discoveryLoading: false });
    }
  }

  async loadPresets(): Promise<void> {
    try {
      const presets = await rpc<ProviderPreset[]>("providers.presets");
      this.set({ presets });
    } catch { /* presets unavailable before auth */ }
  }

  registerSettingsLeaveHandler(handler?: () => void): void {
    this.leaveSettingsHandler = handler;
  }

  requestCloseSettings(): void {
    if (this.leaveSettingsHandler) this.leaveSettingsHandler();
    else this.closeSettings();
  }

  openSettings(tab: SettingsTab = "general", providerId?: string): void {
    const lastWorkbenchRoute = this.state.route.view === "workbench" ? this.state.route : this.state.lastWorkbenchRoute;
    const next: AppRoute = { view: "settings", tab, ...(tab === "providers" && providerId ? { providerId } : {}) };
    this.set({ route: next, lastWorkbenchRoute, settingsDirty: false });
    syncBrowserUrl(next, "push");
    void this.loadPresets();
  }

  setSettingsTab(tab: SettingsTab, providerId?: string): void {
    const next: AppRoute = { view: "settings", tab, ...(tab === "providers" && providerId ? { providerId } : {}) };
    this.set({ route: next, settingsDirty: false });
    syncBrowserUrl(next, "push");
  }

  setSettingsProvider(providerId?: string): void {
    if (this.state.route.view !== "settings" || this.state.route.tab !== "providers") return;
    const next: AppRoute = { view: "settings", tab: "providers", ...(providerId ? { providerId } : {}) };
    this.set({ route: next });
    syncBrowserUrl(next, "replace");
  }

  setSettingsDirty(dirty: boolean): void {
    if (this.state.settingsDirty !== dirty) this.set({ settingsDirty: dirty });
  }

  closeSettings(): void {
    const target = this.state.lastWorkbenchRoute;
    if (target.view === "workbench" && target.kind === "thread" && this.state.activeKind === "thread" && this.state.activeThreadId === target.threadId) {
      this.set({ route: target, settingsDirty: false });
      syncBrowserUrl(target, "push");
      return;
    }
    this.applyRoute(target, "push");
  }

  returnToThreadFromTask(): void {
    if (this.state.lastThreadId && this.state.threads.some((t) => t.id === this.state.lastThreadId)) void this.selectThread(this.state.lastThreadId);
    else this.startNewThreadDraft();
  }

  openPipelineNew(): void { this.pipeline.openPipelineNew(); }
  async selectRun(runId: string): Promise<void> { return this.pipeline.selectRun(runId); }
  async returnToRunFromTask(): Promise<void> { return this.pipeline.returnToRunFromTask(); }
  async loadPipelineLaunchData(): Promise<void> { return this.pipeline.loadPipelineLaunchData(); }
  async initPipeline(): Promise<{ created: string[]; pipeline: PipelineSpec }> { return this.pipeline.initPipeline(); }
  async loadPipelineConfig(): Promise<void> { return this.pipeline.loadPipelineConfig(); }
  async savePipelineConfig(pipeline: PipelineSpec): Promise<PipelineSpec> { return this.pipeline.savePipelineConfig(pipeline); }
  async loadPipelineTasks(): Promise<void> { return this.pipeline.loadPipelineTasks(); }
  async savePipelineTasks(tasks: TaskBrief[], replaceAll = false): Promise<TaskBrief[]> { return this.pipeline.savePipelineTasks(tasks, replaceAll); }
  async deletePipelineTask(id: string): Promise<void> { return this.pipeline.deletePipelineTask(id); }
  async planRequirement(requirement: string, roleOverride?: Partial<RoleSpec>): Promise<TaskBrief[]> { return this.pipeline.planRequirement(requirement, roleOverride); }
  async cancelPlan(): Promise<void> { return this.pipeline.cancelPlan(); }
  setPlannedDraftTasks(tasks: TaskBrief[] | null): void { this.pipeline.setPlannedDraftTasks(tasks); }
  async createRun(input: { tasks: TaskBrief[]; save_to_disk?: boolean; integration_branch?: string }): Promise<RunRecord> { return this.pipeline.createRun(input); }
  async loadRunDetail(runId: string): Promise<void> { return this.pipeline.loadRunDetail(runId); }
  async loadRunDiff(runId: string, file?: string): Promise<void> { return this.pipeline.loadRunDiff(runId, file); }
  async loadRunReport(runId: string): Promise<void> { return this.pipeline.loadRunReport(runId); }
  async mergeRun(runId: string, mode: "auto" | "ff-only" = "auto") { return this.pipeline.mergeRun(runId, mode); }
  async loadMoreTaskDiff(uri: string, offset: number): Promise<void> { return this.pipeline.loadMoreTaskDiff(uri, offset); }
  async sendWorkerMessage(workerId: string, message: string, delivery: "queue" | "steer" | "interrupt"): Promise<string> { return this.pipeline.sendWorkerMessage(workerId, message, delivery); }
  async interruptWorker(workerId: string): Promise<void> { return this.pipeline.interruptWorker(workerId); }
  async listWorkerQueue(workerId: string): Promise<WorkerQueueMessage[]> { return this.pipeline.listWorkerQueue(workerId); }
  async resolveUncertainMessage(messageId: string, action: "retry" | "drop"): Promise<void> { return this.pipeline.resolveUncertainMessage(messageId, action); }
  async handoffTaskToThread(taskId: string): Promise<void> { return this.pipeline.handoffTaskToThread(taskId); }

  applyRoute(route: AppRoute, urlMode: "none" | "push" | "replace" = "none"): void {
    const view = routeViewPatch(route, this.state.inspector);
    const clearedUnread = route.view === "workbench" && route.kind === "thread" && this.state.unreadCompletedThreadIds.includes(route.threadId)
      ? this.state.unreadCompletedThreadIds.filter((id) => id !== route.threadId)
      : undefined;
    this.set({ ...view.patch, route, settingsDirty: false, ...(clearedUnread ? { unreadCompletedThreadIds: clearedUnread } : {}) });
    if (urlMode !== "none") syncBrowserUrl(route, urlMode);
    if (view.threadToLoad) void Promise.all([this.loadThread(view.threadToLoad), this.refreshWorkspace(view.threadToLoad)]);
    else if (view.loadPipelineLaunch) void this.loadPipelineLaunchData();
    else if (view.runToLoad) void Promise.all([this.loadRunDetail(view.runToLoad), this.loadRunDiff(view.runToLoad)]);
    else if (view.taskToLoad) void this.loadTaskDetail(view.taskToLoad);
    else if (route.view === "workbench" && route.kind === "draft") void this.refreshWorkspace(null);
  }

  setInspectorOpen(open: boolean): void {
    try { localStorage.setItem("tomia.inspectorOpen", open ? "1" : "0"); } catch { /* ignore */ }
    this.set({ inspector: { ...this.state.inspector, open, maximized: open ? this.state.inspector.maximized : false } });
  }

  toggleInspector(): void { this.setInspectorOpen(!this.state.inspector.open); }
  setInspectorMaximized(maximized: boolean): void { this.set({ inspector: { ...this.state.inspector, maximized, open: maximized ? true : this.state.inspector.open } }); }
  toggleInspectorMaximized(): void { this.setInspectorMaximized(!this.state.inspector.maximized); }
  openInspectorDoc(content: InspectorDoc): void {
    const tab: InspectorTab = content.kind === "file" || content.kind === "preview" ? "files" : content.kind === "collab_doc" ? "overview" : "changes";
    this.set({ inspector: { ...this.state.inspector, open: true, content, tab } });
  }
  showInspectorDiff(): void { this.set({ inspector: { ...this.state.inspector, open: true, content: { kind: "diff" }, tab: "changes" } }); }
  setInspectorTab(tab: InspectorTab, focusAssistantRunId?: string): void {
    try { localStorage.setItem("tomia.inspectorTab", tab); } catch { /* ignore */ }
    const inspector = { ...this.state.inspector, open: true, tab };
    if (focusAssistantRunId) inspector.focusAssistantRunId = focusAssistantRunId;
    else delete inspector.focusAssistantRunId;
    this.set({ inspector });
  }
  openAssistantPanel(focusAssistantRunId?: string): void { this.setInspectorTab("assistants", focusAssistantRunId); }

  async saveAssistant(input: Record<string, unknown>): Promise<AssistantRecord> {
    const saved = await rpc<AssistantRecord>("assistant.save", input);
    const assistants = upsertById(this.state.assistants, saved).sort((a, b) => b.updated_at.localeCompare(a.updated_at));
    this.set({ assistants });
    return saved;
  }

  async deleteAssistant(id: string): Promise<void> {
    await rpc("assistant.delete", { id });
    this.set({ assistants: this.state.assistants.filter((item) => item.id !== id) });
  }

  async duplicateAssistant(id: string): Promise<AssistantRecord> {
    const copy = await rpc<AssistantRecord>("assistant.duplicate", { id });
    this.set({ assistants: upsertById(this.state.assistants, copy).sort((a, b) => b.updated_at.localeCompare(a.updated_at)) });
    return copy;
  }

  updatePreferences(patch: Partial<UserPreferences>): void {
    const prefs = { ...this.state.prefs, ...patch };
    localStorage.setItem("tomia.prefs", JSON.stringify(prefs));
    this.set({ prefs, draftMode: patch.defaultWorkspaceMode ?? this.state.draftMode });
  }

  togglePinModel(id: string): void {
    const pinned = this.state.prefs.pinnedModels.includes(id)
      ? this.state.prefs.pinnedModels.filter((item) => item !== id)
      : [id, ...this.state.prefs.pinnedModels].slice(0, 12);
    this.updatePreferences({ pinnedModels: pinned });
  }

  async saveProvider(input: Partial<CustomProviderRecord> & { api_key?: string; clear_key?: boolean }): Promise<SafeCustomProvider> {
    const saved = await rpc<SafeCustomProvider>("providers.save", input as unknown as Record<string, unknown>);
    await this.loadDiscovery(true);
    return saved;
  }

  async deleteProvider(id: string): Promise<void> {
    await rpc("providers.delete", { id });
    await this.loadDiscovery(true);
  }

  async testProvider(input: Record<string, unknown>): Promise<{ ok: boolean; status?: number; latency_ms: number; model_count?: number; error?: string }> {
    return rpc("providers.test", input);
  }

  async fetchProviderModels(input: Record<string, unknown>): Promise<CustomModelConfig[]> {
    return rpc("providers.fetch_models", input);
  }

  async saveEngineSettings(input: EngineSettingsRecord): Promise<EngineSettingsRecord> {
    const saved = await rpc<EngineSettingsRecord>("settings.engines.save", input as unknown as Record<string, unknown>);
    await this.loadDiscovery(true);
    return saved;
  }

  startNewThreadDraft(workspacePath?: string | null): void {
    const route: WorkbenchRoute = { view: "workbench", kind: "draft" };
    const content = this.state.inspector.content;
    const draft = resolveNewThreadDraftPatch(workspacePath, this.state.draftWorkspace, this.state.recentWorkspaces, this.state.prefs);
    const reqId = ++this.draftWorkspaceSeq;
    this.set({
      route, lastWorkbenchRoute: route, selectedFile: null, diffText: "", changes: [], error: undefined,
      activeKind: "thread", activeThreadId: null, activeRunId: null, activeTaskId: null,
      ...draft, draftCollabOverrides: {},
      ...(content.kind === "collab_doc" ? { inspector: { ...this.state.inspector, content: { kind: "diff" } } } : {}),
    });
    syncBrowserUrl(route, "push");
    if (typeof workspacePath === "string") {
      void this.inspectWorkspace(workspacePath).then((inspected) => {
        if (this.draftWorkspaceSeq !== reqId) return;
        if (inspected.valid) this.setDraftWorkspace(inspected);
        else this.set({ draftWorkspace: null, error: inspected.error ?? "工作目录不可用" });
      }).catch((err: unknown) => {
        if (this.draftWorkspaceSeq !== reqId) return;
        this.set({ error: formatRpcError(err) });
      });
    }
  }

  setDraftWorkspace(ws: WorkspaceInspectResult): void {
    this.draftWorkspaceSeq += 1;
    const nextMode: WorkspaceMode = this.state.draftMode === "worktree" && ws.is_git ? "worktree" : "project";
    this.set({ draftWorkspace: ws, draftMode: nextMode });
  }

  setDraftMode(mode: WorkspaceMode): void {
    const patch: Partial<WorkbenchState> = { draftMode: mode };
    if (mode === "none" && (this.state.draftInteractionMode === "collab" || this.state.draftInteractionMode === "fusion")) {
      patch.draftInteractionMode = "code";
    }
    this.set(patch);
  }

  setDraftModel(model: DraftModelSpec): void {
    localStorage.setItem("tomia.draftModel", JSON.stringify(model));
    localStorage.setItem("tomia.engine", model.engine);
    this.set({ draftModel: model });
  }

  setDraftInteractionMode(mode: ThreadInteractionMode): void {
    this.set({ draftInteractionMode: mode });
  }

  setDraftPermissionMode(mode: ThreadPermissionMode): void {
    this.set({ draftPermissionMode: mode });
  }

  async setThreadInteractionMode(threadId: string, mode: ThreadInteractionMode): Promise<void> {
    this.set({ error: undefined });
    try {
      const thread = this.state.threads.find((item) => item.id === threadId);
      if (!thread) return;
      await this.configureThread(threadId, { ...threadConfigureInput(thread), interaction_mode: mode });
    } catch (err) {
      this.set({ error: formatRpcError(err) });
      throw err;
    }
  }

  async setThreadPermissionMode(threadId: string, mode: ThreadPermissionMode): Promise<void> {
    this.set({ error: undefined });
    try {
      const updated = await rpc<ThreadRecord>("thread.set_permission", { thread_id: threadId, mode });
      this.threadsVersion += 1;
      this.set({ threads: upsertById(this.state.threads, updated), error: undefined });
    } catch (err) {
      this.set({ error: formatRpcError(err) });
      throw err;
    }
  }

  setDraftCollabOverrides(overrides: CollabOverrides): void { this.set({ draftCollabOverrides: overrides }); }
  setDraftFusionOverrides(overrides: FusionOverrides): void { this.set({ draftFusionOverrides: overrides }); }

  async saveCollabConfig(config: CollabConfig): Promise<CollabConfig> {
    const saved = await rpc<CollabConfig>("collab.config.save", config as unknown as Record<string, unknown>);
    this.set({ collabConfig: saved });
    return saved;
  }

  async saveFusionConfig(config: FusionConfig): Promise<FusionConfig> {
    const saved = await rpc<FusionConfig>("fusion.config.save", config as unknown as Record<string, unknown>);
    this.set({ fusionConfig: saved });
    return saved;
  }

  async setThreadCollabOverrides(threadId: string, overrides: CollabOverrides): Promise<void> {
    const thread = this.state.threads.find((item) => item.id === threadId);
    if (thread) await this.configureThread(threadId, { ...threadConfigureInput(thread), interaction_mode: thread.interaction_mode ?? "code", collab_overrides: overrides });
  }

  async setThreadFusionOverrides(threadId: string, overrides: FusionOverrides): Promise<void> {
    const thread = this.state.threads.find((item) => item.id === threadId);
    if (thread) await this.configureThread(threadId, { ...threadConfigureInput(thread), interaction_mode: thread.interaction_mode ?? "fusion", fusion_overrides: overrides });
  }

  async resetFusionSidekick(threadId: string): Promise<void> { await rpc("fusion.sidekick.reset", { thread_id: threadId }); await this.loadThread(threadId); }
  async resumeCollab(threadId: string): Promise<void> { await rpc("collab.resume", { thread_id: threadId }); await this.loadThread(threadId); }
  async stopCollab(threadId: string): Promise<void> { await rpc("collab.stop", { thread_id: threadId }); await this.loadThread(threadId); }

  async cancelQueuedMessage(threadId: string, messageId: string): Promise<QueuedMessageSummary | null> {
    const res = await rpc<{ removed: QueuedMessageSummary | null; queued_messages: QueuedMessageSummary[] }>("thread.queue.cancel", { thread_id: threadId, message_id: messageId });
    this.set({ queuedByThread: { ...this.state.queuedByThread, [threadId]: res.queued_messages } });
    return res.removed;
  }

  async promoteQueuedMessage(threadId: string, messageId: string): Promise<void> {
    const res = await rpc<{ queued_messages: QueuedMessageSummary[] }>("thread.queue.promote", { thread_id: threadId, message_id: messageId });
    this.set({ queuedByThread: { ...this.state.queuedByThread, [threadId]: res.queued_messages } });
  }

  async resumeQueuedMessages(threadId: string): Promise<void> {
    const res = await rpc<{ started: boolean; queued_messages: QueuedMessageSummary[] }>("thread.queue.resume", { thread_id: threadId });
    this.set({ queuedByThread: { ...this.state.queuedByThread, [threadId]: res.queued_messages } });
  }

  async switchModelAndRetry(threadId: string, spec: ModelSelection): Promise<void> {
    const res = await rpc<{ thread: ThreadRecord; item?: ThreadItemRecord }>("thread.switch_and_retry", { thread_id: threadId, ...spec });
    if (res.item) this.mergeItem(threadId, res.item);
    this.threadsVersion += 1;
    this.set({ threads: upsertById(this.state.threads, res.thread) });
  }

  async inspectWorkspace(path: string): Promise<WorkspaceInspectResult> {
    return rpc<WorkspaceInspectResult>("workspace.inspect", { path });
  }

  async browseDirectories(path?: string, showHidden = false): Promise<DirectoryBrowseResult> {
    return rpc<DirectoryBrowseResult>("fs.browse", { ...(path ? { path } : {}), show_hidden: showHidden });
  }

  async pickNativeDirectory(defaultPath?: string): Promise<string | null> {
    const desktop = await pickDesktopDirectory(defaultPath);
    if (desktop !== undefined) return desktop;
    const res = await rpc<{ path: string | null }>("fs.pick");
    return res.path;
  }

  async refreshRecentWorkspaces(): Promise<void> {
    const recentWorkspaces = await rpc<BoundWorkspace[]>("workspace.recent").catch(() => this.state.recentWorkspaces);
    this.set({ recentWorkspaces });
  }

  async removeRecentWorkspace(path: string): Promise<void> {
    const recentWorkspaces = await rpc<BoundWorkspace[]>("workspace.recent.remove", { path });
    this.set({ recentWorkspaces });
  }

  markThreadRead(threadId: string): void {
    if (this.state.unreadCompletedThreadIds.includes(threadId)) this.set({ unreadCompletedThreadIds: this.state.unreadCompletedThreadIds.filter((id) => id !== threadId) });
  }
  focusNotificationTarget(target: DesktopFocusTarget): void {
    if (target.threadId) void this.selectThread(target.threadId);
    else if (target.taskId) void this.selectTask(target.taskId, target.runId);
    else if (target.runId) void this.selectRun(target.runId);
  }

  async selectThread(threadId: string): Promise<void> {
    const route: WorkbenchRoute = { view: "workbench", kind: "thread", threadId };
    const content = this.state.inspector.content;
    const clearedUnread = this.state.unreadCompletedThreadIds.includes(threadId)
      ? this.state.unreadCompletedThreadIds.filter((id) => id !== threadId)
      : undefined;
    this.set({
      route, lastWorkbenchRoute: route, lastThreadId: threadId, selectedFile: null, error: undefined,
      activeKind: "thread", activeThreadId: threadId, activeRunId: null, activeTaskId: null,
      ...(clearedUnread ? { unreadCompletedThreadIds: clearedUnread } : {}),
      ...(content.kind === "collab_doc" && content.threadId !== threadId ? { inspector: { ...this.state.inspector, content: { kind: "diff" } } } : {}),
    });
    syncBrowserUrl(route, "push");
    await Promise.all([this.loadThread(threadId), this.refreshWorkspace(threadId)]);
  }

  async selectTask(taskId: string, runId?: string): Promise<void> { return this.pipeline.selectTask(taskId, runId); }

  async loadThread(threadId: string): Promise<void> {
    const pending = this.threadReloadTimers.get(threadId);
    if (pending !== undefined) {
      globalThis.clearTimeout(pending);
      this.threadReloadTimers.delete(threadId);
    }
    const reqSeq = (this.loadThreadSeq.get(threadId) ?? 0) + 1;
    this.loadThreadSeq.set(threadId, reqSeq);
    const version = this.threadsVersion;
    const res = await rpc<{ thread: ThreadRecord; items: ThreadItemRecord[]; pending_approvals: ApprovalRecord[]; queued_messages?: QueuedMessageSummary[]; collab_run?: CollabRunRecord | null; prompt_suggestion?: string }>("thread.get", { thread_id: threadId });
    if (this.loadThreadSeq.get(threadId) !== reqSeq) return;
    const nextThreads = this.threadsVersion === version ? reconcileThreadsList(this.state.threads, upsertById(this.state.threads, res.thread)) : this.state.threads;
    this.set({
      ...(nextThreads !== this.state.threads ? { threads: nextThreads } : {}),
      itemsByThread: { ...this.state.itemsByThread, [threadId]: res.items },
      liveDeltaByThread: res.thread.status === "RUNNING" ? this.state.liveDeltaByThread : { ...this.state.liveDeltaByThread, [threadId]: "" },
      queuedByThread: { ...this.state.queuedByThread, [threadId]: res.queued_messages ?? [] },
      collabRunsByThread: { ...this.state.collabRunsByThread, [threadId]: res.collab_run ?? null },
      promptSuggestionByThread: { ...this.state.promptSuggestionByThread, [threadId]: res.thread.status === "IDLE" ? res.prompt_suggestion : undefined },
    });
  }

  dismissPromptSuggestion(threadId: string): void {
    if (!this.state.promptSuggestionByThread[threadId]) return;
    this.set({ promptSuggestionByThread: { ...this.state.promptSuggestionByThread, [threadId]: undefined } });
  }

  async loadTaskDetail(taskId: string): Promise<void> { return this.pipeline.loadTaskDetail(taskId); }

  async createThread(input: ThreadCreateInput): Promise<ThreadRecord> {
    const thread = await rpc<ThreadRecord>("thread.create", input as unknown as Record<string, unknown>);
    const recentWorkspaces = await rpc<BoundWorkspace[]>("workspace.recent").catch(() => this.state.recentWorkspaces);
    const threads = [thread, ...this.state.threads.filter((item) => item.id !== thread.id)];
    this.threadsVersion += 1;
    const route: WorkbenchRoute = { view: "workbench", kind: "thread", threadId: thread.id };
    const content = this.state.inspector.content;
    this.set({
      threads, recentWorkspaces, route, lastWorkbenchRoute: route, lastThreadId: thread.id, selectedFile: null, error: undefined,
      activeKind: "thread", activeThreadId: thread.id, activeRunId: null, activeTaskId: null,
      itemsByThread: { ...this.state.itemsByThread, [thread.id]: [] },
      ...(content.kind === "collab_doc" && content.threadId !== thread.id ? { inspector: { ...this.state.inspector, content: { kind: "diff" } } } : {}),
    });
    syncBrowserUrl(route, "push");
    await this.refreshWorkspace(thread.id);
    return thread;
  }

  async sendFromComposer(text: string, images: ImageAttachment[], delivery?: "queue" | "steer" | "interrupt", attachments?: import("../types").ContextAttachment[], assistants?: string[]): Promise<void> {
    let targetId = this.state.activeThreadId;
    if (!targetId) {
      const dm = this.state.draftModel;
      const ws = this.state.draftWorkspace;
      const standalone = this.state.draftMode === "none";
      if (!standalone && !ws?.valid) {
        throw new Error("请先选择工作目录，或切换为自由对话");
      }
      const created = await this.createThread({
        engine: dm.engine, provider_source: dm.provider_source,
        ...(dm.provider_id ? { provider_id: dm.provider_id } : {}), ...(dm.magpie_base_url ? { magpie_base_url: dm.magpie_base_url } : {}),
        ...(dm.model ? { model: dm.model } : {}), ...(dm.effort ? { effort: dm.effort } : {}), ...(!standalone && ws?.valid ? { project_root: ws.path } : {}),
        workspace_mode: standalone ? "none" : (this.state.draftInteractionMode === "collab" || ws?.is_git === false ? "project" : this.state.draftMode),
        interaction_mode: standalone && (this.state.draftInteractionMode === "collab" || this.state.draftInteractionMode === "fusion") ? "code" : this.state.draftInteractionMode,
        permission_mode: this.state.draftInteractionMode === "collab" ? "auto" : this.state.draftPermissionMode,
        ...(!standalone && Object.keys(this.state.draftCollabOverrides).length ? { collab_overrides: this.state.draftCollabOverrides } : {}),
        ...(!standalone && Object.keys(this.state.draftFusionOverrides).length ? { fusion_overrides: this.state.draftFusionOverrides } : {}),
      });
      targetId = created.id;
    }
    await this.sendMessage(targetId, text, images, delivery, attachments, assistants);
  }

  async renameThread(threadId: string, title: string): Promise<void> {
    const updated = await rpc<ThreadRecord>("thread.rename", { thread_id: threadId, title });
    this.threadsVersion += 1;
    this.set({ threads: upsertById(this.state.threads, updated) });
  }

  async configureThread(threadId: string, input: ThreadConfigureInput): Promise<ThreadRecord> {
    this.set({ error: undefined });
    try {
      const res = await rpc<{ thread: ThreadRecord; item?: ThreadItemRecord }>("thread.configure", { thread_id: threadId, ...input });
      if (res.item) this.mergeItem(threadId, res.item);
      this.threadsVersion += 1;
      this.set({ threads: upsertById(this.state.threads, res.thread), error: undefined });
      return res.thread;
    } catch (err) {
      this.set({ error: formatRpcError(err) });
      throw err;
    }
  }

  setArchivedCount(count: number): void { const safe = Math.max(0, count); if (safe !== this.state.archivedCount) this.set({ archivedCount: safe }); }
  bumpArchivedRevision(): void { this.set({ archivedRevision: this.state.archivedRevision + 1 }); }

  async archiveThread(threadId: string): Promise<void> {
    await rpc("thread.archive", { thread_id: threadId });
    const existed = this.state.threads.some((item) => item.id === threadId);
    const remaining = this.state.threads.filter((item) => item.id !== threadId);
    const next = this.state.activeThreadId === threadId ? (remaining[0]?.id ?? null) : this.state.activeThreadId;
    this.threadsVersion += 1;
    this.set({ threads: remaining, activeThreadId: next, archivedCount: this.state.archivedCount + (existed ? 1 : 0), archivedRevision: this.state.archivedRevision + 1 });
    if (next) await this.selectThread(next);
    else this.startNewThreadDraft();
  }

  async sendMessage(threadId: string, text: string, images: ImageAttachment[], delivery?: "queue" | "steer" | "interrupt", attachments?: import("../types").ContextAttachment[], assistants?: string[]): Promise<void> {
    this.set({ error: undefined });
    const prior = this.state.threads.find((item) => item.id === threadId);
    const starting = !(prior && (prior.status === "RUNNING" || prior.status === "WAITING_APPROVAL" || prior.status === "WAITING_INPUT"));
    if (starting) this.startStreamStats(threadId);
    try {
      const res = await rpc<{ thread: ThreadRecord; item: ThreadItemRecord }>("thread.send", { thread_id: threadId, text, images, ...(attachments?.length ? { attachments } : {}), ...(assistants?.length ? { assistants } : {}), ...(delivery ? { delivery } : {}) });
      this.mergeItem(threadId, res.item);
      this.threadsVersion += 1;
      this.set({ threads: upsertById(this.state.threads, res.thread) });
      if (assistants?.length && !this.state.inspector.open && window.matchMedia("(min-width: 1024px)").matches) this.openAssistantPanel();
    } catch (err) {
      if (starting) this.clearStreamStats(threadId);
      throw err;
    }
  }

  async interruptThread(threadId: string): Promise<void> {
    await rpc("thread.interrupt", { thread_id: threadId });
  }

  async decideApproval(approvalId: string, approved: boolean, value?: unknown, options: { reason?: string; remember_rule?: RememberRuleInput } = {}): Promise<void> {
    await rpc("approval.decide", {
      approval_id: approvalId, approved, by: "web",
      ...(value === undefined ? {} : { value }),
      ...(options.reason ? { reason: options.reason } : {}),
      ...(options.remember_rule ? { remember_rule: options.remember_rule } : {}),
    });
    this.set({ approvals: this.state.approvals.filter((a) => a.id !== approvalId) });
    if (this.state.activeThreadId) await this.loadThread(this.state.activeThreadId);
    if (this.state.activeKind === "task" && this.state.activeTaskId) await this.loadTaskDetail(this.state.activeTaskId);
    if (this.state.activeKind === "run" && this.state.activeRunId) await this.loadRunDetail(this.state.activeRunId);
  }

  async approveAndSwitchAuto(threadId: string, approvalId: string): Promise<void> {
    this.set({ error: undefined });
    try {
      await this.decideApproval(approvalId, true);
      await this.setThreadPermissionMode(threadId, "auto");
      await this.loadThread(threadId);
    } catch (err) {
      this.set({ error: formatRpcError(err) });
      throw err;
    }
  }

  async startRunFromTasks(): Promise<void> {
    await rpc("run.start_from_tasks");
    await this.bootstrap();
  }

  async runAction(action: "pause" | "resume" | "cancel", runId: string): Promise<void> { return this.pipeline.runAction(action, runId); }

  async taskAction(action: "retry" | "skip", taskId: string): Promise<void> { return this.pipeline.taskAction(action, taskId); }

  async refreshWorkspace(threadId: string | null): Promise<void> {
    try {
      const res = await rpc<{ branch: string; files: WorkspaceFileChange[] }>("workspace.changes", threadId ? { thread_id: threadId } : {});
      const selected = this.state.selectedFile && res.files.some((f) => f.path === this.state.selectedFile)
        ? this.state.selectedFile
        : (res.files[0]?.path ?? null);
      this.set({ branch: res.branch, changes: res.files, selectedFile: selected });
      if (selected) await this.loadDiff(threadId, selected);
      else this.set({ diffText: "" });
    } catch {
      this.set({ branch: "", changes: [], selectedFile: null, diffText: "" });
    }
  }

  async openFileInInspector(file: string): Promise<void> {
    if (!this.state.changes.some((change) => change.path === file)) {
      await this.refreshWorkspace(this.state.activeKind === "thread" ? this.state.activeThreadId : null);
    }
    if (!this.state.changes.some((change) => change.path === file)) {
      await this.openFilePreview(file);
      return;
    }
    this.set({ inspector: { ...this.state.inspector, open: true, content: { kind: "diff" }, tab: "changes" } });
    await this.selectFile(file);
  }

  async openFilePreview(path: string, line?: number): Promise<void> {
    const threadId = this.state.activeKind === "thread" ? this.state.activeThreadId : null;
    const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
    const imageKind = isPreviewableImagePath(path) ? ext === "svg" ? "svg" as const : "image" as const : null;
    const imageUrl = imageKind ? workspaceImageUrl(path, threadId) : undefined;
    this.set({
      inspector: { ...this.state.inspector, open: true, content: { kind: "file", path, ...(line ? { line } : {}) }, tab: "files" },
      filePreview: { path, ...(line ? { line } : {}), content: "", loading: true, ...(imageKind ? { kind: imageKind, imageUrl } : { kind: "text" as const }) },
    });
    if (imageKind === "image") {
      this.set({ filePreview: { path, ...(line ? { line } : {}), content: "", loading: false, kind: "image", ...(imageUrl ? { imageUrl } : {}) } });
      return;
    }
    try {
      const result = await rpc<{ path: string; content: string; truncated: boolean; etag?: string; mtime_ms?: number; size?: number; line_ending?: "crlf" | "lf" | "none"; editable?: boolean; readonly?: boolean }>("workspace.read_file", { ...(threadId ? { thread_id: threadId } : {}), path });
      this.set({ filePreview: { path: result.path, ...(line ? { line } : {}), content: result.content, truncated: result.truncated, ...(result.etag ? { etag: result.etag } : {}), ...(result.mtime_ms !== undefined ? { mtimeMs: result.mtime_ms } : {}), ...(result.size !== undefined ? { size: result.size } : {}), ...(result.line_ending ? { lineEnding: result.line_ending } : {}), editable: result.editable ?? !result.truncated, readonly: result.readonly ?? false, loading: false, ...(imageKind ? { kind: imageKind, ...(imageUrl ? { imageUrl } : {}) } : { kind: "text" as const }) } });
    } catch (error) {
      this.set({ filePreview: { path, ...(line ? { line } : {}), content: "", loading: false, editable: false, error: error instanceof Error ? error.message : String(error), ...(imageKind ? { kind: imageKind, ...(imageUrl ? { imageUrl } : {}) } : { kind: "text" as const }) } });
    }
  }

  updateFilePreviewSaved(path: string, patch: { content: string; etag: string; mtimeMs: number; size: number; lineEnding: "crlf" | "lf" | "none" }): void {
    const cur = this.state.filePreview;
    if (!cur || cur.path !== path) return;
    this.set({ filePreview: { ...cur, ...patch, truncated: false, error: undefined } });
  }

  async openArtifactPreview(uri: string, title: string): Promise<void> {
    const path = `artifact:${title}`;
    this.set({ inspector: { ...this.state.inspector, open: true, content: { kind: "file", path }, tab: "files" }, filePreview: { path, content: "", loading: true, kind: "text" as const } });
    try {
      const result = await rpc<{ text: string; total_lines: number }>("artifact.get", { uri, offset: 0, limit: 2000 });
      this.set({ filePreview: { path, content: result.text, truncated: result.total_lines > 2000, loading: false, kind: "text" as const } });
    } catch (error) {
      this.set({ filePreview: { path, content: "", loading: false, error: error instanceof Error ? error.message : String(error), kind: "text" as const } });
    }
  }

  openSandboxPreview(payload: { title: string; lang: "html" | "svg"; code: string }): void {
    this.set({ inspector: { ...this.state.inspector, open: true, content: { kind: "preview", ...payload }, tab: "files" } });
  }

  async selectFile(file: string): Promise<void> {
    this.set({ selectedFile: file });
    await this.loadDiff(this.state.activeKind === "thread" ? this.state.activeThreadId : null, file);
  }

  async loadDiff(threadId: string | null, file?: string): Promise<void> {
    const res = await rpc<{ diff: string }>("workspace.diff", { ...(threadId ? { thread_id: threadId } : {}), ...(file ? { file } : {}) });
    this.set({ diffText: res.diff });
  }

  async mergeWorktree(threadId: string): Promise<{ status: "merged" | "conflict"; message?: string }> {
    const res = await rpc<{ status: "merged" | "conflict"; message?: string }>("workspace.merge", { thread_id: threadId });
    await Promise.all([this.loadThread(threadId), this.refreshWorkspace(threadId)]);
    return res;
  }

  private startStream(): void {
    this.stream?.stop();
    this.stream = new EventStream(() => this.state.appliedSeq, {
      onState: (event) => this.onDurableEvent(event),
      onDelta: (payload) => this.onDelta(payload),
      onThinking: (payload) => this.onThinking(payload),
      onToolOutput: (payload) => this.onToolOutput(payload),
      onPhase: (payload) => this.onPhase(payload),
      onSuggestion: (payload) => this.set({ promptSuggestionByThread: { ...this.state.promptSuggestionByThread, [payload.thread_id]: payload.suggestion ?? undefined } }),
      onWorkspace: ({ thread_id }) => {
        if (this.state.activeKind === "thread" && this.state.activeThreadId === thread_id) void this.refreshWorkspace(thread_id);
      },
      onResync: () => { void this.bootstrap(); },
      onStatus: (connection) => {
        const wasReconnecting = this.state.connection === "reconnecting";
        this.set({ connection });
        if (connection === "live" && wasReconnecting && this.state.activeKind === "thread" && this.state.activeThreadId) {
          void this.loadThread(this.state.activeThreadId);
          void this.refreshThreadsList();
        }
      },
    });
    this.stream.start();
    if (this.watchdogTimer === undefined) {
      let healAttemptAt = 0;
      this.watchdogTimer = window.setInterval(() => {
        const activeId = this.state.activeKind === "thread" ? this.state.activeThreadId : null;
        if (!activeId) return;
        const statsEntries = Object.values(this.state.streamStatsByThread);
        const hasActiveTurn = statsEntries.length > 0 || Object.keys(this.state.liveDeltaByThread).some((k) => this.state.liveDeltaByThread[k]);
        if (!hasActiveTurn) return;
        if (statsEntries.some((s) => s.pauseStartedAt !== undefined)) return;
        const activePhase = this.state.livePhaseByThread[activeId]?.phase;
        if (activePhase === "retrying" || activePhase === "rate_limited") return;
        const now = Date.now();
        const silenceMs = now - this.lastStreamActivityAt;
        const streamDead = silenceMs > 12000;
        if (!streamDead) { healAttemptAt = 0; return; }
        if (!healAttemptAt) {
          healAttemptAt = now;
          this.lastStreamActivityAt = now;
          void this.loadThread(activeId);
          void this.refreshThreadsList();
          return;
        }
        if (now - healAttemptAt > 20000) window.location.reload();
      }, 5000);
    }
  }

  private onPhase(payload: import("../turn-status.js").TurnPhasePayload): void {
    this.lastStreamActivityAt = Date.now();
    this.set({ livePhaseByThread: { ...this.state.livePhaseByThread, [payload.thread_id]: { phase: payload.phase, ...(payload.retry ? { retry: payload.retry } : {}) } } });
  }

  private onThinking(payload: { thread_id: string; delta: string; started_at: number }): void {
    const current = this.thinkingQueue.get(payload.thread_id) ?? { text: "", startedAt: payload.started_at };
    this.thinkingQueue.set(payload.thread_id, { text: current.text + payload.delta, startedAt: current.startedAt });
    this.scheduleStreamFlush();
  }

  private onToolOutput(payload: { thread_id: string; item_key: string; delta: string }): void {
    const key = `${payload.thread_id}:${payload.item_key}`;
    this.toolOutputQueue.set(key, (this.toolOutputQueue.get(key) ?? "") + payload.delta);
    this.scheduleStreamFlush();
  }

  private scheduleStreamFlush(): void {
    if (this.rafScheduled) return;
    this.rafScheduled = true;
    window.setTimeout(() => this.flushStreamQueues(), 120);
  }

  private onDelta(payload: { thread_id: string; delta: string }): void {
    const current = this.deltaQueue.get(payload.thread_id) ?? "";
    this.deltaQueue.set(payload.thread_id, current + payload.delta);
    this.scheduleStreamFlush();
  }

  private flushStreamQueues(): void {
      this.rafScheduled = false;
      const now = Date.now();
      this.lastStreamActivityAt = now;
      const next = { ...this.state.liveDeltaByThread };
      const phases = { ...this.state.livePhaseByThread };
      const stats = { ...this.state.streamStatsByThread };
      const thinking = { ...this.state.liveThinkingByThread };
      const outputs = { ...this.state.liveToolOutputByKey };
      for (const [tid, chunk] of this.thinkingQueue) {
        const existing = thinking[tid];
        thinking[tid] = { text: (existing?.text ?? "") + chunk.text, startedAt: existing?.startedAt ?? chunk.startedAt };
        phases[tid] = undefined;
      }
      for (const [key, chunk] of this.toolOutputQueue) outputs[key] = ((outputs[key] ?? "") + chunk).slice(-16000);
      for (const [tid, chunk] of this.deltaQueue) {
        next[tid] = (next[tid] ?? "") + chunk;
        phases[tid] = undefined;
        delete thinking[tid];
        const tokens = this.estimateTokens(chunk);
        const existing = stats[tid];
        const stat: StreamStats = existing ? { ...existing } : { startedAt: now, pausedMs: 0, estTokens: 0 };
        if (stat.firstDeltaAt === undefined) stat.firstDeltaAt = now;
        stat.estTokens += tokens;
        const samples = (this.rateSamples.get(tid) ?? []).filter((sample) => now - sample.ts <= 3000);
        samples.push({ ts: now, tokens });
        this.rateSamples.set(tid, samples);
        const elapsedMs = Math.max(250, now - (samples[0]?.ts ?? now));
        const windowTokens = samples.reduce((sum, sample) => sum + sample.tokens, 0);
        const instant = windowTokens / (elapsedMs / 1000);
        const lastAt = this.lastRateAt.get(tid);
        if (lastAt === undefined || now - lastAt >= 250) {
          const prev = stat.liveTokensPerSec;
          const smoothed = prev !== undefined ? prev * 0.7 + instant * 0.3 : instant;
          stat.liveTokensPerSec = Math.round(smoothed * 10) / 10;
          this.lastRateAt.set(tid, now);
        }
        stats[tid] = stat;
      }
      this.deltaQueue.clear();
      this.thinkingQueue.clear();
      this.toolOutputQueue.clear();
      this.set({ liveDeltaByThread: next, livePhaseByThread: phases, streamStatsByThread: stats, liveThinkingByThread: thinking, liveToolOutputByKey: outputs });
  }

  private estimateTokens(text: string): number {
    const cjk = text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0;
    return cjk * 0.7 + (text.length - cjk) * 0.28;
  }

  private startStreamStats(threadId: string): void {
    this.rateSamples.delete(threadId);
    this.lastRateAt.delete(threadId);
    this.set({ streamStatsByThread: { ...this.state.streamStatsByThread, [threadId]: { startedAt: Date.now(), pausedMs: 0, estTokens: 0 } } });
  }

  private clearStreamStats(threadId: string): void {
    this.rateSamples.delete(threadId);
    this.lastRateAt.delete(threadId);
    if (!(threadId in this.state.streamStatsByThread)) return;
    const stats = { ...this.state.streamStatsByThread };
    delete stats[threadId];
    this.set({ streamStatsByThread: stats });
  }

  private onDurableEvent(event: EventRecord): void { applyDurableEvent(this.eventsHost(), event); }
  private mergeItem(threadId: string, item: ThreadItemRecord): void { mergeThreadItem(this.eventsHost(), threadId, item); }

  private scheduleThreadsRefresh(): void {
    if (this.threadsRefreshTimer !== undefined) return;
    this.threadsRefreshTimer = globalThis.setTimeout(() => { this.threadsRefreshTimer = undefined; void this.refreshThreadsList(); }, 50);
  }

  private scheduleThreadReload(threadId: string): void {
    if (this.threadReloadTimers.has(threadId)) return;
    this.threadReloadTimers.set(threadId, globalThis.setTimeout(() => { this.threadReloadTimers.delete(threadId); void this.loadThread(threadId); }, 50));
  }

  private async refreshThreadsList(): Promise<void> {
    if (this.threadsRefreshTimer !== undefined) { globalThis.clearTimeout(this.threadsRefreshTimer); this.threadsRefreshTimer = undefined; }
    return refreshThreadsListOp(this.eventsHost());
  }

  private eventsHost(): StoreEventsHost {
    const host = this;
    return {
      get state() { return host.state; },
      set: (partial) => host.set(partial),
      get lastStreamActivityAt() { return host.lastStreamActivityAt; },
      set lastStreamActivityAt(value) { host.lastStreamActivityAt = value; },
      deltaQueue: host.deltaQueue,
      thinkingQueue: host.thinkingQueue,
      toolOutputQueue: host.toolOutputQueue,
      pipeline: host.pipeline,
      startStreamStats: (threadId) => host.startStreamStats(threadId),
      clearStreamStats: (threadId) => host.clearStreamStats(threadId),
      loadThread: (threadId) => host.loadThread(threadId),
      refreshWorkspace: (threadId) => host.refreshWorkspace(threadId),
      startNewThreadDraft: () => host.startNewThreadDraft(),
      get threadsVersion() { return host.threadsVersion; },
      set threadsVersion(value) { host.threadsVersion = value; },
      scheduleThreadsRefresh: () => host.scheduleThreadsRefresh(),
      scheduleThreadReload: (threadId) => host.scheduleThreadReload(threadId),
      onNotificationClick: (target) => host.focusNotificationTarget(target),
    };
  }
  async refreshThreads(): Promise<void> { return this.refreshThreadsList(); }
  clearThreadPhase(threadId: string): void { if (this.state.livePhaseByThread[threadId]) this.set({ livePhaseByThread: { ...this.state.livePhaseByThread, [threadId]: undefined } }); }
}

export const store = new WorkbenchStore();

export function useWorkbench(): WorkbenchState { return useSyncExternalStore(store.subscribe, store.getSnapshot); }

export function useWorkbenchSelector<T>(selector: (state: WorkbenchState) => T, isEqual: (a: T, b: T) => boolean = Object.is): T {
  return useStoreSelector(store.subscribe, store.getSnapshot, selector, isEqual);
}
