import { lazy, startTransition, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { IconArrowLeft, IconPanelClose, IconOutline, IconSearch, IconSidebarLeft } from "./icons";
import { MascotLoading, TomiaHeroBanner } from "./components/TomiaMascot";
import { illustration } from "./mascotAssets";
import { shallowEqual, store, useMediaQuery, useWorkbenchSelector } from "./store";
import { groupAssistantRuns, isActiveAssistantStatus } from "./assistantTimeline";
import { dispatchComposerCommand } from "./composerBridge";
import { deleteThread } from "./threadActions";
import { pushToast } from "./toast";
import { computeDocumentTitle, summarizeThreadAttention } from "./turnInsights";
import { shellDisplayLabel, toolCategory } from "./timelineUtils";
import { Sidebar } from "./components/Sidebar";
import { ThreadTabBar } from "./components/ThreadTabBar";
import { Composer, type ComposerExternalDraft } from "./components/Composer";
import {
  closeIdleThreadTabs, closeOtherThreadTabs, closeThreadTab, loadOpenThreadTabs, openThreadTab,
  pruneThreadTabs, saveOpenThreadTabs, togglePinThreadTab, type OpenThreadTab,
} from "./threadTabs";
import { ToastViewport } from "./components/ToastViewport";
import { Dialog, ErrorBoundary, MOD_KEY, Tooltip, hasOpenLayer } from "./components/Overlay";
import { getDesktopBridge } from "./desktop";
import { bindAudioUnlock, clearDesktopAttention, syncDesktopBadge, useNotificationSettings } from "./notifications";
import { initDesktopUpdateBridge, useUpdateState } from "./update";
import { UpdateBanner } from "./components/UpdateBanner";

const ConversationPane = lazy(() => import("./components/ConversationPane").then((m) => ({ default: m.ConversationPane })));
const SettingsWorkspace = lazy(() => import("./components/SettingsWorkspace").then((m) => ({ default: m.SettingsWorkspace })));
const WorkspaceDiffPane = lazy(() => import("./components/WorkspaceDiffPane").then((m) => ({ default: m.WorkspaceDiffPane })));
const PipelineRunView = lazy(() => import("./components/PipelineRunView").then((m) => ({ default: m.PipelineRunView })));
const PipelineTaskView = lazy(() => import("./components/PipelineTaskView").then((m) => ({ default: m.PipelineTaskView })));
const PipelineLaunchView = lazy(() => import("./components/PipelineLaunchView").then((m) => ({ default: m.PipelineLaunchView })));
const CommandPalette = lazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
const UpdateModal = lazy(() => import("./components/UpdateModal").then((m) => ({ default: m.UpdateModal })));

let settingsChunkRequested = false;
function preloadSettings(): void {
  if (settingsChunkRequested) return;
  settingsChunkRequested = true;
  void import("./components/SettingsWorkspace").catch(() => { settingsChunkRequested = false; });
}

export function DraftWelcomeStage({
  externalDraft,
  onConsumedDraft,
}: {
  externalDraft: ComposerExternalDraft | null;
  onConsumedDraft: () => void;
}) {
  return (
    <div className="welcome-stage-bg flex min-h-0 flex-1 overflow-y-auto px-6 py-12">
      <div className="m-auto flex w-full max-w-3xl flex-col gap-8">
        <TomiaHeroBanner />
        <div className="space-y-2 text-center">
          <h1 className="text-xl font-semibold tracking-tight">开始一个新的开发会话</h1>
          <p className="text-ui text-[var(--muted)]">选择目录或切换自由对话，输入需求或粘贴截图开始</p>
        </div>
        <Composer variant="centered" externalDraft={externalDraft} onConsumedDraft={onConsumedDraft} />
      </div>
    </div>
  );
}

function PetStatusBridge() {
  const pet = getDesktopBridge()?.pet;
  const snap = useWorkbenchSelector((s) => {
    const { waiting, running, errored } = summarizeThreadAttention(s.threads);
    const unread = s.unreadCompletedThreadIds;
    const target = waiting[0] ?? errored[0] ?? (unread.length > 0 ? s.threads.find((t) => t.id === unread[0]) : undefined) ?? running[0];
    let headline: string | undefined;
    if (running[0]) {
      const items = s.itemsByThread[running[0].id] ?? [];
      const activeTool = [...items].reverse().find((row) => row.kind === "tool" && row.data.status === "running" && !row.data.actor);
      if (activeTool) {
        const cat = toolCategory(activeTool);
        headline = cat === "shell" ? `${shellDisplayLabel(activeTool)}…`
          : cat === "edit" ? `正在编辑 ${String(activeTool.data.file_path ?? "文件")}…`
          : cat === "read" ? `正在查阅 ${String(activeTool.data.file_path ?? "文件")}…`
          : cat === "search" ? `正在搜索 ${String(activeTool.data.pattern ?? "引用")}…`
          : cat === "image" ? "正在生成图片…"
          : "正在处理任务…";
      } else {
        const phase = s.livePhaseByThread[running[0].id]?.phase;
        headline = phase === "starting" ? "启动引擎会话…" : phase === "compacting" ? "正在压缩上下文…" : phase === "generating_image" ? "正在生成图片…" : s.liveDeltaByThread[running[0].id] ? "生成回复…" : "思考中…";
      }
    }
    return {
      runningCount: running.length,
      waitingCount: waiting.length,
      unreadCount: unread.length,
      errorCount: errored.length,
      headline,
      targetThreadId: target?.id,
      targetTitle: target?.title,
      disconnected: s.connection !== "live",
    };
  }, shallowEqual);

  useEffect(() => {
    if (!pet) return;
    const timer = window.setTimeout(() => {
      pet.reportStatus({
        runningCount: snap.runningCount,
        waitingCount: snap.waitingCount,
        unreadCount: snap.unreadCount,
        errorCount: snap.errorCount,
        disconnected: snap.disconnected,
        ...(snap.headline ? { headline: snap.headline } : {}),
        ...(snap.targetThreadId ? { targetThreadId: snap.targetThreadId } : {}),
        ...(snap.targetTitle ? { targetTitle: snap.targetTitle } : {}),
      });
    }, 150);
    return () => window.clearTimeout(timer);
  }, [pet, snap.runningCount, snap.waitingCount, snap.unreadCount, snap.errorCount, snap.headline, snap.targetThreadId, snap.targetTitle, snap.disconnected]);

  return null;
}

export function App() {
  const state = useWorkbenchSelector((s) => ({
    auth: s.auth,
    routeView: s.route.view,
    inspectorOpen: s.inspector.open,
    inspectorMaximized: s.inspector.maximized,
    activeKind: s.activeKind,
    activeThreadId: s.activeThreadId,
    activeRunId: s.activeRunId,
    activeTaskId: s.activeTaskId,
    threads: s.threads,
    unreadCompletedThreadIds: s.unreadCompletedThreadIds,
    activeThread: s.activeKind === "thread" && s.activeThreadId ? s.threads.find((t) => t.id === s.activeThreadId) : undefined,
    runStatus: s.runDetail?.run.id === s.activeRunId ? s.runDetail?.run.status : s.runs.find((run) => run.id === s.activeRunId)?.status,
    taskBriefId: s.taskDetail?.task.brief_id ?? s.taskDetail?.task.brief.id,
    taskTitle: s.taskDetail?.task.brief.title ?? s.tasks.find((task) => task.id === s.activeTaskId)?.brief.title ?? s.activeTaskId,
    taskRunId: s.taskDetail?.task.run_id ?? s.tasks.find((t) => t.id === s.activeTaskId)?.run_id ?? s.activeRunId ?? "运行",
    changes: s.changes,
    assistantActive: s.activeKind === "thread" && s.activeThreadId ? groupAssistantRuns(s.itemsByThread[s.activeThreadId] ?? []).filter((run) => isActiveAssistantStatus(run.status)).length : 0,
    appVersion: s.appVersion,
    error: s.error,
  }), shallowEqual);
  const inSettings = state.routeView === "settings";
  const [tokenInput, setTokenInput] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [showSidebar, setShowSidebar] = useState(true);
  const [mobileMenu, setMobileMenu] = useState(false);
  const [composerDraft, setComposerDraft] = useState<ComposerExternalDraft | null>(null);
  const [outlineState, setOutlineState] = useState<{ threadId: string | null; open: boolean }>({ threadId: null, open: false });
  const [searchState, setSearchState] = useState<{ threadId: string | null; open: boolean }>({ threadId: null, open: false });
  const [settingsReady, setSettingsReady] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [headerRename, setHeaderRename] = useState<{ threadId: string; text: string } | null>(null);
  const [deletingThread, setDeletingThread] = useState<{ id: string; title: string } | null>(null);
  const [deletingBusy, setDeletingBusy] = useState(false);
  const [openTabs, setOpenTabs] = useState<OpenThreadTab[]>(loadOpenThreadTabs);
  const openTabsRef = useRef(openTabs);
  openTabsRef.current = openTabs;

  const updateOpenTabs = useCallback((updater: (prev: OpenThreadTab[]) => OpenThreadTab[]) => {
    setOpenTabs((prev) => {
      const next = updater(prev);
      if (next.length === prev.length && next.every((item, idx) => item.id === prev[idx]?.id && item.pinned === prev[idx]?.pinned && item.lastActiveAt === prev[idx]?.lastActiveAt)) {
        return prev;
      }
      saveOpenThreadTabs(next);
      return next;
    });
  }, []);

  const handleCloseTab = useCallback((threadId: string) => {
    const snap = store.getSnapshot();
    const activeId = snap.activeKind === "thread" ? snap.activeThreadId : null;
    const { tabs: nextTabs, nextActiveId } = closeThreadTab(openTabsRef.current, threadId, activeId);
    setOpenTabs(nextTabs);
    saveOpenThreadTabs(nextTabs);
    if (nextActiveId !== undefined) {
      if (nextActiveId) void store.selectThread(nextActiveId);
      else store.startNewThreadDraft();
    }
  }, []);
  const consumeComposerDraft = useCallback(() => setComposerDraft(null), []);
  const isMd = useMediaQuery("(min-width: 768px)");
  const isLg = useMediaQuery("(min-width: 1024px)");
  const desktopBridge = getDesktopBridge();
  const desktopPlatform = desktopBridge?.platform;
  const macDesktop = !desktopBridge?.workspaceTab && desktopPlatform === "darwin";
  const overlayDesktop = !desktopBridge?.workspaceTab && (desktopPlatform === "win32" || desktopPlatform === "linux");
  const updateState = useUpdateState();
  const notificationSettings = useNotificationSettings();

  useEffect(() => {
    const unbindUpdate = initDesktopUpdateBridge();
    const unbindRemoteSettings = getDesktopBridge()?.onOpenRemoteSettings?.(() => store.openSettings("lan"));
    void store.init();
    const unbindAudio = bindAudioUnlock();
    function onWindowFocused() {
      if (typeof document !== "undefined" && document.hidden) return;
      clearDesktopAttention();
      const snap = store.getSnapshot();
      if (snap.route.view === "workbench" && snap.activeKind === "thread" && snap.activeThreadId) {
        store.markThreadRead(snap.activeThreadId);
      }
    }
    window.addEventListener("focus", onWindowFocused);
    document.addEventListener("visibilitychange", onWindowFocused);
    function onKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        if (window.innerWidth < 768) setMobileMenu((v) => !v);
        else setShowSidebar((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        store.toggleInspector();
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "m") {
        if (store.getSnapshot().route.view === "workbench") {
          e.preventDefault();
          store.toggleInspectorMaximized();
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === "f") {
        const snap = store.getSnapshot();
        if (snap.route.view === "workbench" && snap.activeKind === "thread" && snap.activeThreadId) {
          e.preventDefault();
          const tid = snap.activeThreadId;
          setSearchState((prev) => ({ threadId: tid, open: prev.threadId === tid ? !prev.open : true }));
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key === "/") {
        if (store.getSnapshot().route.view === "workbench") {
          e.preventDefault();
          dispatchComposerCommand({ type: "focus" });
        }
      } else if (e.altKey && !e.metaKey && !e.ctrlKey && e.key.toLowerCase() === "a") {
        const snap = store.getSnapshot();
        const { waiting, running } = summarizeThreadAttention(snap.threads);
        const pool = waiting.length > 0 ? waiting : running;
        if (pool.length > 0) {
          e.preventDefault();
          const idx = pool.findIndex((t) => t.id === snap.activeThreadId);
          const next = pool[(idx + 1) % pool.length] ?? pool[0];
          if (next) void store.selectThread(next.id);
        } else {
          pushToast("当前没有待处理或运行中的会话", "info");
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "t") {
        if (store.getSnapshot().route.view === "workbench" && !hasOpenLayer()) {
          e.preventDefault();
          store.startNewThreadDraft();
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "w") {
        const snap = store.getSnapshot();
        if (snap.route.view === "workbench" && snap.activeKind === "thread" && snap.activeThreadId && !hasOpenLayer() && openTabsRef.current.some((t) => t.id === snap.activeThreadId)) {
          e.preventDefault();
          handleCloseTab(snap.activeThreadId);
        }
      } else if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
        const snap = store.getSnapshot();
        if (snap.route.view === "workbench" && !hasOpenLayer()) {
          const validIds = new Set(snap.threads.filter((t) => t.status !== "ARCHIVED").map((t) => t.id));
          const visibleTabs = openTabsRef.current.filter((t) => validIds.has(t.id));
          const target = visibleTabs[Number(e.key) - 1];
          if (target) {
            e.preventDefault();
            void store.selectThread(target.id);
          }
        }
      } else if (e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Tab") {
        const snap = store.getSnapshot();
        if (snap.route.view === "workbench" && !hasOpenLayer()) {
          const validIds = new Set(snap.threads.filter((t) => t.status !== "ARCHIVED").map((t) => t.id));
          const visibleTabs = openTabsRef.current.filter((t) => validIds.has(t.id));
          if (visibleTabs.length > 1) {
            e.preventDefault();
            const idx = visibleTabs.findIndex((t) => t.id === snap.activeThreadId);
            const delta = e.shiftKey ? -1 : 1;
            const next = visibleTabs[(idx < 0 ? 0 : (idx + delta + visibleTabs.length) % visibleTabs.length)];
            if (next) void store.selectThread(next.id);
          }
        }
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        if (store.getSnapshot().route.view === "settings") store.requestCloseSettings();
        else store.openSettings();
      } else if (e.key === "Escape") {
        if (store.getSnapshot().route.view === "workbench" && store.getSnapshot().inspector.maximized && !hasOpenLayer()) {
          e.preventDefault();
          store.setInspectorMaximized(false);
        }
      }
    }
    window.addEventListener("keydown", onKeyDown);
    const idleId = typeof window.requestIdleCallback === "function"
      ? window.requestIdleCallback(() => preloadSettings())
      : window.setTimeout(preloadSettings, 500);
    return () => {
      unbindUpdate();
      unbindRemoteSettings?.();
      unbindAudio();
      window.removeEventListener("focus", onWindowFocused);
      document.removeEventListener("visibilitychange", onWindowFocused);
      window.removeEventListener("keydown", onKeyDown);
      if (typeof window.cancelIdleCallback === "function") window.cancelIdleCallback(idleId);
      else window.clearTimeout(idleId);
    };
  }, [handleCloseTab]);

  useEffect(() => {
    if (state.auth !== "ready") return;
    updateOpenTabs((prev) => {
      const pruned = pruneThreadTabs(prev, state.threads);
      if (state.activeKind === "thread" && state.activeThreadId && state.threads.some((t) => t.id === state.activeThreadId && t.status !== "ARCHIVED")) {
        return openThreadTab(pruned, state.activeThreadId, state.threads);
      }
      return pruned;
    });
  }, [state.auth, state.activeKind, state.activeThreadId, state.threads, updateOpenTabs]);

  useEffect(() => {
    if (inSettings && !settingsReady) startTransition(() => setSettingsReady(true));
  }, [inSettings, settingsReady]);

  useEffect(() => {
    document.title = computeDocumentTitle(state.threads, state.activeThread, state.unreadCompletedThreadIds.length);
  }, [state.threads, state.activeThread, state.unreadCompletedThreadIds]);

  useEffect(() => {
    const waitingCount = summarizeThreadAttention(state.threads).waiting.length;
    syncDesktopBadge(waitingCount + state.unreadCompletedThreadIds.length, notificationSettings);
  }, [state.threads, state.unreadCompletedThreadIds, notificationSettings]);

  if (state.auth === "loading") {
    return <div className="h-full desktop-drag-region"><MascotLoading label="正在连接 Tomia 守护进程..." className="h-full" /></div>;
  }

  if (state.auth === "unauthorized") {
    return (
      <div className="welcome-stage-bg flex h-full items-center justify-center p-4 bg-[var(--sidebar)] desktop-drag-region">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setAuthError(null);
            void store.authenticate(tokenInput).catch((err) => setAuthError(err instanceof Error ? err.message : "令牌无效"));
          }}
          className="w-full max-w-sm rounded-xl border border-[var(--border-strong)] p-6 space-y-4 surface-popover"
        >
          <div className="flex items-center gap-3">
            <img src={illustration(authError ? "scene-warning" : "state-wave")} width={52} height={52} alt="" className={authError ? "animate-mascot-float" : undefined} />
            <div>
              <h1 className="text-base font-semibold">连接 Tomia 工作台</h1>
              <p className="text-xs text-[var(--muted)]">本机回环安全会话</p>
            </div>
          </div>
          <p className="text-ui text-[var(--muted)]">
            在终端运行 <code className="rounded-md bg-[var(--panel-alt)] px-2 py-1 text-xs font-mono">tomia daemon status</code> 获取访问令牌。
          </p>
          <input
            type="password"
            value={tokenInput}
            onChange={(e) => setTokenInput(e.target.value)}
            placeholder="粘贴会话令牌..."
            className="h-9 w-full rounded-lg border border-[var(--border-strong)] bg-[var(--panel-alt)] px-3 text-sm focus:border-[var(--border-strong)] focus:outline-none"
          />
          {authError && <div className="text-ui text-[var(--err)]">{authError}</div>}
          <button type="submit" className="h-9 w-full rounded-lg bg-[var(--brand)] text-sm font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] cursor-pointer">
            进入工作台
          </button>
        </form>
      </div>
    );
  }

  const showSettings = inSettings && settingsReady;
  const inspectorOpen = state.inspectorOpen;
  const inspectorMax = inspectorOpen && state.inspectorMaximized && isLg;
  const activeThread = state.activeThread;
  const mobileMenuOpen = mobileMenu && !isMd;
  const outlineOpen = outlineState.threadId === state.activeThreadId && outlineState.open;
  function setOutlineOpen(open: boolean) {
    setOutlineState({ threadId: state.activeThreadId ?? null, open });
  }
  const searchOpen = searchState.threadId === state.activeThreadId && searchState.open;
  function setSearchOpen(open: boolean) {
    setSearchState({ threadId: state.activeThreadId ?? null, open });
  }
  const additions = state.changes.reduce((sum, file) => sum + file.additions, 0);
  const deletions = state.changes.reduce((sum, file) => sum + file.deletions, 0);

  function populateComposer(text: string, files?: string[]) {
    setComposerDraft({ text, ...(files?.length ? { files } : {}), nonce: Date.now() });
  }

  function startHeaderRename() {
    if (!activeThread) return;
    setHeaderRename({ threadId: activeThread.id, text: activeThread.title });
  }

  async function commitHeaderRename() {
    const current = headerRename;
    setHeaderRename(null);
    if (!current) return;
    const trimmed = current.text.trim();
    const target = state.threads.find((t) => t.id === current.threadId);
    if (!trimmed || !target || trimmed === target.title) return;
    try {
      await store.renameThread(current.threadId, trimmed);
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "重命名失败", "err");
    }
  }

  async function confirmDeleteActiveThread() {
    const target = deletingThread;
    if (!target) return;
    setDeletingBusy(true);
    try {
      await deleteThread(target.id);
      setDeletingThread(null);
      pushToast(`已永久删除「${target.title}」`, "ok");
    } catch (err: unknown) {
      pushToast(err instanceof Error ? err.message : "删除失败", "err");
    } finally {
      setDeletingBusy(false);
    }
  }

  function toggleSidebar() {
    if (window.innerWidth < 768) setMobileMenu((v) => !v);
    else setShowSidebar((v) => !v);
  }

  return (
    <>
    <div className={showSettings ? "hidden" : "flex h-full w-full overflow-hidden bg-[var(--bg)]"} inert={showSettings}>
      <div style={{ width: showSidebar ? 272 : 0 }} className="hidden md:block h-full shrink-0 overflow-hidden transition-[width] duration-220 ease-out" inert={!showSidebar}>
        <Sidebar onOpenSettings={() => store.openSettings()} onPreloadSettings={preloadSettings} onOpenPalette={() => setPaletteOpen(true)} />
      </div>

      <Dialog open={mobileMenuOpen} onClose={() => setMobileMenu(false)} label="侧栏" placement="left" className="h-full" overlayClassName="bg-black/40">
        <Sidebar onCloseMobile={() => setMobileMenu(false)} onOpenSettings={() => { setMobileMenu(false); store.openSettings(); }} onPreloadSettings={preloadSettings} onOpenPalette={() => { setMobileMenu(false); setPaletteOpen(true); }} />
      </Dialog>

      <main className={inspectorMax ? "hidden" : "flex min-w-0 flex-1 flex-col"} inert={inspectorMax}>
        <header className={`flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] surface-glass desktop-drag-region ${macDesktop && !showSidebar ? "desktop-inset-macos" : "pl-4"} ${overlayDesktop ? "desktop-inset-overlay" : "pr-4"}`}>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Tooltip content="侧栏" shortcut={`${MOD_KEY}B`} side="bottom">
              <button
                type="button"
                aria-label="切换侧栏"
                onClick={toggleSidebar}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <IconSidebarLeft size={16} />
              </button>
            </Tooltip>

            {state.activeKind === "thread" ? (
              <ThreadTabBar
                tabs={openTabs}
                threads={state.threads}
                activeThreadId={state.activeThreadId}
                unreadIds={state.unreadCompletedThreadIds}
                renaming={headerRename}
                onSelect={(id) => void store.selectThread(id)}
                onClose={handleCloseTab}
                onNewDraft={() => store.startNewThreadDraft()}
                onTogglePin={(id) => updateOpenTabs((prev) => togglePinThreadTab(prev, id))}
                onCloseOthers={(keepId) => {
                  updateOpenTabs((prev) => closeOtherThreadTabs(prev, keepId));
                  if (state.activeThreadId !== keepId) void store.selectThread(keepId);
                }}
                onCloseIdle={() => updateOpenTabs((prev) => closeIdleThreadTabs(prev, state.threads, state.activeThreadId))}
                onStartRename={(thread) => setHeaderRename({ threadId: thread.id, text: thread.title })}
                onChangeRename={(text) => setHeaderRename((prev) => (prev ? { ...prev, text } : null))}
                onCommitRename={() => void commitHeaderRename()}
                onCancelRename={() => setHeaderRename(null)}
              />
            ) : (
            <div className="flex min-w-0 items-center gap-2">
              {state.activeKind === "run" && (
                <>
                  <button
                    type="button"
                    onClick={() => store.returnToThreadFromTask()}
                    className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconArrowLeft size={16} />
                    <span>返回会话</span>
                  </button>
                  <span className="shrink-0 text-ui text-[var(--muted)]">流水线运行</span>
                  <span className="min-w-0 truncate font-mono text-ui font-medium">{state.activeRunId}</span>
                  {state.runStatus && <span className="shrink-0 rounded-full bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--muted)]">{state.runStatus}</span>}
                </>
              )}
              {state.activeKind === "task" && (
                <>
                  <button
                    type="button"
                    onClick={() => void store.returnToRunFromTask()}
                    className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconArrowLeft size={16} />
                    <span>返回运行总览</span>
                  </button>
                  <span className="shrink-0 rounded-full bg-[var(--panel-alt)] px-2 py-1 font-mono text-2xs tabular-nums text-[var(--muted)]">
                    流水线 · {state.taskRunId}
                  </span>
                  <span className="min-w-0 truncate text-ui font-medium">{state.taskBriefId ? `${state.taskBriefId}: ` : ""}{state.taskTitle}</span>
                </>
              )}
              {state.activeKind === "pipeline_new" && (
                <>
                  <button
                    type="button"
                    onClick={() => store.returnToThreadFromTask()}
                    className="flex h-8 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconArrowLeft size={16} />
                    <span>返回会话</span>
                  </button>
                  <span className="truncate text-ui font-medium">新建流水线</span>
                </>
              )}
            </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1">
            {activeThread?.pipeline_task_id && (
              <button
                type="button"
                onClick={() => void store.selectTask(activeThread.pipeline_task_id!, activeThread.pipeline_run_id)}
                className="flex h-8 items-center rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                返回流水线任务
              </button>
            )}
            {state.error && <span className="max-w-xs truncate text-xs text-[var(--err)] mr-1">{state.error}</span>}
            {activeThread && (
              <>
                <Tooltip content="搜索对话内容" shortcut={`${MOD_KEY}⇧F`} side="bottom">
                  <button
                    type="button"
                    aria-label="搜索对话内容"
                    onClick={() => setSearchOpen(!searchOpen)}
                    className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${searchOpen ? "bg-[var(--panel-alt)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                  >
                    <IconSearch size={16} />
                  </button>
                </Tooltip>
                <Tooltip content="对话目录" side="bottom">
                  <button
                    type="button"
                    aria-label="对话目录"
                    onClick={() => setOutlineOpen(!outlineOpen)}
                    className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors cursor-pointer ${outlineOpen ? "bg-[var(--panel-alt)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
                  >
                    <IconOutline size={16} />
                  </button>
                </Tooltip>
              </>
            )}
            <Tooltip content="右侧工具面板" shortcut={`${MOD_KEY}J`} side="bottom">
              <button
                type="button"
                aria-label="切换右侧工具面板"
                onClick={() => store.toggleInspector()}
                className={`flex h-8 items-center gap-2 rounded-lg px-2 text-xs font-medium transition-colors cursor-pointer ${inspectorOpen ? "bg-[var(--panel-alt)] text-[var(--text)] ring-1 ring-[var(--border-strong)]" : state.changes.length > 0 ? "bg-[var(--panel)] border border-[var(--border)] text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
              >
                <IconPanelClose size={16} />
                {state.assistantActive > 0 && <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--accent)] px-1 font-mono text-2xs text-[var(--on-solid)]">{state.assistantActive}</span>}
                {state.changes.length > 0 && (
                  <span className="flex items-center gap-1 font-mono text-2xs tabular-nums">
                    <span>{state.changes.length} 文件</span>
                    <span className="text-[var(--ok)]">+{additions}</span>
                    <span className="text-[var(--err)]">-{deletions}</span>
                  </span>
                )}
              </button>
            </Tooltip>
          </div>
        </header>

        <UpdateBanner fallbackVersion={state.appVersion ?? undefined} />

        {state.activeKind === "thread" && !activeThread ? (
          <DraftWelcomeStage externalDraft={composerDraft} onConsumedDraft={consumeComposerDraft} />
        ) : state.activeKind === "run" ? (
          <ErrorBoundary label="运行总览">
            <Suspense fallback={<MascotLoading label="正在加载运行总览..." className="flex-1" />}>
              <PipelineRunView key={state.activeRunId ?? ""} />
            </Suspense>
          </ErrorBoundary>
        ) : state.activeKind === "task" ? (
          <ErrorBoundary label="任务详情">
            <Suspense fallback={<MascotLoading label="正在加载任务详情..." className="flex-1" />}>
              <PipelineTaskView key={state.activeTaskId ?? ""} />
            </Suspense>
          </ErrorBoundary>
        ) : state.activeKind === "pipeline_new" ? (
          <ErrorBoundary label="新建流水线">
            <Suspense fallback={<MascotLoading label="正在加载启动舞台..." className="flex-1" />}>
              <PipelineLaunchView />
            </Suspense>
          </ErrorBoundary>
        ) : (
          <>
            <ErrorBoundary label="对话区">
              <Suspense fallback={<MascotLoading label="正在加载对话..." className="flex-1" />}>
                <ConversationPane
                  key={`thread:${state.activeThreadId ?? ""}`}
                  outlineOpen={outlineOpen}
                  onOutlineOpenChange={setOutlineOpen}
                  searchOpen={searchOpen}
                  onSearchOpenChange={setSearchOpen}
                  onEditUserMessage={(body, files) => populateComposer(body, files)}
                />
              </Suspense>
            </ErrorBoundary>
            <Composer variant="docked" externalDraft={composerDraft} onConsumedDraft={consumeComposerDraft} />
          </>
        )}
      </main>

      <div className={inspectorMax ? "hidden lg:flex h-full min-w-0 flex-1" : "hidden lg:flex h-full"}>
        <Suspense fallback={null}>
          <WorkspaceDiffPane open={inspectorOpen} maximized={inspectorMax} />
        </Suspense>
      </div>
      <Dialog open={inspectorOpen && !isLg} onClose={() => store.setInspectorOpen(false)} label="右侧工具面板" placement="right" className="h-full max-w-[92vw]" overlayClassName="bg-black/40">
        <Suspense fallback={null}>
          <WorkspaceDiffPane open variant="drawer" />
        </Suspense>
      </Dialog>

    </div>
    {showSettings && (
      <Suspense fallback={<MascotLoading label="正在加载设置..." className="h-full" />}>
        <SettingsWorkspace />
      </Suspense>
    )}
    {paletteOpen && (
      <Suspense fallback={null}>
        <CommandPalette
          open={paletteOpen}
          onClose={() => setPaletteOpen(false)}
          onOpenSearch={() => setSearchOpen(true)}
          onRenameActiveThread={() => { window.requestAnimationFrame(() => startHeaderRename()); }}
          onRequestDeleteActiveThread={() => {
            if (activeThread) {
              const snapshot = { id: activeThread.id, title: activeThread.title };
              window.requestAnimationFrame(() => setDeletingThread(snapshot));
            }
          }}
        />
      </Suspense>
    )}
    <Dialog
      open={deletingThread !== null}
      onClose={() => { if (!deletingBusy) setDeletingThread(null); }}
      label="永久删除会话"
      size="sm"
      className="rounded-xl border border-[var(--border-strong)] p-5 surface-popover"
    >
      {deletingThread && (
        <div className="space-y-3">
          <div className="text-sm font-semibold text-[var(--text)]">永久删除「{deletingThread.title}」？</div>
          <p className="text-xs leading-relaxed text-[var(--muted)]">
            永久删除后无法恢复，相关历史消息与隔离 Worktree 会一并清理（不会影响本地项目主目录文件）。
          </p>
          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              disabled={deletingBusy}
              onClick={() => setDeletingThread(null)}
              className="h-8 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
            >
              取消
            </button>
            <button
              type="button"
              disabled={deletingBusy}
              onClick={() => void confirmDeleteActiveThread()}
              className="h-8 rounded-lg bg-[var(--err)] px-3 text-xs font-medium text-white transition-opacity hover:opacity-90 disabled:opacity-50 cursor-pointer"
            >
              {deletingBusy ? "删除中…" : "确认永久删除"}
            </button>
          </div>
        </div>
      )}
    </Dialog>
    {updateState.modalOpen && (
      <Suspense fallback={null}>
        <UpdateModal fallbackVersion={state.appVersion ?? undefined} />
      </Suspense>
    )}
    <ToastViewport />
    {desktopBridge?.pet && <PetStatusBridge />}
    </>
  );
}
