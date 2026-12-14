import { useEffect, useState } from "react";
import { IconCheck, IconClose, IconFolder, IconHide, IconParentDir, IconShow, IconSpinner } from "../icons";
import type { BoundWorkspace } from "../../types";
import { store, type DirectoryBrowseResult, type WorkspaceInspectResult } from "../store";
import { isRemoteDesktop } from "../desktop";
import { Dialog } from "./Overlay";

interface PickerProps {
  initialPath: string;
  recentWorkspaces: BoundWorkspace[];
  onSelect: (result: WorkspaceInspectResult) => void;
  onClose: () => void;
}

export function DirectoryPickerModal({ open, ...props }: PickerProps & { open: boolean }) {
  const label = isRemoteDesktop() ? "选择远端工作目录" : "选择本地工作目录";
  return (
    <Dialog open={open} onClose={props.onClose} label={label} size="md" className="flex" overlayClassName="bg-black/45 backdrop-blur-xs">
      <DirectoryPicker {...props} />
    </Dialog>
  );
}

function DirectoryPicker({
  initialPath,
  recentWorkspaces,
  onSelect,
  onClose,
}: {
  initialPath: string;
  recentWorkspaces: BoundWorkspace[];
  onSelect: (result: WorkspaceInspectResult) => void;
  onClose: () => void;
}) {
  const [pathInput, setPathInput] = useState(initialPath);
  const [listing, setListing] = useState<DirectoryBrowseResult | null>(null);
  const [inspect, setInspect] = useState<WorkspaceInspectResult | null>(null);
  const [showHidden, setShowHidden] = useState(false);
  const [loading, setLoading] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const remoteDesktop = isRemoteDesktop();

  async function navigate(target?: string, hidden = showHidden) {
    setLoading(true);
    setError(null);
    try {
      const res = await store.browseDirectories(target, hidden);
      setListing(res);
      setPathInput(res.current);
      const checked = await store.inspectWorkspace(res.current);
      setInspect(checked);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void navigate(initialPath || undefined, false);
  }, []);

  async function handleNativePick() {
    setPicking(true);
    setError(null);
    try {
      const picked = await store.pickNativeDirectory(pathInput || initialPath);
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

  return (
      <div
        style={{ boxShadow: "var(--shadow-popover)", height: "min(540px, 82vh)" }}
        className="flex w-full flex-col overflow-hidden rounded-2xl border border-[var(--border-strong)] bg-[var(--panel)]"
      >
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-[var(--border)] px-5">
          <div className="text-base font-semibold">{remoteDesktop ? "选择远端工作目录" : "选择本地工作目录"}</div>
          <button
            type="button"
            aria-label="关闭"
            onClick={onClose}
            className="rounded-md p-1 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={16} />
          </button>
        </div>

        <div className="border-b border-[var(--border)] px-5 py-4 space-y-3 text-ui">
          <form onSubmit={(e) => { e.preventDefault(); void navigate(pathInput); }} className="flex gap-1.5">
            <input
              value={pathInput}
              onChange={(e) => setPathInput(e.target.value)}
              data-autofocus
              placeholder="输入本地绝对路径或 ~/dev/project..."
              className="h-8 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-3 font-mono text-ui focus:border-[var(--border-strong)] focus:outline-none"
            />
            <button
              type="submit"
              className="h-8 shrink-0 rounded-lg border border-[var(--border)] px-3 font-medium transition-colors hover:bg-[var(--hover)] cursor-pointer"
            >
              跳转
            </button>
            {!remoteDesktop && (
              <button
                type="button"
                disabled={picking}
                onClick={() => void handleNativePick()}
                className="flex h-8 shrink-0 items-center gap-1.5 rounded-lg border border-[var(--border)] px-3 font-medium transition-colors hover:bg-[var(--hover)] disabled:opacity-45 cursor-pointer"
              >
                {picking ? <IconSpinner size={14} className="animate-spin" /> : null}
                <span>{picking ? "等待选择…" : "系统选择器…"}</span>
              </button>
            )}
          </form>

          {recentWorkspaces.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs text-[var(--muted)]">最近使用</span>
              {recentWorkspaces.slice(0, 5).map((ws) => (
                <button
                  key={ws.path}
                  type="button"
                  onClick={() => void handleConfirmPath(ws.path)}
                  className="flex h-6 items-center gap-1 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs transition-colors hover:border-[var(--border-strong)] hover:text-[var(--text)] cursor-pointer"
                >
                  <IconFolder size={12} className="text-[var(--muted)]" />
                  <span title={ws.path}>{ws.name}</span>
                </button>
              ))}
            </div>
          )}

          <div className="flex items-center justify-between text-xs">
            <span className={inspect?.valid ? "text-[var(--text-secondary)]" : "text-[var(--err)]"}>
              {inspect
                ? (inspect.valid ? (inspect.is_git ? `Git 仓库${inspect.branch ? ` · ${inspect.branch}` : ""}` : "普通本地文件夹（非 Git）") : inspect.error)
                : ""}
            </span>
            <button
              type="button"
              onClick={() => { const next = !showHidden; setShowHidden(next); void navigate(listing?.current, next); }}
              className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              {showHidden ? <IconShow size={12} /> : <IconHide size={12} />}
              <span>{showHidden ? "已显隐藏项" : "隐藏点目录"}</span>
            </button>
          </div>
          {error && <div className="text-xs text-[var(--err)]">{error}</div>}
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto p-2 text-ui space-y-0.5">
          {listing?.parent && (
            <button
              type="button"
              onClick={() => void navigate(listing.parent ?? undefined)}
              className="flex h-8 w-full items-center gap-2 rounded-lg px-2.5 text-left text-[var(--muted)] transition-colors hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
            >
              <IconParentDir size={14} />
              <span className="font-mono">.. 返回上级目录</span>
            </button>
          )}
          {loading ? (
            <div className="p-6 text-center text-[var(--muted)]">读取目录中...</div>
          ) : listing?.entries.length === 0 ? (
            <div className="p-6 text-center text-[var(--muted)]">当前目录没有子文件夹</div>
          ) : (
            listing?.entries.map((entry) => (
              <div
                key={entry.path}
                className="group flex h-8 items-center justify-between rounded-lg px-2.5 transition-colors hover:bg-[var(--hover)]"
              >
                <button
                  type="button"
                  onClick={() => void navigate(entry.path)}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                >
                  <IconFolder size={16} className="shrink-0 text-[var(--muted)]" />
                  <span className="truncate font-mono">{entry.name}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleConfirmPath(entry.path)}
                  className="opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 shrink-0 rounded-md border border-[var(--border)] bg-[var(--panel)] h-6 px-2 text-xs font-medium hover:border-[var(--border-strong)] hover:text-[var(--text)] transition-[opacity,color,border-color] duration-120 cursor-pointer"
                >
                  选择此目录
                </button>
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--sidebar)] px-5 py-3 text-ui">
          <span className="truncate font-mono text-xs text-[var(--muted)]">{pathInput}</span>
          <button
            type="button"
            disabled={!inspect?.valid}
            onClick={() => void handleConfirmPath(pathInput)}
            className="flex shrink-0 items-center gap-1.5 h-8 rounded-lg bg-[var(--accent)] px-3 font-medium text-[var(--on-solid)] transition-[transform,opacity,background-color] duration-120 hover:opacity-95 active:scale-[0.97] disabled:opacity-40 cursor-pointer"
          >
            <IconCheck size={14} />
            <span>绑定当前目录</span>
          </button>
        </div>
      </div>
  );
}
