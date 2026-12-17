import { useEffect, useMemo, useRef, useState } from "react";
import {
  IconBranch, IconCheck, IconChevronRight, IconClose, IconFolder, IconHide, IconParentDir, IconSearch, IconShow, IconSpinner,
} from "../icons";
import type { BoundWorkspace } from "../../types";
import { store, useWorkbenchSelector, type DirectoryBrowseResult, type WorkspaceInspectResult } from "../store";
import { isRemoteDesktop } from "../desktop";
import {
  buildBreadcrumbs, filterDirectoryEntries, filterRecentWorkspaces, formatParentLocation, isDirectPathInput, pathBaseName,
} from "../directoryPickerUtils";
import { Dialog, Tooltip } from "./Overlay";

interface PickerProps {
  initialPath: string;
  recentWorkspaces: BoundWorkspace[];
  onSelect: (result: WorkspaceInspectResult) => void;
  onClose: () => void;
}

type PickerView = "recent" | "browse";

export function DirectoryPickerModal({ open, ...props }: PickerProps & { open: boolean }) {
  const label = isRemoteDesktop() ? "选择远端工作目录" : "选择工作目录";
  return (
    <Dialog open={open} onClose={props.onClose} label={label} size="md" className="flex" overlayClassName="bg-black/40">
      <DirectoryPicker {...props} />
    </Dialog>
  );
}

function DirectoryPicker({
  initialPath,
  recentWorkspaces,
  onSelect,
  onClose,
}: PickerProps) {
  const remoteDesktop = isRemoteDesktop();
  const defaultProject = useWorkbenchSelector((s) => s.project);
  const [view, setView] = useState<PickerView>(recentWorkspaces.length > 0 ? "recent" : "browse");
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [listing, setListing] = useState<DirectoryBrowseResult | null>(null);
  const [inspect, setInspect] = useState<WorkspaceInspectResult | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const crumbRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const filteredRecent = useMemo(() => filterRecentWorkspaces(recentWorkspaces, query), [recentWorkspaces, query]);
  const filteredEntries = useMemo(() => filterDirectoryEntries(listing?.entries ?? [], query), [listing?.entries, query]);
  const breadcrumbs = useMemo(() => (listing ? buildBreadcrumbs(listing.current, listing.home) : []), [listing]);
  const directPath = isDirectPathInput(query);

  async function navigate(target?: string, hidden = showHidden) {
    setLoading(true);
    setError(null);
    try {
      const res = await store.browseDirectories(target, hidden);
      setListing(res);
      const checked = await store.inspectWorkspace(res.current);
      setInspect(checked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void store.refreshRecentWorkspaces();
  }, []);

  useEffect(() => {
    if (view === "browse" && !listing && !loading) {
      void navigate(initialPath || undefined, showHidden);
    }
  }, [view]);

  useEffect(() => {
    if (view === "recent" && recentWorkspaces.length === 0) setView("browse");
  }, [view, recentWorkspaces.length]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query, view, listing?.current]);

  useEffect(() => {
    if (crumbRef.current) crumbRef.current.scrollLeft = crumbRef.current.scrollWidth;
  }, [listing?.current]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${activeIndex}"]`)?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  function switchView(next: PickerView) {
    setView(next);
    setQuery("");
    setError(null);
  }

  async function openDirectPath(raw: string) {
    const trimmed = raw.trim();
    if (!trimmed) return;
    setView("browse");
    setQuery("");
    await navigate(trimmed, showHidden);
  }

  async function handleNativePick() {
    setPicking(true);
    setError(null);
    try {
      const picked = await store.pickNativeDirectory(listing?.current || initialPath);
      if (picked) await handleConfirmPath(picked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  }

  async function handleConfirmPath(raw: string) {
    setError(null);
    const checked = await store.inspectWorkspace(raw);
    setInspect(checked);
    if (!checked.valid) {
      setError(checked.error ?? "目录不可绑定");
      return;
    }
    onSelect(checked);
  }

  async function handleRemoveRecent(path: string) {
    setError(null);
    try {
      await store.removeRecentWorkspace(path);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  function onInputKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    const count = view === "recent" ? filteredRecent.length : filteredEntries.length;
    if (e.key === "ArrowDown" && count > 0) {
      e.preventDefault();
      setActiveIndex((idx) => (idx + 1) % count);
    } else if (e.key === "ArrowUp" && count > 0) {
      e.preventDefault();
      setActiveIndex((idx) => (idx - 1 + count) % count);
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (directPath) {
        void openDirectPath(query);
        return;
      }
      if (view === "recent") {
        const target = filteredRecent[activeIndex];
        if (target) void handleConfirmPath(target.path);
      } else {
        const entry = filteredEntries[activeIndex];
        if (entry) {
          setQuery("");
          void navigate(entry.path);
        } else if (listing && inspect?.valid) {
          void handleConfirmPath(listing.current);
        }
      }
    }
  }

  const currentFolderName = inspect?.name || (listing?.current ? pathBaseName(listing.current) : "");

  return (
    <div
      style={{ height: "min(480px, 78vh)" }}
      className="flex w-full flex-col overflow-hidden rounded-xl border border-[var(--border-strong)] bg-[var(--panel)]"
    >
      <div className="flex h-12 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-4">
        <div className="text-sm font-semibold text-[var(--text)]">
          {remoteDesktop ? "选择远端工作目录" : "选择工作目录"}
        </div>
        <div className="flex items-center gap-2">
          {recentWorkspaces.length > 0 && (
            <div className="flex items-center rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => switchView("recent")}
                className={`h-6 rounded-md px-2.5 font-medium transition-colors cursor-pointer ${view === "recent" ? "bg-[var(--panel)] text-[var(--text)] shadow-2xs" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
              >
                最近
              </button>
              <button
                type="button"
                onClick={() => switchView("browse")}
                className={`h-6 rounded-md px-2.5 font-medium transition-colors cursor-pointer ${view === "browse" ? "bg-[var(--panel)] text-[var(--text)] shadow-2xs" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
              >
                浏览
              </button>
            </div>
          )}
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={16} />
          </button>
        </div>
      </div>

      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-[var(--border)] px-4">
        <IconSearch size={14} className="shrink-0 text-[var(--muted)]" />
        <input
          value={query}
          onChange={(e) => { setQuery(e.target.value); setError(null); }}
          onKeyDown={onInputKeyDown}
          data-autofocus
          placeholder={view === "recent" ? "搜索最近项目，或粘贴路径如 ~/dev/app…" : "筛选当前目录，或输入路径跳转…"}
          className="min-w-0 flex-1 bg-transparent text-ui text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
        />
        {directPath ? (
          <button
            type="button"
            onClick={() => void openDirectPath(query)}
            className="h-6 shrink-0 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs font-medium text-[var(--text)] transition-colors hover:border-[var(--border-strong)] cursor-pointer"
          >
            前往
          </button>
        ) : query ? (
          <button
            type="button"
            aria-label="清空"
            onClick={() => setQuery("")}
            className="rounded-md p-1 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        ) : null}
      </div>

      {view === "browse" && (
        <div className="flex h-9 shrink-0 items-center justify-between gap-1.5 border-b border-[var(--border)] bg-[var(--sidebar)] px-3">
          {listing?.parent && (
            <Tooltip content="返回上级目录" side="bottom">
              <button
                type="button"
                aria-label="返回上级目录"
                onClick={() => { setQuery(""); void navigate(listing.parent ?? undefined); }}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
              >
                <IconParentDir size={14} />
              </button>
            </Tooltip>
          )}
          <div ref={crumbRef} className="flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto whitespace-nowrap text-xs">
            {breadcrumbs.map((seg, idx) => {
              const isLast = idx === breadcrumbs.length - 1;
              return (
                <span key={seg.path} className="flex shrink-0 items-center gap-0.5">
                  {idx > 0 && <IconChevronRight size={12} className="text-[var(--muted)]/60" />}
                  <button
                    type="button"
                    disabled={isLast}
                    onClick={() => { setQuery(""); void navigate(seg.path); }}
                    className={`rounded px-1.5 py-0.5 transition-colors ${isLast ? "font-medium text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"}`}
                  >
                    {seg.label}
                  </button>
                </span>
              );
            })}
          </div>
          <Tooltip content={showHidden ? "已显示隐藏与构建目录（点击收起）" : "显示隐藏与构建目录"} side="bottom">
            <button
              type="button"
              aria-label={showHidden ? "隐藏点目录与构建目录" : "显示全部目录"}
              onClick={() => { const next = !showHidden; setShowHidden(next); void navigate(listing?.current, next); }}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors cursor-pointer ${showHidden ? "bg-[var(--select-bg)] text-[var(--text)]" : "text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}
            >
              {showHidden ? <IconShow size={14} /> : <IconHide size={14} />}
            </button>
          </Tooltip>
        </div>
      )}

      {error && (
        <div className="shrink-0 border-b border-[var(--border)] bg-[var(--err-soft)] px-4 py-2 text-xs text-[var(--err)]">
          {error}
        </div>
      )}

      <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-2">
        {view === "recent" ? (
          directPath ? (
            <button
              type="button"
              onClick={() => void openDirectPath(query)}
              className="flex h-11 w-full items-center gap-3 rounded-lg px-3 text-left text-ui surface-selected transition-colors cursor-pointer"
            >
              <IconFolder size={16} className="shrink-0 text-[var(--muted)]" />
              <span className="min-w-0 flex-1 truncate">
                <span className="text-[var(--muted)]">前往目录 </span>
                <span className="font-mono text-[var(--text)]">{query.trim()}</span>
              </span>
              <span className="shrink-0 text-xs text-[var(--muted)]">回车</span>
            </button>
          ) : filteredRecent.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-2 py-12 text-center">
              <div className="text-xs text-[var(--muted)]">没有匹配的最近项目</div>
              <button
                type="button"
                onClick={() => switchView("browse")}
                className="h-7 rounded-lg border border-[var(--border)] px-3 text-xs font-medium text-[var(--text)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
              >
                浏览文件夹
              </button>
            </div>
          ) : (
            <div className="space-y-0.5">
              {filteredRecent.map((ws, idx) => {
                const selected = ws.path === initialPath;
                const active = idx === activeIndex;
                const canRemove = !selected && ws.path !== defaultProject;
                const parentLabel = formatParentLocation(ws.path, listing?.home);
                return (
                  <div
                    key={ws.path}
                    data-index={idx}
                    onMouseEnter={() => setActiveIndex(idx)}
                    className={`group flex h-11 items-center gap-2 rounded-lg px-3 transition-colors ${active ? "surface-selected" : "hover:bg-[var(--hover)]"}`}
                  >
                    <button
                      type="button"
                      title={ws.path}
                      onClick={() => void handleConfirmPath(ws.path)}
                      className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer"
                    >
                      {ws.is_git
                        ? <IconBranch size={16} className="shrink-0 text-[var(--muted)]" />
                        : <IconFolder size={16} className="shrink-0 text-[var(--muted)]" />}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-ui font-medium text-[var(--text)]">{ws.name}</span>
                        {parentLabel && (
                          <span className="block truncate font-mono text-2xs text-[var(--muted)]">{parentLabel}</span>
                        )}
                      </span>
                    </button>
                    {selected ? (
                      <span className="flex shrink-0 items-center gap-1 text-xs text-[var(--muted)]">
                        <IconCheck size={14} className="text-[var(--text)]" />
                        <span>当前</span>
                      </span>
                    ) : canRemove ? (
                      <Tooltip content="从最近使用中移除" side="top">
                        <button
                          type="button"
                          aria-label={`从最近使用中移除 ${ws.name}`}
                          onClick={(e) => { e.stopPropagation(); void handleRemoveRecent(ws.path); }}
                          className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--muted)] transition-[opacity,color,background-color] duration-120 hover:bg-[var(--panel)] hover:text-[var(--text)] cursor-pointer"
                        >
                          <IconClose size={12} />
                        </button>
                      </Tooltip>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : loading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-[var(--muted)]">
            <IconSpinner size={14} className="animate-spin" />
            <span>读取目录中…</span>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="py-12 text-center text-xs text-[var(--muted)]">
            {query.trim() && !directPath ? "没有匹配的子目录" : "当前目录没有可选子目录"}
          </div>
        ) : (
          <div className="space-y-0.5">
            {filteredEntries.map((entry, idx) => {
              const active = idx === activeIndex;
              return (
                <div
                  key={entry.path}
                  data-index={idx}
                  onMouseEnter={() => setActiveIndex(idx)}
                  className={`group flex h-9 items-center justify-between gap-2 rounded-lg px-3 transition-colors ${active ? "surface-selected" : "hover:bg-[var(--hover)]"}`}
                >
                  <button
                    type="button"
                    onClick={() => { setQuery(""); void navigate(entry.path); }}
                    className="flex min-w-0 flex-1 items-center gap-2.5 text-left cursor-pointer"
                  >
                    {entry.is_git
                      ? <IconBranch size={14} className="shrink-0 text-[var(--text-secondary)]" />
                      : <IconFolder size={14} className="shrink-0 text-[var(--muted)]" />}
                    <span className="truncate text-ui text-[var(--text)]">{entry.name}</span>
                  </button>
                  <div className="flex shrink-0 items-center gap-2">
                    {entry.is_git && (
                      <span className="text-2xs text-[var(--muted)] group-hover:hidden group-focus-within:hidden">Git</span>
                    )}
                    <button
                      type="button"
                      onClick={() => void handleConfirmPath(entry.path)}
                      className="hidden group-hover:inline-flex group-focus-within:inline-flex h-6 items-center rounded-md border border-[var(--border)] bg-[var(--panel)] px-2 text-xs font-medium text-[var(--text)] transition-colors hover:border-[var(--border-strong)] cursor-pointer"
                    >
                      选择
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--sidebar)] px-4 py-2.5 text-ui">
        {view === "recent" ? (
          <>
            <button
              type="button"
              onClick={() => switchView("browse")}
              className="flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconFolder size={14} className="text-[var(--muted)]" />
              <span>浏览目录…</span>
            </button>
            {!remoteDesktop && (
              <button
                type="button"
                disabled={picking}
                onClick={() => void handleNativePick()}
                className="flex h-8 shrink-0 items-center gap-2 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity] duration-120 hover:opacity-95 active:scale-[0.97] disabled:opacity-45 cursor-pointer"
              >
                {picking ? <IconSpinner size={14} className="animate-spin" /> : <IconFolder size={14} />}
                <span>{picking ? "等待选择…" : "选择本地文件夹…"}</span>
              </button>
            )}
          </>
        ) : (
          <>
            <span
              title={listing?.current}
              className={`min-w-0 truncate text-xs ${inspect && !inspect.valid ? "text-[var(--err)]" : "text-[var(--muted)]"}`}
            >
              {inspect
                ? (inspect.valid
                  ? (inspect.is_git ? `${currentFolderName}${inspect.branch ? ` · ${inspect.branch}` : " · Git"}` : `${currentFolderName} · 普通目录`)
                  : inspect.error)
                : ""}
            </span>
            <div className="flex shrink-0 items-center gap-2">
              {!remoteDesktop && (
                <button
                  type="button"
                  disabled={picking}
                  onClick={() => void handleNativePick()}
                  className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border)] px-2.5 text-xs font-medium text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-45 cursor-pointer"
                >
                  {picking ? <IconSpinner size={12} className="animate-spin" /> : null}
                  <span>{picking ? "等待中…" : "系统选择…"}</span>
                </button>
              )}
              <button
                type="button"
                disabled={!inspect?.valid || !listing}
                onClick={() => { if (listing) void handleConfirmPath(listing.current); }}
                className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-[transform,opacity] duration-120 hover:opacity-95 active:scale-[0.97] disabled:opacity-40 cursor-pointer"
              >
                <IconCheck size={14} />
                <span>选择此目录</span>
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
