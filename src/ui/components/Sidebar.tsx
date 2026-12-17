import { useMemo, useRef, useState } from "react";
import {
  IconAdd, IconArchive, IconChat, IconChevronDown, IconCopy, IconDone, IconFailed, IconFile, IconFolder, IconBranch, IconMore, IconNewThread, IconPause, IconPlay, IconRefresh, IconEdit, IconWorkflow, IconSearch, IconSettings, IconStop, IconTrash,
  iconForBrand,
} from "../icons";
import { engineBrandSlug } from "../../brands";
import type { CollabSummary, EngineName, RunRecord, TaskRecord, ThreadRecord } from "../../types";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { groupAssistantRuns, isActiveAssistantStatus, assistantStatusMeta } from "../assistantTimeline";
import { AssistantAvatar } from "./AssistantAvatar";
import { getDesktopBridge } from "../desktop";
import { pathBaseName } from "../directoryPickerUtils";
import { dispatchComposerCommand } from "../composerBridge";
import { deleteThread, exportThreadDownload, forkThread, listArchivedThreads, restoreThread } from "../threadActions";
import { pushToast } from "../toast";
import { summarizeThreadAttention } from "../turnInsights";
import { Collapse, CollapseCaret, MOD_KEY, Menu, Tooltip } from "./Overlay";
import { MascotEmpty, TomiaBrandMark } from "./TomiaMascot";
import { SidebarUpdatePill, useResolvedUpdateView } from "./UpdateBanner";

const MENU_ROW = "flex h-8 w-full items-center gap-3 rounded-lg px-3 text-ui font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";

export function Sidebar({ onCloseMobile, onOpenSettings, onPreloadSettings, onOpenPalette }: { onCloseMobile?: () => void; onOpenSettings: () => void; onPreloadSettings?: () => void; onOpenPalette?: () => void }) {
  const state = useWorkbenchSelector((s) => ({
    threads: s.threads,
    project: s.project,
    activeKind: s.activeKind,
    activeThreadId: s.activeThreadId,
    activeRunId: s.activeRunId,
    activeTaskId: s.activeTaskId,
    runs: s.runs,
    approvals: s.approvals,
    tasks: s.tasks,
    connection: s.connection,
    appVersion: s.appVersion,
    itemsByThread: s.itemsByThread,
  }), shallowEqual);
  const updateView = useResolvedUpdateView(state.appVersion ?? undefined);
  const hasSettingsUpdateDot = updateView.phase === "downloaded" || (updateView.phase === "available" && !updateView.dismissed);
  const assistantByThread = useMemo(() => Object.fromEntries(Object.entries(state.itemsByThread).map(([id, items]) => [id, groupAssistantRuns(items).filter((run) => isActiveAssistantStatus(run.status))])), [state.itemsByThread]);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState("");
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>({});
  const [runsOpen, setRunsOpen] = useState(true);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const [archivedThreads, setArchivedThreads] = useState<ThreadRecord[] | null>(null);
  const [showAllRuns, setShowAllRuns] = useState(false);
  const [threadFilter, setThreadFilter] = useState<"all" | "active">("all");
  const desktop = getDesktopBridge();
  const attention = useMemo(() => summarizeThreadAttention(state.threads), [state.threads]);
  const hasAttention = attention.waiting.length > 0 || attention.running.length > 0;
  const effectiveFilter = hasAttention ? threadFilter : "all";

  const groupedThreads = useMemo(() => {
    const source = effectiveFilter === "active"
      ? state.threads.filter((t) => t.status === "RUNNING" || t.status === "WAITING_APPROVAL" || t.status === "WAITING_INPUT")
      : state.threads;
    const groups = new Map<string, ThreadRecord[]>();
    for (const thread of source) {
      const key = thread.workspace_mode === "none" ? "__standalone__" : (thread.project_root || thread.cwd || state.project || "默认目录");
      const list = groups.get(key) ?? [];
      list.push(thread);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [state.threads, state.project, effectiveFilter]);

  function startNewThreadInDir(dirPath: string, list: ThreadRecord[]) {
    setCollapsedDirs((prev) => (prev[dirPath] ? { ...prev, [dirPath]: false } : prev));
    if (dirPath === "__standalone__") {
      store.startNewThreadDraft(null);
    } else {
      const targetDir = list[0]?.project_root || list[0]?.cwd || (dirPath !== "默认目录" ? dirPath : state.project || undefined);
      store.startNewThreadDraft(targetDir);
    }
    if (typeof window !== "undefined") window.requestAnimationFrame(() => dispatchComposerCommand({ type: "focus" }));
    onCloseMobile?.();
  }

  function jumpToNextWaiting() {
    if (attention.waiting.length === 0) return;
    const idx = attention.waiting.findIndex((t) => t.id === state.activeThreadId);
    const next = attention.waiting[(idx + 1) % attention.waiting.length] ?? attention.waiting[0];
    if (next) {
      void store.selectThread(next.id);
      onCloseMobile?.();
    }
  }

  async function commitRename(thread: ThreadRecord) {
    const trimmed = renameText.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === thread.title) return;
    await store.renameThread(thread.id, trimmed);
  }

  return (
    <aside className="flex h-full w-68 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] select-none" aria-label="Tomia 工作区侧栏">
      <div className={`shrink-0 space-y-1 border-b border-[var(--border)] px-3 pb-3 desktop-drag-region ${desktop?.platform === "darwin" ? "pt-10" : "pt-3"}`}>
        <div className="mb-2 flex h-8 items-center gap-2 px-1">
          <TomiaBrandMark size={20} />
          <span className="text-ui font-semibold tracking-tight text-[var(--text)]">Tomia</span>
        </div>
        <button
          type="button"
          onClick={() => { store.startNewThreadDraft(); onCloseMobile?.(); }}
          className="flex h-8 w-full items-center gap-3 rounded-lg border border-[var(--border-strong)] bg-[var(--panel)] px-3 text-ui font-medium text-[var(--text)] transition-colors hover:bg-[var(--panel-alt)] cursor-pointer"
        >
          <IconNewThread size={16} className="shrink-0" />
          <span className="flex-1 text-left">新会话</span>
        </button>
        <button
          type="button"
          onClick={onOpenPalette}
          className="flex h-8 w-full items-center gap-3 rounded-lg border border-[var(--border)] bg-[var(--panel)]/70 px-3 text-ui text-[var(--muted)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text)] cursor-pointer"
        >
          <IconSearch size={16} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate text-left">搜索或命令…</span>
          <span className="shrink-0 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-1 py-1 text-2xs font-mono tabular-nums">{MOD_KEY}K</span>
        </button>
        <button
          type="button"
          onClick={() => { store.openPipelineNew(); onCloseMobile?.(); }}
          className={MENU_ROW}
        >
          <IconWorkflow size={16} className="shrink-0" />
          <span className="flex-1 text-left">新建流水线</span>
        </button>
      </div>

      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-4">
        {groupedThreads.length === 0 ? (
          <MascotEmpty name="scene-empty-box" size={72} title="还没有历史会话" description="输入需求即可开始新对话" className="px-3 py-6" />
        ) : (
          <div className="space-y-4">
            {groupedThreads.map(([dirPath, list]) => {
              const open = !collapsedDirs[dirPath];
              const isStandalone = dirPath === "__standalone__";
              const groupLabel = isStandalone ? "自由对话" : dirShortName(dirPath);
              return (
                <div key={dirPath} className="space-y-1">
                  <div className="group flex h-7 w-full items-center gap-1 rounded-md pl-2 pr-1 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]">
                    <button
                      type="button"
                      onClick={() => setCollapsedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))}
                      className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                    >
                      <CollapseCaret open={open} />
                      {isStandalone ? <IconChat size={14} className="shrink-0" /> : <IconFolder size={14} className="shrink-0" />}
                      <span className="truncate" title={isStandalone ? "自由对话（未绑定目录）" : dirPath}>{groupLabel}</span>
                    </button>
                    <span className="shrink-0 text-2xs tabular-nums opacity-70">{list.length}</span>
                    <Tooltip content={isStandalone ? "新建自由对话" : `在 ${groupLabel} 新建会话`}>
                      <button
                        type="button"
                        aria-label={isStandalone ? "新建自由对话" : `在 ${groupLabel} 新建会话`}
                        onClick={() => startNewThreadInDir(dirPath, list)}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--muted)] opacity-70 transition group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-[var(--panel-alt)] hover:text-[var(--text)] cursor-pointer"
                      >
                        <IconAdd size={12} />
                      </button>
                    </Tooltip>
                  </div>

                  <Collapse open={open}>
                    <div className="space-y-1">
                      {list.map((thread) => (
                        <ThreadRow
                          key={thread.id}
                          thread={thread}
                          selected={state.activeKind === "thread" && state.activeThreadId === thread.id}
                          renaming={renamingId === thread.id}
                          renameText={renameText}
                          onRenameText={setRenameText}
                          onStartRename={() => { setRenamingId(thread.id); setRenameText(thread.title); }}
                          onCommitRename={() => void commitRename(thread)}
                          onCancelRename={() => setRenamingId(null)}
                          onSelect={() => { void store.selectThread(thread.id); onCloseMobile?.(); }}
                          assistantRuns={assistantByThread[thread.id] ?? []}
                        />
                      ))}
                    </div>
                  </Collapse>
                </div>
              );
            })}
          </div>
        )}

        <div className="border-t border-[var(--border)] pt-2">
          <button
            type="button"
            onClick={() => {
              const next = !archivedOpen;
              setArchivedOpen(next);
              if (next) void listArchivedThreads().then(setArchivedThreads).catch(() => setArchivedThreads([]));
            }}
            className="flex h-7 w-full items-center gap-1 px-2 text-xs font-medium text-[var(--muted)] transition-colors hover:text-[var(--text)] cursor-pointer"
          >
            <CollapseCaret open={archivedOpen} />
            <IconArchive size={12} className="shrink-0" />
            <span>已归档</span>
          </button>
          <Collapse open={archivedOpen}>
            <div className="mt-1 space-y-1 px-1">
              {archivedThreads === null ? (
                <div className="px-2 py-1 text-xs text-[var(--muted)]">加载中…</div>
              ) : archivedThreads.length === 0 ? (
                <div className="px-2 py-1 text-xs text-[var(--muted)]">暂无已归档会话</div>
              ) : (
                archivedThreads.map((thread) => (
                  <ArchivedRow key={thread.id} thread={thread} onRestored={() => void listArchivedThreads().then(setArchivedThreads).catch(() => undefined)} onDeleted={() => void listArchivedThreads().then(setArchivedThreads).catch(() => undefined)} />
                ))
              )}
            </div>
          </Collapse>
        </div>

        <div className="border-t border-[var(--border)] pt-2">
          <div className="flex items-center justify-between px-2 py-1">
            <button
              type="button"
              onClick={() => setRunsOpen((v) => !v)}
              className="flex h-7 items-center gap-1 text-xs font-medium text-[var(--muted)] transition-colors hover:text-[var(--text)] cursor-pointer"
            >
              <CollapseCaret open={runsOpen} />
              <span>流水线运行 ({state.runs.length})</span>
            </button>
            <Tooltip content="新建或配置流水线运行">
              <button
                type="button"
                onClick={() => { store.openPipelineNew(); onCloseMobile?.(); }}
                className="flex h-6 items-center gap-1 rounded-md px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
              >
                <IconAdd size={12} />
                <span>新建</span>
              </button>
            </Tooltip>
          </div>

          <Collapse open={runsOpen}>
            <div className="mt-1 space-y-2 px-1">
              {state.runs.length === 0 ? (
                <div className="px-2 py-1 text-xs text-[var(--muted)]">暂无运行记录</div>
              ) : (
                <>
                  {[...state.runs].reverse().slice(0, showAllRuns ? undefined : 8).map((run: RunRecord) => {
                    const runTasks = state.tasks.filter((t: TaskRecord) => t.run_id === run.id);
                    const doneCount = runTasks.filter((task) => task.status === "DONE").length;
                    const pendingApprovals = state.approvals.filter((approval) => approval.state === "PENDING" && (
                      approval.run_id === run.id || runTasks.some((task) => task.worker_id === approval.worker_id || task.id === approval.task_id)
                    ));
                    const activeRun = state.activeKind === "run" && state.activeRunId === run.id;
                    return (
                      <div key={run.id} className={`rounded-lg border border-[var(--border)] p-2 text-xs space-y-2 ${activeRun ? "bg-[var(--panel-alt)]" : "bg-[var(--panel)]"}`}>
                        <div
                          onClick={() => { void store.selectRun(run.id); onCloseMobile?.(); }}
                          className="flex min-w-0 cursor-pointer items-center justify-between gap-1 rounded-md px-1 py-1 transition-colors hover:bg-[var(--hover)]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <RunStatusGlyph status={run.status} />
                            <span className="truncate font-mono text-xs">{run.id}</span>
                          </span>
                          <span className="flex shrink-0 items-center gap-1">
                            {pendingApprovals.length > 0 && (
                              <span className="flex h-5 items-center gap-1 rounded-full bg-[var(--warn-soft)] px-2 text-2xs font-medium tabular-nums text-[var(--warn)]">
                                <span className="h-1.5 w-1.5 rounded-full bg-[var(--warn)] animate-pulse" />
                                待审批 {pendingApprovals.length}
                              </span>
                            )}
                            <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">{doneCount}/{runTasks.length}</span>
                            {run.status === "RUNNING" && (
                              <Tooltip content="暂停">
                                <button type="button" aria-label="暂停" onClick={(e) => { e.stopPropagation(); void store.runAction("pause", run.id); }} className="rounded-md p-1 transition-colors hover:bg-[var(--hover)] cursor-pointer">
                                  <IconPause size={12} weight="fill" />
                                </button>
                              </Tooltip>
                            )}
                            {run.status === "PAUSED" && (
                              <Tooltip content="继续">
                                <button type="button" aria-label="继续" onClick={(e) => { e.stopPropagation(); void store.runAction("resume", run.id); }} className="rounded-md p-1 transition-colors hover:bg-[var(--hover)] cursor-pointer">
                                  <IconPlay size={12} weight="fill" />
                                </button>
                              </Tooltip>
                            )}
                            {(run.status === "RUNNING" || run.status === "PAUSED") && (
                              <Tooltip content="取消">
                                <button type="button" aria-label="取消" onClick={(e) => { e.stopPropagation(); void store.runAction("cancel", run.id); }} className="rounded-md p-1 text-[var(--err)] transition-colors hover:bg-[var(--hover)] cursor-pointer">
                                  <IconStop size={12} weight="fill" />
                                </button>
                              </Tooltip>
                            )}
                          </span>
                        </div>
                        <div className="space-y-1">
                          {runTasks.map((task) => {
                            const active = state.activeKind === "task" && state.activeTaskId === task.id;
                            return (
                              <div
                                key={task.id}
                                onClick={() => { void store.selectTask(task.id, run.id); onCloseMobile?.(); }}
                                className={`flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs transition-colors cursor-pointer ${active ? "surface-selected font-medium" : "hover:bg-[var(--hover)]"}`}
                              >
                                <span className="min-w-0 truncate"><span className="font-mono">{task.brief_id ?? task.brief.id}</span> {task.brief.title}</span>
                                <span className="shrink-0 font-mono text-2xs tabular-nums text-[var(--muted)]">
                                  {task.status === "DONE" ? <IconDone size={12} /> : (
                                    <span className="flex items-center gap-1">
                                      {task.status === "RUNNING" && <RunningDots />}
                                      {task.stage}
                                    </span>
                                  )}
                                </span>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                  {state.runs.length > 8 && (
                    <button
                      type="button"
                      onClick={() => setShowAllRuns((value) => !value)}
                      className="h-7 w-full rounded-md text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                    >
                      {showAllRuns ? "收起" : `展开全部 (${state.runs.length})`}
                    </button>
                  )}
                </>
              )}
            </div>
          </Collapse>
        </div>
      </div>

      <div className="shrink-0 space-y-1 border-t border-[var(--border)] px-3 py-3">
        {hasAttention && (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border)] bg-[var(--panel)] px-3 py-2 mb-1">
            {attention.waiting.length > 0 && (
              <Tooltip content="跳至下一个待审批/待回答会话 (Alt+A)">
                <button
                  type="button"
                  onClick={jumpToNextWaiting}
                  className="flex h-6 items-center gap-2 rounded-full bg-[var(--warn-soft)] px-2 text-xs font-medium text-[var(--warn)] transition-opacity hover:opacity-85 cursor-pointer"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--warn)] animate-pulse" />
                  <span>待处理 {attention.waiting.length}</span>
                </button>
              </Tooltip>
            )}
            {attention.running.length > 0 && (
              <span className="flex h-6 items-center gap-1 rounded-full bg-[var(--link-soft)] px-2 text-xs font-medium text-[var(--link)]">
                <RunningDots />
                <span>运行 {attention.running.length}</span>
              </span>
            )}
            <button
              type="button"
              onClick={() => setThreadFilter((v) => v === "all" ? "active" : "all")}
              className={`ml-auto flex h-6 items-center rounded-md px-2 text-xs transition-colors cursor-pointer ${effectiveFilter === "active" ? "bg-[var(--panel-alt)] font-medium text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
            >
              {effectiveFilter === "active" ? "全部" : "仅看活跃"}
            </button>
          </div>
        )}
        <SidebarUpdatePill fallbackVersion={state.appVersion ?? undefined} />
        <div className="flex h-8 items-center gap-1">
          {desktop ? (
            <Tooltip content="切换或管理连接">
              <button
                type="button"
                onClick={() => void desktop.openConnectionManager()}
                className="flex h-8 w-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-ui font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${state.connection === "live" ? "bg-[var(--ok)]" : "bg-[var(--warn)] animate-pulse"}`} />
                <span className="truncate">{desktop.connection.name}</span>
                {desktop.connection.kind !== "local" && <span className="shrink-0 rounded-md border border-[var(--border)] px-1 font-mono text-2xs">{desktop.connection.kind.toUpperCase()}</span>}
                {state.connection !== "live" && <span className="shrink-0 text-xs">重连中…</span>}
                <IconChevronDown size={12} className="ml-auto shrink-0 opacity-50" />
              </button>
            </Tooltip>
          ) : (
            <span className="flex h-8 min-w-0 flex-1 items-center gap-2 px-2 text-ui text-[var(--muted)]">
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${state.connection === "live" ? "bg-[var(--ok)]" : "bg-[var(--warn)] animate-pulse"}`} />
              <span className="truncate">{state.connection === "live" ? "本机守护进程" : "重连中…"}</span>
            </span>
          )}
          <Tooltip content={hasSettingsUpdateDot && updateView.latestVersion ? `设置 (${MOD_KEY},) · 发现新版本 v${updateView.latestVersion}` : `设置 (${MOD_KEY},)`}>
            <button
              type="button"
              aria-label={hasSettingsUpdateDot && updateView.latestVersion ? `设置（发现新版本 v${updateView.latestVersion}）` : "设置"}
              onClick={() => { onOpenSettings(); onCloseMobile?.(); }}
              onPointerEnter={onPreloadSettings}
              onFocus={onPreloadSettings}
              className="relative flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconSettings size={16} />
              {hasSettingsUpdateDot && (
                <span
                  aria-hidden="true"
                  className={`absolute top-1.5 right-1.5 h-2 w-2 rounded-full ring-2 ring-[var(--sidebar)] ${updateView.phase === "downloaded" ? "bg-[var(--ok)]" : "bg-[var(--link)]"}`}
                />
              )}
            </button>
          </Tooltip>
        </div>
      </div>
    </aside>
  );
}


function RunningDots({ className = "text-[var(--link)]" }: { className?: string }) {
  return (
    <span className={`running-dots shrink-0 ${className}`} aria-label="运行中" role="status">
      <span className="running-dot" />
      <span className="running-dot" />
      <span className="running-dot" />
    </span>
  );
}

function RunStatusGlyph({ status }: { status: RunRecord["status"] }) {
  if (status === "RUNNING") return <RunningDots />;
  if (status === "DONE") return <IconDone size={12} className="shrink-0 text-[var(--ok)]" />;
  if (status === "PAUSED") return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warn)]" />;
  return <IconFailed size={12} className="shrink-0 text-[var(--muted)]" />;
}

function ThreadRow({
  thread, selected, renaming, renameText, onRenameText, onStartRename, onCommitRename, onCancelRename, onSelect, assistantRuns,
}: {
  thread: ThreadRecord;
  assistantRuns: ReturnType<typeof groupAssistantRuns>;
  selected: boolean;
  renaming: boolean;
  renameText: string;
  onRenameText: (value: string) => void;
  onStartRename: () => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onSelect: () => void;
}) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const rowBg = selected ? "color-mix(in srgb, var(--text) 9%, var(--sidebar))" : "color-mix(in srgb, var(--text) 5%, var(--sidebar))";

  function closeMenu() {
    setMenuOpen(false);
    setConfirming(false);
  }

  return (
    <div
      onClick={onSelect}
      className={`group relative flex items-center gap-2 rounded-lg px-3 py-2 text-ui transition-colors cursor-pointer ${selected ? "surface-selected font-medium" : thread.status === "RUNNING" ? "text-[var(--text)] hover:bg-[var(--hover)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}
    >
      <ThreadStatusIcon status={thread.status} collabSummary={thread.collab_summary} />
      <div className="min-w-0 flex-1">
        {assistantRuns.length > 0 && (
          <div className="mb-1 flex items-center gap-1">
            {assistantRuns.slice(0, 3).map((run) => (
              <AssistantAvatar key={run.runId} avatar={run.avatar} name={run.name} size={14} ring={assistantStatusMeta(run.status).tone} />
            ))}
            {assistantRuns.length > 3 && <span className="font-mono text-2xs tabular-nums text-[var(--muted)]">+{assistantRuns.length - 3}</span>}
          </div>
        )}
        {renaming ? (
          <input
            autoFocus
            value={renameText}
            onChange={(e) => onRenameText(e.target.value)}
            onBlur={onCommitRename}
            onKeyDown={(e) => {
              if (e.key === "Enter") onCommitRename();
              if (e.key === "Escape") onCancelRename();
            }}
            onClick={(e) => e.stopPropagation()}
            className="w-full rounded-md border border-[var(--border-strong)] bg-[var(--panel)] px-2 py-1 text-ui focus:outline-none"
          />
        ) : (
          <div title={thread.title} className="truncate" onDoubleClick={(e) => { e.stopPropagation(); onStartRename(); }}>
            {thread.title}
          </div>
        )}
        <div className="mt-1 flex items-center gap-2 truncate text-xs text-[var(--muted)]">
          {thread.collab_summary || thread.interaction_mode === "collab" ? (
            <CollabSubtitle summary={thread.collab_summary} />
          ) : thread.interaction_mode === "fusion" ? (
            <>
              <span className="shrink-0 rounded-md bg-[var(--panel-alt)] px-1 text-xs font-medium text-[var(--accent)]">Tandem</span>
              <EngineMark engine={thread.engine} />
              {thread.model && <span className="truncate">{thread.model.replace(/^group\//, "")}</span>}
              {thread.workspace_mode === "worktree" && <span className="inline-flex items-center" title={thread.branch}><IconBranch size={12} /></span>}
            </>
          ) : (
            <>
              <EngineMark engine={thread.engine} />
              {thread.model && <span className="truncate">{thread.model.replace(/^group\//, "")}</span>}
              {thread.workspace_mode === "worktree" && <span className="inline-flex items-center" title={thread.branch}><IconBranch size={12} /></span>}
            </>
          )}
        </div>
      </div>

      {!renaming && (
        <div
          style={{ backgroundColor: rowBg }}
          className={`absolute right-1 top-1/2 flex -translate-y-1/2 items-center rounded-md pl-1 transition-opacity duration-120 group-hover:opacity-100 group-focus-within:opacity-100 ${menuOpen ? "opacity-100" : "opacity-0"}`}
        >
          <Tooltip content="更多">
            <button
              ref={moreRef}
              type="button"
              aria-label="更多操作"
              onClick={(e) => { e.stopPropagation(); if (menuOpen) closeMenu(); else setMenuOpen(true); }}
              className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconMore size={16} />
            </button>
          </Tooltip>
        </div>
      )}

      <Menu
        open={menuOpen}
        onClose={closeMenu}
        anchorRef={moreRef}
        align="end"
        items={[
          { key: "rename", label: "重命名", icon: <IconEdit size={14} />, onSelect: onStartRename },
          { key: "fork", label: "分叉会话", icon: <IconBranch size={14} />, onSelect: () => void forkThread({ thread_id: thread.id }).then(() => pushToast("已分叉新会话", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "分叉失败", "err")) },
          { key: "export-md", label: "导出 Markdown", icon: <IconFile size={14} />, onSelect: () => void exportThreadDownload(thread.id, "markdown").then(() => pushToast("已导出 Markdown", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "导出失败", "err")) },
          { key: "export-json", label: "导出 JSON", icon: <IconCopy size={14} />, onSelect: () => void exportThreadDownload(thread.id, "json").then(() => pushToast("已导出 JSON", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "导出失败", "err")) },
          confirming
            ? { key: "archive", label: "确认归档", icon: <IconArchive size={14} />, danger: true, onSelect: () => void store.archiveThread(thread.id) }
            : { key: "archive", label: "归档", icon: <IconArchive size={14} />, keepOpen: true, onSelect: () => setConfirming(true) },
        ]}
      />
    </div>
  );
}

function EngineMark({ engine }: { engine: EngineName }) {
  const slug = engineBrandSlug(engine);
  const Icon = slug ? iconForBrand(slug) : undefined;
  if (!Icon) return <span className="shrink-0">{engine}</span>;
  return (
    <span title={engine} className="inline-flex shrink-0 items-center">
      <Icon size={12} />
    </span>
  );
}

function CollabSubtitle({ summary }: { summary?: CollabSummary }) {
  if (!summary) return <span>协作 · 4 角色待命</span>;
  const idx = Math.min(summary.task_index + 1, Math.max(summary.task_total, 1));
  const total = summary.task_total;
  const data: Record<string, [string, string]> = {
    ANALYZING: ["协作 · 方案确认中", ""],
    EXECUTING: [`协作 · 任务 ${idx}/${total} 执行`, ""],
    REVIEWING: [`协作 · 任务 ${idx}/${total} 审查`, ""],
    DELIVERING: [`协作 · 第 ${summary.delivery_round} 轮终审`, ""],
    COMPLETED: ["终审通过", "text-[var(--ok)]"],
    FAILED_DELIVERY: ["终审未通过", "text-[var(--err)]"],
    ERROR: ["协作异常", "text-[var(--err)]"],
    CANCELLED: [summary.recoverable ? "协作中断 · 可恢复" : "协作已停止", summary.recoverable ? "text-[var(--warn)]" : ""],
  };
  const [text, cls] = data[summary.phase] ?? ["协作 · 4 角色待命", ""];
  return <span className={cls}>{text}</span>;
}

function ThreadStatusIcon({ status, collabSummary }: { status: ThreadRecord["status"]; collabSummary?: CollabSummary }) {
  if (status === "RUNNING") return <RunningDots />;
  if (status === "WAITING_APPROVAL" || status === "WAITING_INPUT") {
    return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warn)] animate-pulse" />;
  }
  if (status === "ERROR") return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--err)]" />;
  if (status === "IDLE" && collabSummary?.phase === "COMPLETED") return <IconDone size={14} className="shrink-0 text-[var(--ok)]" />;
  if (status === "IDLE" && collabSummary?.phase === "FAILED_DELIVERY") return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--err)]" />;
  if (status === "IDLE" && collabSummary?.recoverable) return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warn)]" />;
  return null;
}

function ArchivedRow({ thread, onRestored, onDeleted }: { thread: ThreadRecord; onRestored: () => void; onDeleted: () => void }) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);

  function closeMenu() {
    setMenuOpen(false);
    setConfirming(false);
  }

  return (
    <div className="group relative flex items-center gap-2 rounded-lg px-3 py-2 text-ui text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)]">
      <IconArchive size={12} className="shrink-0 text-[var(--muted)]" />
      <div className="min-w-0 flex-1">
        <div className="truncate">{thread.title}</div>
        <div className="flex min-w-0 items-center gap-2 truncate text-xs text-[var(--muted)]">
          <EngineMark engine={thread.engine} />
          {thread.model && <span className="truncate">{thread.model.replace(/^group\//, "")}</span>}
        </div>
      </div>
      <button
        ref={moreRef}
        type="button"
        aria-label="已归档会话操作"
        disabled={busy}
        onClick={(e) => { e.stopPropagation(); if (menuOpen) closeMenu(); else setMenuOpen(true); }}
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
      >
        <IconMore size={14} />
      </button>
      <Menu
        open={menuOpen}
        onClose={closeMenu}
        anchorRef={moreRef}
        align="end"
        items={[
          {
            key: "restore", label: "恢复会话", icon: <IconRefresh size={14} />,
            onSelect: () => {
              setBusy(true);
              void restoreThread(thread.id).then((restored) => store.selectThread(restored.id)).then(onRestored).catch((err: unknown) => console.error("restore failed", err)).finally(() => setBusy(false));
            },
          },
          confirming
            ? {
                key: "delete", label: "确认永久删除", icon: <IconTrash size={14} />, danger: true,
                onSelect: () => {
                  setBusy(true);
                  void deleteThread(thread.id).then(onDeleted).catch((err: unknown) => console.error("delete failed", err)).finally(() => setBusy(false));
                },
              }
            : { key: "delete", label: "永久删除", icon: <IconTrash size={14} />, danger: true, keepOpen: true, onSelect: () => setConfirming(true) },
        ]}
      />
    </div>
  );
}

function dirShortName(path: string): string {
  return pathBaseName(path);
}
