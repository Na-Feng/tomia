import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { WorkspaceTreeEntry } from "../../types";
import { rpc } from "../api";
import { dispatchComposerCommand } from "../composerBridge";
import { IconArrowLeft, IconChevronDown, IconChevronRight, IconCopy, IconFile, IconFolder, IconMention, IconRefresh, IconSearch } from "../icons";
import { store, useWorkbench } from "../store";
import { pushToast } from "../toast";
import { Tooltip } from "./Overlay";
import { MascotEmpty } from "./TomiaMascot";
import { FilePreviewPane } from "./FilePreviewPane";
import { SandboxPreviewPane } from "./WorkspaceDiffPane";

interface TreeResponse {
  root: string;
  dir: string;
  entries: WorkspaceTreeEntry[];
}

export function InspectorFilesTab() {
  const state = useWorkbench();
  const thread = state.activeThreadId ? state.threads.find((t) => t.id === state.activeThreadId) : undefined;
  const threadId = thread?.id ?? undefined;
  const noWorkspace = thread ? thread.workspace_mode === "none" : !state.project;

  const [query, setQuery] = useState("");
  const [rootPath, setRootPath] = useState("");
  const [rootEntries, setRootEntries] = useState<WorkspaceTreeEntry[]>([]);
  const [childrenByDir, setChildrenByDir] = useState<Record<string, WorkspaceTreeEntry[]>>({});
  const [expandedDirs, setExpandedDirs] = useState<Record<string, boolean>>({});
  const [loadingDirs, setLoadingDirs] = useState<Record<string, boolean>>({});
  const [loadingRoot, setLoadingRoot] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showTree, setShowTree] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const saveActionRef = useRef<(() => Promise<boolean>) | null>(null);

  const changeMap = useMemo(() => new Map(state.changes.map((c) => [c.path, c.status])), [state.changes]);
  const inspectorContent = state.inspector.content;
  const isPreviewMode = !showTree && (inspectorContent.kind === "file" || inspectorContent.kind === "preview");

  useEffect(() => {
    if (inspectorContent.kind === "file" || inspectorContent.kind === "preview") {
      setShowTree(false);
      setConfirmLeave(false);
    }
  }, [inspectorContent]);

  const loadDir = useCallback(async (dir: string, search = "") => {
    if (noWorkspace) {
      setRootEntries([]);
      setRootPath("");
      return;
    }
    if (!dir) setLoadingRoot(true);
    else setLoadingDirs((prev) => ({ ...prev, [dir]: true }));
    setError(null);
    try {
      const res = await rpc<TreeResponse>("workspace.tree", {
        ...(threadId ? { thread_id: threadId } : {}),
        ...(dir ? { dir } : {}),
        ...(search.trim() ? { query: search.trim() } : {}),
      });
      setRootPath(res.root);
      if (!dir) setRootEntries(res.entries);
      else setChildrenByDir((prev) => ({ ...prev, [dir]: res.entries }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!dir) setLoadingRoot(false);
      else setLoadingDirs((prev) => ({ ...prev, [dir]: false }));
    }
  }, [noWorkspace, threadId]);

  useEffect(() => {
    setChildrenByDir({});
    setExpandedDirs({});
    const timer = window.setTimeout(() => { void loadDir("", query); }, query ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [loadDir, query]);

  async function toggleDir(path: string) {
    const nextOpen = !expandedDirs[path];
    setExpandedDirs((prev) => ({ ...prev, [path]: nextOpen }));
    if (nextOpen && !childrenByDir[path]) {
      await loadDir(path);
    }
  }

  function handleMention(path: string) {
    dispatchComposerCommand({ type: "insert", text: "", files: [path] });
    pushToast(`已引用 ${path}`, "info");
  }

  function handleCopyPath(path: string, absolute = false) {
    const value = absolute && rootPath ? `${rootPath.replace(/\/+$/, "")}/${path}` : path;
    void navigator.clipboard.writeText(value);
    pushToast(absolute ? "已复制绝对路径" : "已复制相对路径", "info");
  }

  if (isPreviewMode) {
    const isSandbox = inspectorContent.kind === "preview";
    const filePath = inspectorContent.kind === "file" ? inspectorContent.path : inspectorContent.title;
    return (
      <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
        <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-2">
          <button
            type="button"
            onClick={() => {
              if (!isSandbox && editorDirty) setConfirmLeave(true);
              else setShowTree(true);
            }}
            className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconArrowLeft size={12} />
            <span>文件树</span>
          </button>
          <span className="flex min-w-0 flex-1 items-center justify-center gap-1.5 truncate font-mono text-2xs text-[var(--text-secondary)]" title={filePath}>
            <span className="truncate">{filePath}</span>
            {!isSandbox && editorDirty && <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warn)]" title="有未保存的修改" />}
          </span>
          {isSandbox && state.filePreview?.path && (
            <button
              type="button"
              onClick={() => void store.openFilePreview(state.filePreview!.path)}
              className="flex h-6 shrink-0 items-center gap-1 rounded-md px-2 text-xs text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <span>源码</span>
            </button>
          )}
        </div>
        {!isSandbox && confirmLeave && editorDirty && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--warn-soft)] px-3 py-1.5 text-xs text-[var(--warn)]">
            <span>当前文件有未保存的修改</span>
            <span className="flex items-center gap-1">
              <button
                type="button"
                onClick={async () => {
                  const ok = await saveActionRef.current?.();
                  if (ok) {
                    setConfirmLeave(false);
                    setShowTree(true);
                  }
                }}
                className="flex h-6 items-center rounded-md bg-[var(--brand)] px-2 text-xs font-medium text-[var(--on-solid)] hover:opacity-90 cursor-pointer"
              >
                保存并返回
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmLeave(false);
                  setEditorDirty(false);
                  setShowTree(true);
                }}
                className="flex h-6 items-center rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-xs text-[var(--err)] hover:bg-[var(--hover)] cursor-pointer"
              >
                放弃修改
              </button>
              <button
                type="button"
                onClick={() => setConfirmLeave(false)}
                className="flex h-6 items-center rounded-md px-2 text-xs text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                取消
              </button>
            </span>
          </div>
        )}
        {isSandbox ? (
          <SandboxPreviewPane key={`${inspectorContent.lang}:${inspectorContent.title}`} title={inspectorContent.title} lang={inspectorContent.lang} code={inspectorContent.code} />
        ) : (
          <FilePreviewPane key={inspectorContent.path} onDirtyChange={setEditorDirty} saveActionRef={saveActionRef} />
        )}
      </div>
    );
  }

  if (noWorkspace) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-xs text-[var(--muted)]">
        当前为自由对话模式，未绑定工作目录。
      </div>
    );
  }

  function renderEntries(entries: WorkspaceTreeEntry[], depth: number) {
    return entries.map((entry) => {
      const isDir = entry.kind === "dir";
      const expanded = Boolean(expandedDirs[entry.path]);
      const status = changeMap.get(entry.path);
      const statusColor = status === "A" || status === "U" ? "text-[var(--ok)]" : status === "D" ? "text-[var(--err)]" : status === "M" ? "text-[var(--warn)]" : "";
      const activePreview = state.filePreview?.path === entry.path;

      return (
        <div key={entry.path}>
          <div
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            className={`group flex h-7 items-center justify-between gap-1 rounded-md pr-1.5 text-xs transition-colors ${activePreview ? "surface-selected" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
          >
            <button
              type="button"
              onClick={() => {
                if (isDir) void toggleDir(entry.path);
                else {
                  setShowTree(false);
                  void store.openFilePreview(entry.path);
                }
              }}
              className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left cursor-pointer"
              title={entry.path}
            >
              {isDir ? (
                expanded ? <IconChevronDown size={12} className="shrink-0 text-[var(--muted)]" /> : <IconChevronRight size={12} className="shrink-0 text-[var(--muted)]" />
              ) : (
                <span className="w-3 shrink-0" />
              )}
              {isDir ? <IconFolder size={14} className="shrink-0 text-[var(--muted)]" /> : <IconFile size={14} className="shrink-0 text-[var(--muted)]" />}
              <span className="min-w-0 flex-1 truncate font-mono text-xs">{query.trim() ? entry.path : entry.name}</span>
              {status && <span className={`shrink-0 font-mono text-2xs font-semibold ${statusColor}`}>{status}</span>}
            </button>
            {!isDir && (
              <div className="hidden shrink-0 items-center gap-0.5 group-hover:flex">
                <Tooltip content="引用到输入框">
                  <button
                    type="button"
                    aria-label="引用到输入框"
                    onClick={() => handleMention(entry.path)}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--panel-alt)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconMention size={12} />
                  </button>
                </Tooltip>
                <Tooltip content="复制相对路径（Alt+点击复制绝对路径）">
                  <button
                    type="button"
                    aria-label="复制路径"
                    onClick={(e) => handleCopyPath(entry.path, e.altKey)}
                    className="flex h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--panel-alt)] hover:text-[var(--text)] cursor-pointer"
                  >
                    <IconCopy size={12} />
                  </button>
                </Tooltip>
              </div>
            )}
          </div>
          {isDir && expanded && (
            loadingDirs[entry.path] ? (
              <div style={{ paddingLeft: `${26 + depth * 14}px` }} className="py-1 text-2xs text-[var(--muted)]">加载中...</div>
            ) : (
              renderEntries(childrenByDir[entry.path] ?? [], depth + 1)
            )
          )}
        </div>
      );
    });
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      <div className="flex items-center gap-1.5 border-b border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-2">
        <div className="relative min-w-0 flex-1">
          <IconSearch size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted)]" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索工作区文件..."
            className="h-7 w-full rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] pl-8 pr-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
          />
        </div>
        <Tooltip content="刷新目录树">
          <button
            type="button"
            aria-label="刷新目录树"
            onClick={() => { setChildrenByDir({}); setExpandedDirs({}); void loadDir("", query); }}
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconRefresh size={14} />
          </button>
        </Tooltip>
      </div>

      <div className="flex-1 overflow-y-auto p-1.5">
        {error ? (
          <div className="p-4 text-center text-xs text-[var(--err)]">{error}</div>
        ) : loadingRoot ? (
          <div className="p-4 text-center text-xs text-[var(--muted)]">正在读取目录...</div>
        ) : rootEntries.length === 0 ? (
          <MascotEmpty name="scene-coffee" size={56} title={query ? "无匹配文件" : "目录为空"} className="p-4 text-xs text-[var(--muted)]" />
        ) : (
          renderEntries(rootEntries, 0)
        )}
      </div>
    </div>
  );
}
