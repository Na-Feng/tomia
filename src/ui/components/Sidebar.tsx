import { useEffect, useMemo, useRef, useState } from "react";
import {
  IconAdd, IconArchive, IconChat, IconChevronDown, IconCopy, IconDone, IconFailed, IconFile, IconFolder, IconBranch, IconMore, IconNewThread, IconPause, IconPlay, IconEdit, IconWorkflow, IconSearch, IconSettings, IconStop, IconTrash,
} from "../icons";
import type { CollabSummary, RunRecord, TaskRecord, ThreadRecord } from "../../types";
import { shallowEqual, store, useWorkbenchSelector } from "../store";
import { groupAssistantRuns, isActiveAssistantStatus, assistantStatusMeta } from "../assistantTimeline";
import { AssistantAvatar } from "./AssistantAvatar";
import { getDesktopBridge, type DesktopConnectionSummary } from "../desktop";
import { disambiguateWorkspaceLabels } from "../directoryPickerUtils";
import { dispatchComposerCommand } from "../composerBridge";
import { archiveThreadsBatch, archiveThreadWithUndo, deleteThread, exportThreadDownload, forkThread, restoreThreadsBatch } from "../threadActions";
import { pushToast } from "../toast";
import { selectVisibleThreadsInDir, summarizeThreadAttention } from "../turnInsights";
import { ArchivedThreadsSection, EngineMark } from "./ArchivedThreadsSection";
import { Collapse, CollapseCaret, Dialog, MOD_KEY, Menu, Tooltip, type AnchorPoint, type MenuItem } from "./Overlay";
import { MascotEmpty, TomiaBrandMark } from "./TomiaMascot";
import { SidebarUpdatePill, useResolvedUpdateView } from "./UpdateBanner";

const MENU_ROW = "flex h-8 w-full items-center gap-3 rounded-lg px-3 text-ui font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer";
const COLLAPSED_DIRS_KEY = "tomia.sidebar.collapsedDirs";

function loadCollapsedDirs(): Record<string, boolean> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(COLLAPSED_DIRS_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (v === true) out[k] = true;
    }
    return out;
  } catch {
    return {};
  }
}

function saveCollapsedDirs(map: Record<string, boolean>): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COLLAPSED_DIRS_KEY, JSON.stringify(map));
  } catch {
    // Ignore storage quota or private mode errors.
  }
}

function threadGroupKey(thread: ThreadRecord, fallbackProject?: string | null): string {
  return thread.workspace_mode === "none" ? "__standalone__" : (thread.project_root || thread.cwd || fallbackProject || "默认目录");
}

export function Sidebar({ onCloseMobile, onOpenSettings, onPreloadSettings, onOpenPalette }: { onCloseMobile?: () => void; onOpenSettings: () => void; onPreloadSettings?: () => void; onOpenPalette?: () => void }) {
  const state = useWorkbenchSelector((s) => ({
    threads: s.threads,
    unreadCompletedThreadIds: s.unreadCompletedThreadIds,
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
  const [collapsedDirs, setCollapsedDirs] = useState<Record<string, boolean>>(loadCollapsedDirs);
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const lastRevealedThreadRef = useRef<string | null>(null);
  const [runsOpen, setRunsOpen] = useState(true);
  const [removingWorkspace, setRemovingWorkspace] = useState<{ dirPath: string; label: string; threads: ThreadRecord[] } | null>(null);
  const [removingBusy, setRemovingBusy] = useState(false);
  const [connMenuOpen, setConnMenuOpen] = useState(false);
  const [connList, setConnList] = useState<DesktopConnectionSummary[]>([]);
  const connBtnRef = useRef<HTMLButtonElement | null>(null);
  const [showAllRuns, setShowAllRuns] = useState(false);
  const desktop = getDesktopBridge();
  const unreadSet = useMemo(() => new Set(state.unreadCompletedThreadIds), [state.unreadCompletedThreadIds]);
  const currentThreadId = state.activeKind === "thread" ? state.activeThreadId : null;
  const attention = useMemo(() => summarizeThreadAttention(state.threads), [state.threads]);
  const backgroundRunning = useMemo(
    () => attention.running.filter((t) => t.id !== currentThreadId),
    [attention.running, currentThreadId],
  );

  const groupedThreads = useMemo(() => {
    const groups = new Map<string, ThreadRecord[]>();
    for (const thread of state.threads) {
      const key = threadGroupKey(thread, state.project);
      const list = groups.get(key) ?? [];
      list.push(thread);
      groups.set(key, list);
    }
    return [...groups.entries()];
  }, [state.threads, state.project]);

  const workspaceLabels = useMemo(
    () => disambiguateWorkspaceLabels(groupedThreads.map(([dirPath]) => dirPath).filter((p) => p !== "__standalone__" && p !== "默认目录")),
    [groupedThreads],
  );

  async function confirmRemoveWorkspace() {
    const target = removingWorkspace;
    if (!target) return;
    setRemovingBusy(true);
    try {
      const idleIds = target.threads.filter((t) => !isThreadBusyStatus(t.status)).map((t) => t.id);
      let archivedIds: string[] = [];
      let skippedCount = 0;
      if (idleIds.length > 0) {
        const res = await archiveThreadsBatch(idleIds);
        archivedIds = res.archived;
        skippedCount = res.skipped.length;
      }
      if (target.dirPath !== "默认目录") {
        await store.removeRecentWorkspace(target.dirPath).catch(() => undefined);
      }
      setRemovingWorkspace(null);
      const runningCount = target.threads.length - idleIds.length + skippedCount;
      const summary = archivedIds.length > 0
        ? `已移除工作区「${target.label}」，归档 ${archivedIds.length} 条会话${runningCount > 0 ? `（${runningCount} 条运行中保留）` : ""}`
        : `已从最近目录移除「${target.label}」${runningCount > 0 ? `（${runningCount} 条运行中会话保留）` : ""}`;
      pushToast(summary, "ok", archivedIds.length > 0 ? 5000 : 2800, archivedIds.length > 0 ? {
        label: "撤销",
        onClick: () => void restoreThreadsBatch(archivedIds)
          .then((r) => pushToast(`已恢复 ${r.restored.length} 条会话`, "ok"))
          .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "撤销失败", "err")),
      } : undefined);
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "移除工作区失败", "err");
    } finally {
      setRemovingBusy(false);
    }
  }

  function setDirCollapsed(dirPath: string, collapsed: boolean) {
    setCollapsedDirs((prev) => {
      if (Boolean(prev[dirPath]) === collapsed) return prev;
      const next = { ...prev };
      if (collapsed) next[dirPath] = true;
      else delete next[dirPath];
      saveCollapsedDirs(next);
      return next;
    });
  }

  useEffect(() => {
    if (state.activeKind !== "thread" || !state.activeThreadId) {
      lastRevealedThreadRef.current = null;
      return;
    }
    if (lastRevealedThreadRef.current === state.activeThreadId) return;
    const active = state.threads.find((t) => t.id === state.activeThreadId);
    if (!active) return;
    lastRevealedThreadRef.current = active.id;
    setDirCollapsed(threadGroupKey(active, state.project), false);
  }, [state.activeKind, state.activeThreadId, state.threads, state.project]);

  function startNewThreadInDir(dirPath: string, list: ThreadRecord[]) {
    setDirCollapsed(dirPath, false);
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
    const idx = attention.waiting.findIndex((t) => t.id === currentThreadId);
    const next = attention.waiting[(idx + 1) % attention.waiting.length] ?? attention.waiting[0];
    if (next) {
      void store.selectThread(next.id);
      onCloseMobile?.();
    }
  }

  function jumpToNextRunning() {
    if (attention.running.length === 0) return;
    const idx = attention.running.findIndex((t) => t.id === currentThreadId);
    const next = attention.running[(idx + 1) % attention.running.length] ?? attention.running[0];
    if (next) {
      void store.selectThread(next.id);
      onCloseMobile?.();
    }
  }

  async function commitRename(thread: ThreadRecord) {
    const trimmed = renameText.trim();
    setRenamingId(null);
    if (!trimmed || trimmed === thread.title) return;
    try {
      await store.renameThread(thread.id, trimmed);
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "重命名失败", "err");
    }
  }

  return (
    <aside className="flex h-full w-68 shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] select-none" aria-label="Tomia 工作区侧栏">
      <div className={`shrink-0 space-y-1 border-b border-[var(--border)] px-3 pb-3 desktop-drag-region ${desktop?.platform === "darwin" && !desktop.workspaceTab ? "pt-10" : "pt-3"}`}>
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
              const isExpanded = Boolean(expandedDirs[dirPath]);
              const isStandalone = dirPath === "__standalone__";
              const groupLabel = isStandalone ? "自由对话" : (workspaceLabels[dirPath] ?? dirPath);
              const preview = selectVisibleThreadsInDir(list, {
                expanded: false,
                activeThreadId: state.activeKind === "thread" ? state.activeThreadId : null,
                unreadIds: unreadSet,
              });
              const visibleThreads = isExpanded ? list : preview.visible;
              const canToggleExpand = preview.hiddenCount > 0;
              return (
                <div key={dirPath} className="space-y-1">
                  <WorkspaceGroupHeader
                    dirPath={dirPath}
                    label={groupLabel}
                    isStandalone={isStandalone}
                    threads={list}
                    open={open}
                    onToggle={() => setDirCollapsed(dirPath, !collapsedDirs[dirPath])}
                    onNewThread={() => startNewThreadInDir(dirPath, list)}
                    onRequestRemove={() => setRemovingWorkspace({ dirPath, label: groupLabel, threads: list })}
                  />

                  <Collapse open={open}>
                    <div className="space-y-1">
                      {visibleThreads.map((thread) => (
                        <ThreadRow
                          key={thread.id}
                          thread={thread}
                          selected={state.activeKind === "thread" && state.activeThreadId === thread.id}
                          unread={unreadSet.has(thread.id)}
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
                      {canToggleExpand && (
                        <button
                          type="button"
                          onClick={() => setExpandedDirs((prev) => ({ ...prev, [dirPath]: !prev[dirPath] }))}
                          className="h-7 w-full rounded-md text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                        >
                          {isExpanded ? "收起" : `展开其余 ${preview.hiddenCount} 条`}
                        </button>
                      )}
                    </div>
                  </Collapse>
                </div>
              );
            })}
          </div>
        )}

        <ArchivedThreadsSection onCloseMobile={onCloseMobile} />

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
        {attention.waiting.length > 0 ? (
          <Tooltip content="跳至下一个待审批/待回答会话 (Alt+A)">
            <button
              type="button"
              onClick={jumpToNextWaiting}
              className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg bg-[var(--warn-soft)] px-2 text-xs font-medium text-[var(--warn)] transition-opacity hover:opacity-90 cursor-pointer"
            >
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)] animate-pulse" />
              <span className="min-w-0 truncate">
                待确认 {attention.waiting.length}
                {backgroundRunning.length > 0 ? ` · 后台运行 ${backgroundRunning.length}` : ""}
              </span>
              <span className="ml-auto shrink-0 text-2xs opacity-80">查看</span>
            </button>
          </Tooltip>
        ) : backgroundRunning.length > 0 ? (
          <Tooltip content="切换至后台运行中的会话 (Alt+A)">
            <button
              type="button"
              onClick={jumpToNextRunning}
              className="flex h-8 w-full min-w-0 items-center gap-2 rounded-lg bg-[var(--panel-alt)]/70 px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <RunningDots />
              <span className="min-w-0 truncate">后台运行 {backgroundRunning.length}</span>
              <span className="ml-auto shrink-0 text-2xs text-[var(--muted)]">切换</span>
            </button>
          </Tooltip>
        ) : null}
        <SidebarUpdatePill fallbackVersion={state.appVersion ?? undefined} />
        <div className="flex h-8 items-center gap-1">
          {desktop ? (
            <>
              <Tooltip content="切换或管理连接">
                <button
                  ref={connBtnRef}
                  type="button"
                  onClick={() => {
                    if (!desktop.connections) {
                      void desktop.openConnectionManager();
                      return;
                    }
                    setConnMenuOpen((prev) => !prev);
                    void desktop.connections.list().then(setConnList).catch(() => undefined);
                  }}
                  className="flex h-8 w-full min-w-0 flex-1 items-center gap-2 rounded-lg px-2 text-ui font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                >
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${state.connection === "live" ? "bg-[var(--ok)]" : "bg-[var(--warn)] animate-pulse"}`} />
                  <span className="truncate">{desktop.connection.name}</span>
                  {desktop.connection.kind !== "local" && <span className="shrink-0 rounded-md border border-[var(--border)] px-1 font-mono text-2xs">{desktop.connection.kind.toUpperCase()}</span>}
                  {state.connection !== "live" && <span className="shrink-0 text-xs">重连中…</span>}
                  <IconChevronDown size={12} className="ml-auto shrink-0 opacity-50" />
                </button>
              </Tooltip>
              {desktop.connections && (
                <Menu
                  open={connMenuOpen}
                  anchorRef={connBtnRef}
                  side="top"
                  align="start"
                  className="w-56"
                  onClose={() => setConnMenuOpen(false)}
                  items={[
                    ...connList.map<MenuItem>((item) => ({
                      key: `conn-${item.id}`,
                      label: `${item.name}${item.kind !== "local" ? ` (${item.kind.toUpperCase()})` : ""}`,
                      checked: item.id === desktop.connection.id,
                      onSelect: () => {
                        void desktop.connections?.open(item.id, false).catch((err) => pushToast(err instanceof Error ? err.message : String(err), "err"));
                      },
                    })),
                    {
                      key: "conn-manage",
                      label: "管理远程与连接…",
                      icon: <IconSettings size={14} />,
                      separator: connList.length > 0,
                      onSelect: () => {
                        store.openSettings("lan");
                        onCloseMobile?.();
                      },
                    },
                  ]}
                />
              )}
            </>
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
      <Dialog
        open={removingWorkspace !== null}
        onClose={() => { if (!removingBusy) setRemovingWorkspace(null); }}
        label="移除工作区"
        size="sm"
        className="rounded-xl border border-[var(--border-strong)] p-5 surface-popover"
      >
        {removingWorkspace && (() => {
          const idleCount = removingWorkspace.threads.filter((t) => !isThreadBusyStatus(t.status)).length;
          const busyCount = removingWorkspace.threads.length - idleCount;
          return (
            <div className="space-y-3">
              <div className="text-sm font-semibold text-[var(--text)]">移除工作区「{removingWorkspace.label}」？</div>
              <p className="text-xs leading-relaxed text-[var(--muted)]">
                仅从侧栏与最近目录移除，不会删除本地磁盘上的任何文件。
                {idleCount > 0 ? `该目录下的 ${idleCount} 条空闲会话将移入「已归档」，可随时恢复。` : ""}
                {busyCount > 0 ? ` 当前有 ${busyCount} 条运行中/待确认会话会被保留。` : ""}
              </p>
              <div className="flex items-center justify-end gap-2 pt-1">
                <button
                  type="button"
                  disabled={removingBusy}
                  onClick={() => setRemovingWorkspace(null)}
                  className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={removingBusy}
                  onClick={() => void confirmRemoveWorkspace()}
                  className="h-8 rounded-lg bg-[var(--err)] px-3 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
                >
                  {removingBusy ? "移除中…" : "确认移除"}
                </button>
              </div>
            </div>
          );
        })()}
      </Dialog>
    </aside>
  );
}

function isThreadBusyStatus(status: ThreadRecord["status"]): boolean {
  return status === "RUNNING" || status === "WAITING_APPROVAL" || status === "WAITING_INPUT";
}

function WorkspaceGroupHeader({
  dirPath, label, isStandalone, threads, open, onToggle, onNewThread, onRequestRemove,
}: {
  dirPath: string;
  label: string;
  isStandalone: boolean;
  threads: ThreadRecord[];
  open: boolean;
  onToggle: () => void;
  onNewThread: () => void;
  onRequestRemove: () => void;
}) {
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPoint, setMenuPoint] = useState<AnchorPoint | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const desktop = getDesktopBridge();
  const canReveal = !isStandalone && dirPath !== "默认目录" && desktop?.connection.kind === "local" && Boolean(desktop.revealInFileManager);
  const idleThreads = threads.filter((t) => !isThreadBusyStatus(t.status));

  function closeMenu() {
    setMenuOpen(false);
    setMenuPoint(null);
    setConfirmArchive(false);
  }

  function handleContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    setConfirmArchive(false);
    setMenuPoint({ x: e.clientX, y: e.clientY });
    setMenuOpen(true);
  }

  async function archiveIdleInWorkspace() {
    const ids = idleThreads.map((t) => t.id);
    if (ids.length === 0) return;
    try {
      const res = await archiveThreadsBatch(ids);
      if (res.archived.length > 0) {
        const msg = res.skipped.length > 0 ? `已归档 ${res.archived.length} 条会话，${res.skipped.length} 条跳过` : `已归档「${label}」的 ${res.archived.length} 条会话`;
        pushToast(msg, "ok", 5000, {
          label: "撤销",
          onClick: () => void restoreThreadsBatch(res.archived)
            .then((r) => pushToast(`已恢复 ${r.restored.length} 条会话`, "ok"))
            .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "撤销失败", "err")),
        });
      } else if (res.skipped.length > 0) {
        pushToast(res.skipped[0]?.reason || "没有可归档的空闲会话", "warn");
      }
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "批量归档失败", "err");
    }
  }

  const menuItems: MenuItem[] = [
    { key: "new", label: isStandalone ? "新建自由对话" : "在此目录新建会话", icon: <IconAdd size={14} />, onSelect: onNewThread },
    ...(!isStandalone && dirPath !== "默认目录" ? [
      {
        key: "copy-path", label: "复制目录路径", icon: <IconCopy size={14} />,
        onSelect: () => {
          void navigator.clipboard?.writeText(dirPath)
            .then(() => pushToast("已复制目录路径", "ok"))
            .catch(() => pushToast("复制路径失败", "err"));
        },
      },
    ] : []),
    ...(canReveal ? [
      {
        key: "reveal", label: desktop?.platform === "darwin" ? "在访达中显示" : "在文件管理器中显示", icon: <IconFolder size={14} />,
        onSelect: () => void desktop?.revealInFileManager?.(dirPath).catch(() => pushToast("打开目录失败", "err")),
      },
    ] : []),
    confirmArchive
      ? {
          key: "archive-idle", label: `确认归档 ${idleThreads.length} 条空闲会话`, icon: <IconArchive size={14} />, danger: true, separator: true,
          onSelect: () => void archiveIdleInWorkspace(),
        }
      : {
          key: "archive-idle", label: "归档全部空闲会话", hint: idleThreads.length === 0 ? "均在运行" : `${idleThreads.length}`, icon: <IconArchive size={14} />, separator: true,
          disabled: idleThreads.length === 0, keepOpen: true, onSelect: () => setConfirmArchive(true),
        },
    ...(!isStandalone ? [
      { key: "remove-workspace", label: "移除工作区", icon: <IconTrash size={14} />, danger: true, onSelect: onRequestRemove },
    ] : []),
  ];

  return (
    <div
      onContextMenu={handleContextMenu}
      className="group flex h-7 w-full items-center gap-1 rounded-md pl-2 pr-1 text-xs font-medium text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)]"
    >
      <button
        type="button"
        onClick={onToggle}
        className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
      >
        <CollapseCaret open={open} />
        {isStandalone ? <IconChat size={14} className="shrink-0" /> : <IconFolder size={14} className="shrink-0" />}
        <span className="truncate" title={isStandalone ? "自由对话（未绑定目录）" : dirPath}>{label}</span>
      </button>
      <span className="shrink-0 text-2xs tabular-nums opacity-70">{threads.length}</span>
      <Tooltip content="工作区操作">
        <button
          ref={moreRef}
          type="button"
          aria-label={`${label} 工作区操作`}
          onClick={(e) => {
            e.stopPropagation();
            if (menuOpen && !menuPoint) closeMenu();
            else { setMenuPoint(null); setConfirmArchive(false); setMenuOpen(true); }
          }}
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition hover:bg-[var(--panel-alt)] hover:text-[var(--text)] cursor-pointer ${menuOpen ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"}`}
        >
          <IconMore size={12} />
        </button>
      </Tooltip>
      <Tooltip content={isStandalone ? "新建自由对话" : `在 ${label} 新建会话`}>
        <button
          type="button"
          aria-label={isStandalone ? "新建自由对话" : `在 ${label} 新建会话`}
          onClick={onNewThread}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-[var(--muted)] opacity-70 transition group-hover:opacity-100 group-focus-within:opacity-100 hover:bg-[var(--panel-alt)] hover:text-[var(--text)] cursor-pointer"
        >
          <IconAdd size={12} />
        </button>
      </Tooltip>
      <Menu
        open={menuOpen}
        onClose={closeMenu}
        anchorRef={moreRef}
        anchorPoint={menuPoint}
        align="end"
        className="w-52"
        items={menuItems}
      />
    </div>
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
  thread, selected, unread, renaming, renameText, onRenameText, onStartRename, onCommitRename, onCancelRename, onSelect, assistantRuns,
}: {
  thread: ThreadRecord;
  assistantRuns: ReturnType<typeof groupAssistantRuns>;
  selected: boolean;
  unread: boolean;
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
  const [menuPoint, setMenuPoint] = useState<AnchorPoint | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const busy = isThreadBusyStatus(thread.status);
  const rowBg = selected ? "color-mix(in srgb, var(--text) 9%, var(--sidebar))" : "color-mix(in srgb, var(--text) 5%, var(--sidebar))";

  function closeMenu() {
    setMenuOpen(false);
    setMenuPoint(null);
    setConfirmDelete(false);
  }

  function handleContextMenu(e: React.MouseEvent) {
    if (renaming) return;
    e.preventDefault();
    e.stopPropagation();
    setConfirmDelete(false);
    setMenuPoint({ x: e.clientX, y: e.clientY });
    setMenuOpen(true);
  }

  return (
    <div
      onClick={onSelect}
      onContextMenu={handleContextMenu}
      className={`group relative flex items-center gap-2 rounded-lg px-3 py-2 text-ui transition-colors cursor-pointer ${selected ? "surface-selected font-medium" : thread.status === "RUNNING" || unread ? "text-[var(--text)] hover:bg-[var(--hover)]" : "text-[var(--text-secondary)] hover:bg-[var(--hover)]"}`}
    >
      <ThreadStatusIcon status={thread.status} collabSummary={thread.collab_summary} unread={unread} />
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
            className="w-full select-text rounded-md border border-[var(--border-strong)] bg-[var(--panel)] px-2 py-1 text-ui focus:outline-none"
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
              onClick={(e) => {
                e.stopPropagation();
                if (menuOpen && !menuPoint) closeMenu();
                else { setMenuPoint(null); setConfirmDelete(false); setMenuOpen(true); }
              }}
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
        anchorPoint={menuPoint}
        align="end"
        items={[
          { key: "rename", label: "重命名", icon: <IconEdit size={14} />, onSelect: onStartRename },
          { key: "fork", label: "分叉会话", icon: <IconBranch size={14} />, onSelect: () => void forkThread({ thread_id: thread.id }).then(() => pushToast("已分叉新会话", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "分叉失败", "err")) },
          { key: "export-md", label: "导出 Markdown", icon: <IconFile size={14} />, onSelect: () => void exportThreadDownload(thread.id, "markdown").then(() => pushToast("已导出 Markdown", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "导出失败", "err")) },
          { key: "export-json", label: "导出 JSON", icon: <IconCopy size={14} />, onSelect: () => void exportThreadDownload(thread.id, "json").then(() => pushToast("已导出 JSON", "ok")).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "导出失败", "err")) },
          {
            key: "archive", label: "归档", icon: <IconArchive size={14} />, separator: true,
            onSelect: () => void archiveThreadWithUndo(thread).catch((err: unknown) => pushToast(err instanceof Error ? err.message : "归档失败", "err")),
          },
          confirmDelete
            ? {
                key: "delete", label: "确认永久删除", icon: <IconTrash size={14} />, danger: true,
                onSelect: () => void deleteThread(thread.id)
                  .then(() => pushToast(`已永久删除「${thread.title}」`, "ok"))
                  .catch((err: unknown) => pushToast(err instanceof Error ? err.message : "删除失败", "err")),
              }
            : {
                key: "delete", label: "永久删除", hint: busy ? "运行中" : undefined, icon: <IconTrash size={14} />, danger: true, disabled: busy, keepOpen: true,
                onSelect: () => setConfirmDelete(true),
              },
        ]}
      />
    </div>
  );
}

function CollabSubtitle({ summary }: { summary?: CollabSummary }) {
  if (!summary) return <span>Ensemble · 4 角色待命</span>;
  const idx = Math.min(summary.task_index + 1, Math.max(summary.task_total, 1));
  const total = summary.task_total;
  const data: Record<string, [string, string]> = {
    ANALYZING: ["Ensemble · 方案确认中", ""],
    EXECUTING: [`Ensemble · 任务 ${idx}/${total} 执行`, ""],
    REVIEWING: [`Ensemble · 任务 ${idx}/${total} 审查`, ""],
    DELIVERING: [`Ensemble · 第 ${summary.delivery_round} 轮终审`, ""],
    COMPLETED: ["终审通过", "text-[var(--ok)]"],
    FAILED_DELIVERY: ["终审未通过", "text-[var(--err)]"],
    ERROR: ["Ensemble 异常", "text-[var(--err)]"],
    CANCELLED: [summary.recoverable ? "Ensemble 中断 · 可恢复" : "Ensemble 已停止", summary.recoverable ? "text-[var(--warn)]" : ""],
  };
  const [text, cls] = data[summary.phase] ?? ["Ensemble · 4 角色待命", ""];
  return <span className={cls}>{text}</span>;
}

function ThreadStatusIcon({ status, collabSummary, unread }: { status: ThreadRecord["status"]; collabSummary?: CollabSummary; unread?: boolean }) {
  if (status === "RUNNING") return <RunningDots />;
  if (status === "WAITING_APPROVAL" || status === "WAITING_INPUT") {
    return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warn)] animate-pulse" />;
  }
  if (status === "ERROR") return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--err)]" />;
  if (status === "IDLE" && collabSummary?.phase === "COMPLETED") return <IconDone size={14} className="shrink-0 text-[var(--ok)]" />;
  if (status === "IDLE" && collabSummary?.phase === "FAILED_DELIVERY") return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--err)]" />;
  if (status === "IDLE" && collabSummary?.recoverable) return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--warn)]" />;
  if (status === "IDLE" && unread) return <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--ok)]" title="有新回复" />;
  return null;
}
