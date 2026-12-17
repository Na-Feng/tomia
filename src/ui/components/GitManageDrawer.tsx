import { useEffect, useState } from "react";
import { IconAdd, IconBranch, IconClose, IconRefresh, IconTrash } from "../icons";
import { gitStore, useGitWorkbench } from "../gitStore";

type DrawerTab = "branches" | "stash" | "worktrees";

function formatBytes(bytes?: number): string {
  if (bytes === undefined) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function GitManageDrawer({ threadId, onClose }: { threadId: string | null; onClose: () => void }) {
  const gitState = useGitWorkbench();
  const [tab, setTab] = useState<DrawerTab>("branches");
  const [newBranch, setNewBranch] = useState("");
  const [stashMsg, setStashMsg] = useState("");

  useEffect(() => {
    if (tab === "branches") void gitStore.loadBranches(threadId);
    if (tab === "stash") void gitStore.loadStashes(threadId);
    if (tab === "worktrees") void gitStore.loadWorktrees(threadId);
  }, [tab, threadId]);

  const tabBtn = (id: DrawerTab, label: string) => (
    <button
      type="button"
      onClick={() => setTab(id)}
      className={`h-6 rounded-md px-2 text-2xs font-medium transition-colors cursor-pointer ${tab === id ? "surface-selected text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
    >
      {label}
    </button>
  );

  return (
    <div className="border-b border-[var(--border)] bg-[var(--panel)]/80 px-2.5 py-2 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1">
          {tabBtn("branches", "分支与远端")}
          {tabBtn("stash", `暂存栈 (${gitState.stashes.length})`)}
          {tabBtn("worktrees", `Worktree (${gitState.worktrees.length})`)}
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={gitState.busy}
            onClick={() => void gitStore.fetchRemote(threadId)}
            className="flex h-6 items-center gap-1 rounded-md border border-[var(--border)] px-2 text-2xs text-[var(--text-secondary)] hover:bg-[var(--hover)] disabled:opacity-40 cursor-pointer"
          >
            <IconRefresh size={12} />
            <span>Fetch</span>
          </button>
          <button
            type="button"
            aria-label="关闭 Git 管理面板"
            onClick={onClose}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--muted)] hover:bg-[var(--hover)] hover:text-[var(--text)] cursor-pointer"
          >
            <IconClose size={12} />
          </button>
        </div>
      </div>

      {tab === "branches" && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <input
              value={newBranch}
              onChange={(e) => setNewBranch(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && newBranch.trim()) {
                  void gitStore.createBranch(threadId, newBranch.trim());
                  setNewBranch("");
                }
              }}
              placeholder="新建分支名（回车创建并切换）..."
              className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
            />
            <button
              type="button"
              disabled={gitState.busy || !newBranch.trim()}
              onClick={() => { void gitStore.createBranch(threadId, newBranch.trim()); setNewBranch(""); }}
              className="flex h-7 shrink-0 items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 text-2xs font-medium text-[var(--on-solid)] disabled:opacity-40 cursor-pointer"
            >
              <IconAdd size={12} />
              <span>新建</span>
            </button>
          </div>
          <div className="max-h-36 overflow-y-auto space-y-0.5">
            {gitState.branches.map((b) => (
              <div key={`${b.kind}:${b.name}`} className={`flex items-center justify-between gap-2 rounded-md px-2 py-1 text-xs ${b.current ? "surface-selected font-medium" : "hover:bg-[var(--hover)]"}`}>
                <button
                  type="button"
                  disabled={gitState.busy || b.current}
                  onClick={() => void gitStore.checkoutBranch(threadId, b.name)}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left font-mono disabled:cursor-default cursor-pointer"
                >
                  <IconBranch size={12} className="shrink-0 text-[var(--muted)]" />
                  <span className="truncate">{b.name}</span>
                  {b.kind === "remote" && <span className="rounded bg-[var(--panel-alt)] px-1 text-2xs text-[var(--muted)]">远端</span>}
                  {(b.ahead > 0 || b.behind > 0) && (
                    <span className="text-2xs text-[var(--muted)]">
                      {b.ahead > 0 ? `↑${b.ahead}` : ""}{b.behind > 0 ? ` ↓${b.behind}` : ""}
                    </span>
                  )}
                </button>
                {b.kind === "local" && !b.current && (
                  <button
                    type="button"
                    aria-label={`删除分支 ${b.name}`}
                    disabled={gitState.busy}
                    onClick={() => void gitStore.deleteBranch(threadId, b.name)}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--muted)] hover:text-[var(--err)] cursor-pointer"
                  >
                    <IconTrash size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {tab === "stash" && (
        <div className="space-y-2">
          <div className="flex items-center gap-1.5">
            <input
              value={stashMsg}
              onChange={(e) => setStashMsg(e.target.value)}
              placeholder="可选 Stash 备注..."
              className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:outline-none"
            />
            <button
              type="button"
              disabled={gitState.busy}
              onClick={() => { void gitStore.stashPush(threadId, stashMsg); setStashMsg(""); }}
              className="h-7 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 text-2xs font-medium text-[var(--text)] hover:bg-[var(--hover)] disabled:opacity-40 cursor-pointer"
            >
              暂存改动
            </button>
          </div>
          <div className="max-h-36 overflow-y-auto space-y-1">
            {gitState.stashes.length === 0 ? (
              <div className="py-2 text-center text-2xs text-[var(--muted)]">暂无 Stash 记录</div>
            ) : (
              gitState.stashes.map((s) => (
                <div key={s.ref} className="flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-2xs">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-[var(--text)]">{s.message || s.ref}</div>
                    <div className="font-mono text-[var(--muted)]">{s.ref}{s.branch ? ` · ${s.branch}` : ""}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    <button type="button" disabled={gitState.busy} onClick={() => void gitStore.stashApply(threadId, s.ref, true)} className="rounded bg-[var(--panel-alt)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer">Pop</button>
                    <button type="button" disabled={gitState.busy} onClick={() => void gitStore.stashApply(threadId, s.ref, false)} className="rounded bg-[var(--panel-alt)] px-1.5 py-0.5 text-[var(--text-secondary)] hover:text-[var(--text)] cursor-pointer">Apply</button>
                    <button type="button" disabled={gitState.busy} onClick={() => void gitStore.stashDrop(threadId, s.ref)} className="rounded bg-[var(--err-soft)] px-1.5 py-0.5 text-[var(--err)] cursor-pointer">删</button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {tab === "worktrees" && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-2xs text-[var(--muted)]">隔离工作树列表与空间占用</span>
            <button
              type="button"
              disabled={gitState.busy}
              onClick={() => void gitStore.pruneWorktrees(threadId)}
              className="h-6 rounded-md border border-[var(--border)] bg-[var(--panel-alt)] px-2 text-2xs text-[var(--text-secondary)] hover:text-[var(--err)] disabled:opacity-40 cursor-pointer"
            >
              清理孤儿 Worktree
            </button>
          </div>
          <div className="max-h-36 overflow-y-auto space-y-1">
            {gitState.worktrees.map((wt) => (
              <div key={wt.path} className="flex items-center justify-between gap-2 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 py-1 text-2xs">
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 truncate font-mono text-[var(--text)]">
                    <span>{wt.branch || (wt.detached ? "detached" : "HEAD")}</span>
                    {wt.is_main && <span className="rounded bg-[var(--ok-soft)] px-1 text-[var(--ok)]">主仓库</span>}
                    {wt.size_bytes !== undefined && <span className="text-[var(--muted)]">{formatBytes(wt.size_bytes)}</span>}
                  </div>
                  <div className="truncate text-[var(--muted)]">{wt.thread_title ? `会话：${wt.thread_title} (${wt.thread_status})` : wt.path}</div>
                </div>
                {!wt.is_main && (
                  <button
                    type="button"
                    disabled={gitState.busy}
                    onClick={() => void gitStore.pruneWorktrees(threadId, [wt.path])}
                    className="rounded bg-[var(--err-soft)] px-1.5 py-0.5 text-[var(--err)] cursor-pointer"
                  >
                    移除
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
