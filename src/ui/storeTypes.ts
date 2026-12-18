import type {
  ApprovalRecord, AssistantRecord, ArtifactRecord, BoundWorkspace, CollabConfig, CollabOverrides, CollabRunRecord, DiscoverySnapshot, EngineName,
  EventRecord, FusionConfig, FusionOverrides, GateReport, PipelineSpec, PolicySpec, ProviderPreset, ProviderSource, QueuedMessageSummary, RunRecord, TaskBrief, TaskRecord,
  ThreadInteractionMode, ThreadItemRecord, ThreadPermissionMode, ThreadRecord, WorkerRecord, WorkspaceFileChange, WorkspaceMode,
} from "../types.js";
import type { LivePhaseState } from "../turn-status.js";
import type { AppRoute, InspectorDoc, WorkbenchRoute } from "./router.js";
import type { ActiveKind } from "./storeNavigation.js";
import { pathBaseName } from "./directoryPickerUtils.js";

export type ThemeMode = "system" | "light" | "dark";
export type InspectorTab = "overview" | "files" | "changes" | "commits" | "assistants";

export interface UserPreferences {
  sendKey: "enter" | "mod-enter";
  defaultInteractionMode: "code" | "plan" | "fusion";
  defaultPermissionMode: "ask" | "auto";
  defaultWorkspaceMode: WorkspaceMode;
  pinnedModels: string[];
}


export interface WorkbenchState {
  theme: ThemeMode;
  auth: "loading" | "ready" | "unauthorized";
  connection: "connecting" | "live" | "reconnecting";
  error?: string;
  project: string;
  appliedSeq: number;
  threads: ThreadRecord[];
  unreadCompletedThreadIds: string[];
  archivedCount: number;
  archivedRevision: number;
  recentWorkspaces: BoundWorkspace[];
  runs: RunRecord[];
  tasks: TaskRecord[];
  workers: WorkerRecord[];
  approvals: ApprovalRecord[];
  activeKind: ActiveKind;
  activeThreadId: string | null;
  activeRunId: string | null;
  activeTaskId: string | null;
  draftWorkspace: WorkspaceInspectResult | null;
  draftMode: WorkspaceMode;
  draftModel: DraftModelSpec;
  draftInteractionMode: ThreadInteractionMode;
  draftPermissionMode: ThreadPermissionMode;
  queuedByThread: Record<string, QueuedMessageSummary[]>;
  itemsByThread: Record<string, ThreadItemRecord[]>;
  liveDeltaByThread: Record<string, string>;
  livePhaseByThread: Record<string, LivePhaseState | undefined>;
  liveThinkingByThread: Record<string, { text: string; startedAt: number } | undefined>;
  liveToolOutputByKey: Record<string, string>;
  promptSuggestionByThread: Record<string, string | undefined>;
  filePreview: FilePreviewState | null;
  streamStatsByThread: Record<string, StreamStats>;
  appVersion?: string;
  daemonBuildId?: string;
  buildMismatch?: boolean;
  taskDetail: TaskDetailPayload | null;
  pipelineInitialized: boolean;
  pipelineStatus: PipelineStatusPayload | null;
  pipelineConfig: PipelineConfigPayload | null;
  pipelineTasks: PipelineTasksPayload | null;
  runDetail: RunDetailPayload | null;
  runDiff: RunDiffPayload | null;
  runDiffSelectedFile: string | null;
  runReport: { runId: string; path: string; markdown: string } | null;
  planningActive: boolean;
  plannedDraftTasks: TaskBrief[] | null;
  branch: string;
  changes: WorkspaceFileChange[];
  selectedFile: string | null;
  diffText: string;
  discovery: DiscoverySnapshot | null;
  discoveryLoading: boolean;
  collabConfig: CollabConfig | null;
  collabRunsByThread: Record<string, CollabRunRecord | null>;
  draftCollabOverrides: CollabOverrides;
  fusionConfig: FusionConfig | null;
  draftFusionOverrides: FusionOverrides;
  assistants: Array<AssistantRecord & { invalid?: string }>;
  prefs: UserPreferences;
  presets: ProviderPreset[];
  route: AppRoute;
  lastWorkbenchRoute: WorkbenchRoute;
  lastThreadId: string | null;
  settingsDirty: boolean;
  inspector: { open: boolean; maximized: boolean; content: InspectorDoc; tab?: InspectorTab; focusAssistantRunId?: string };
}

export interface PipelineStatusPayload {
  initialized: boolean;
  project_root: string;
  is_git: boolean;
  branch: string;
  dirty: boolean;
  pipeline?: PipelineSpec;
  task_files_count: number;
}

export interface PipelineConfigPayload {
  pipeline: PipelineSpec;
  policy: PolicySpec;
  raw_yaml: string;
  initialized: boolean;
}

export interface PipelineTaskFile {
  file: string;
  brief: TaskBrief;
}

export interface PipelineTasksPayload {
  tasks: PipelineTaskFile[];
  validation_error?: string;
}

export interface RunDetailPayload {
  run: RunRecord;
  pipeline: PipelineSpec;
  tasks: TaskRecord[];
  workers: WorkerRecord[];
  approvals: ApprovalRecord[];
  waiting_reasons: Record<string, string>;
  report_markdown?: string;
}

export interface RunDiffPayload {
  base_commit: string;
  head_commit: string;
  files: WorkspaceFileChange[];
  diff: string;
}

export interface RunMergeResult {
  status: "merged" | "conflict" | "dirty";
  commit?: string;
  branch: string;
  message?: string;
}

export interface WorkerQueueMessage {
  id: string;
  worker_id: string;
  body: string;
  source: string;
  delivery: string;
  state: string;
  version: number;
  created_at: string;
}

export interface TaskDetailPayload {
  task: TaskRecord;
  stream_key: string;
  items: ThreadItemRecord[];
  workers: WorkerRecord[];
  approvals: ApprovalRecord[];
  artifacts: ArtifactRecord[];
  gate_report?: GateReport;
  diff: string;
  diff_truncated?: boolean;
  diff_total_lines?: number;
  events: EventRecord[];
}


export interface WorkspaceInspectResult {
  valid: boolean;
  path: string;
  name: string;
  is_git: boolean;
  branch?: string;
  error?: string;
}

export interface DirectoryBrowseResult {
  current: string;
  parent: string | null;
  home?: string;
  entries: Array<{ name: string; path: string; is_git: boolean }>;
}

export interface DraftModelSpec {
  engine: EngineName;
  provider_source: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
}

export interface StreamStats {
  startedAt: number;
  firstDeltaAt?: number;
  pausedMs: number;
  pauseStartedAt?: number;
  liveTokensPerSec?: number;
  estTokens: number;
}

export const DEFAULT_PREFS: UserPreferences = {
  sendKey: "enter",
  defaultInteractionMode: "code",
  defaultPermissionMode: "ask",
  defaultWorkspaceMode: "project",
  pinnedModels: [],
};

export function loadPreferences(): UserPreferences {
  if (typeof localStorage === "undefined") return DEFAULT_PREFS;
  try {
    const merged = { ...DEFAULT_PREFS, ...(JSON.parse(localStorage.getItem("tomia.prefs") ?? "{}") as Partial<UserPreferences>) };
    return merged;
  } catch { return DEFAULT_PREFS; }
}

export function loadSavedTheme(): ThemeMode {
  if (typeof localStorage === "undefined") return "dark";
  const v = localStorage.getItem("tomia.theme");
  return v === "light" || v === "dark" || v === "system" ? v : "dark";
}

export function loadInspectorOpen(): boolean {
  if (typeof localStorage === "undefined") return false;
  return localStorage.getItem("tomia.inspectorOpen") === "1";
}

export function loadInspectorTab(): InspectorTab {
  if (typeof localStorage === "undefined") return "changes";
  const v = localStorage.getItem("tomia.inspectorTab");
  return v === "overview" || v === "files" || v === "changes" || v === "commits" || v === "assistants" ? v : "changes";
}

export function applyDomTheme(theme: ThemeMode): void {
  const bridge = (globalThis as { tomiaDesktop?: { setTheme?: (value: ThemeMode) => Promise<boolean> } }).tomiaDesktop;
  void bridge?.setTheme?.(theme)?.catch(() => undefined);
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  root.dataset.themeSwitching = "";
  if (theme === "system") delete root.dataset.theme;
  else root.dataset.theme = theme;
  window.requestAnimationFrame(() => window.requestAnimationFrame(() => { delete root.dataset.themeSwitching; }));
}

export function loadSavedDraftModel(): DraftModelSpec {
  if (typeof localStorage === "undefined") return { engine: "codex", provider_source: "native" };
  try {
    const raw = localStorage.getItem("tomia.draftModel");
    if (raw) return JSON.parse(raw) as DraftModelSpec;
  } catch { /* ignore */ }
  return { engine: (localStorage.getItem("tomia.engine") as EngineName) || "codex", provider_source: "native" };
}

export function resolveInitialDraftModel(current: DraftModelSpec, discovery: DiscoverySnapshot): DraftModelSpec {
  const isUsable = (engineId: EngineName) => {
    const info = discovery.engines.find((e) => e.engine === engineId);
    return Boolean(info?.installed && info.version_compatible !== false);
  };
  let next = current;
  if (!isUsable(next.engine)) {
    const fallback = (["codex", "claude-code", "pi"] as const).find(isUsable);
    if (fallback) next = { ...next, engine: fallback };
  }
  if (next.engine !== "antigravity" && discovery.magpie.status === "online") {
    const groupOne = discovery.magpie.models.find((m) => m.id === "group/one") ?? discovery.magpie.models.find((m) => m.is_routing_group);
    if (groupOne) {
      next = { ...next, provider_source: "magpie", provider_id: groupOne.provider_id, magpie_base_url: discovery.magpie.base_url, model: groupOne.id };
    }
  }
  return next;
}

export function formatRpcError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("Unknown RPC method")
    ? `${message}（守护进程版本过旧，请运行 tomia daemon stop && tomia daemon start）`
    : message;
}

export function upsertById<T extends { id: string; updated_at?: string }>(list: T[], item: T): T[] {
  const exists = list.some((row) => row.id === item.id);
  const next = exists ? list.map((row) => row.id === item.id ? item : row) : [item, ...list];
  return next.sort((a, b) => (b.updated_at ?? "").localeCompare(a.updated_at ?? ""));
}

export interface ThreadCreateInput {
  engine: string;
  provider_source: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  project_root?: string;
  workspace_mode: WorkspaceMode;
  interaction_mode?: ThreadInteractionMode;
  permission_mode?: ThreadPermissionMode;
  collab_overrides?: CollabOverrides;
  fusion_overrides?: FusionOverrides;
}

export interface ThreadConfigureInput {
  engine: string;
  provider_source: ProviderSource;
  provider_id?: string;
  magpie_base_url?: string;
  model?: string;
  effort?: string;
  interaction_mode?: ThreadInteractionMode;
  collab_overrides?: CollabOverrides;
  fusion_overrides?: FusionOverrides;
}

export function threadConfigureInput(thread: ThreadRecord): ThreadConfigureInput {
  return {
    engine: thread.engine, provider_source: thread.provider_source ?? "native",
    ...(thread.provider_id ? { provider_id: thread.provider_id } : {}), ...(thread.magpie_base_url ? { magpie_base_url: thread.magpie_base_url } : {}),
    ...(thread.model ? { model: thread.model } : {}), ...(thread.effort ? { effort: thread.effort } : {}),
  };
}

export interface BootstrapResult {
  project: string;
  threads: ThreadRecord[];
  archived_count?: number;
  recent_workspaces: BoundWorkspace[];
  runs: RunRecord[];
  tasks: TaskRecord[];
  workers?: WorkerRecord[];
  approvals: ApprovalRecord[];
  latest_seq: number;
  app_version?: string;
  daemon_build_id?: string;
  collab_config?: CollabConfig;
  fusion_config?: FusionConfig;
  assistants?: AssistantRecord[];
  pipeline_initialized?: boolean;
}

export function resolveOptimisticDraftWorkspace(
  workspacePath: string,
  current: WorkspaceInspectResult | null,
  recent: BoundWorkspace[],
): WorkspaceInspectResult {
  if (current?.valid && current.path === workspacePath) return current;
  const matched = recent.find((item) => item.path === workspacePath);
  const name = matched?.name || pathBaseName(workspacePath);
  return { valid: true, path: workspacePath, name, is_git: matched?.is_git ?? true };
}

export function resolveBootstrapWorkspaceCandidates(data: Pick<BootstrapResult, "recent_workspaces" | "project">): string[] {
  const out: string[] = [];
  for (const ws of data.recent_workspaces ?? []) {
    if (ws.path && !out.includes(ws.path)) out.push(ws.path);
  }
  if (data.project && !out.includes(data.project)) out.push(data.project);
  return out;
}

export function resolveDraftStateWhenNoWorkspace(
  draftInteractionMode: ThreadInteractionMode,
): { draftWorkspace: null; draftMode: WorkspaceMode; draftInteractionMode: ThreadInteractionMode } {
  return {
    draftWorkspace: null,
    draftMode: "none",
    draftInteractionMode: draftInteractionMode === "collab" || draftInteractionMode === "fusion" ? "code" : draftInteractionMode,
  };
}

export function resolveNewThreadDraftPatch(
  workspacePath: string | null | undefined,
  current: WorkspaceInspectResult | null,
  recent: BoundWorkspace[],
  prefs: Pick<UserPreferences, "defaultWorkspaceMode" | "defaultInteractionMode" | "defaultPermissionMode">,
): { draftWorkspace: WorkspaceInspectResult | null; draftMode: WorkspaceMode; draftInteractionMode: ThreadInteractionMode; draftPermissionMode: ThreadPermissionMode } {
  const standalone = workspacePath === null;
  const draftWorkspace = typeof workspacePath === "string"
    ? resolveOptimisticDraftWorkspace(workspacePath, current, recent)
    : (current?.valid ? current : null);
  const prefMode = prefs.defaultWorkspaceMode;
  const draftMode: WorkspaceMode = standalone
    ? "none"
    : typeof workspacePath === "string"
      ? (draftWorkspace?.is_git === false || prefMode === "none" ? "project" : prefMode)
      : (!draftWorkspace ? "none" : (prefMode === "worktree" && draftWorkspace.is_git === false ? "project" : prefMode));
  const draftInteractionMode: ThreadInteractionMode = draftMode === "none" && prefs.defaultInteractionMode === "fusion" ? "code" : prefs.defaultInteractionMode;
  return { draftWorkspace, draftMode, draftInteractionMode, draftPermissionMode: prefs.defaultPermissionMode };
}

export type FileLineEnding = "crlf" | "lf" | "none";

export interface FilePreviewState {
  path: string;
  line?: number;
  content: string;
  truncated?: boolean;
  etag?: string;
  mtimeMs?: number;
  size?: number;
  lineEnding?: FileLineEnding;
  editable?: boolean;
  readonly?: boolean;
  loading: boolean;
  error?: string;
  kind?: "text" | "image" | "svg";
  imageUrl?: string;
}
