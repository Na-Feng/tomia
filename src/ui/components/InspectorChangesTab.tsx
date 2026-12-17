import { useEffect, useState } from "react";
import type { WorkspaceChangeSource, WorkspaceFileChange } from "../../types";
import { dispatchComposerCommand } from "../composerBridge";
import { gitStore, useGitWorkbench } from "../gitStore";
import { IconAdd, IconArrowDown, IconBranch, IconCheck, IconDiff, IconMerge, IconSend, IconUndo } from "../icons";
import { isPreviewableImagePath } from "../markdown";
import { store, useWorkbench } from "../store";
import { pushToast } from "../toast";
import { GitManageDrawer } from "./GitManageDrawer";
import { Tooltip } from "./Overlay";
import { MascotEmpty } from "./TomiaMascot";
import { GutterDiffView, ImageDiffView, type HunkActions } from "./WorkspaceDiffPane";

function ChangeRow({
  file,
  source,
  active,
  busy,
  confirming,
  onSelect,
  onStage,
  onUnstage,
  onAskDiscard,
  onConfirmDiscard,
  onCancelDiscard,
}: {
  file: WorkspaceFileChange;
  source: WorkspaceChangeSource;
  active: boolean;
  busy: boolean;
  confirming: boolean;
  onSelect: () => void;
  onStage?: () => void;
  onUnstage?: () => void;
  onAskDiscard?: () => void;
  onConfirmDiscard?: () => void;
  onCancelDiscard?: () => void;
}) {
  const slash = file.path.lastIndexOf("/");
  const dirPart = slash >= 0 ? file.path.slice(0, slash + 1) : "";
  const basePart = slash >= 0 ? file.path.slice(slash + 1) : file.path;
  const badgeColor = file.status === "!"
    ? "text-[var(--err)]"
    : file.status === "A" || file.status === "U"
      ? "text-[var(--ok)]"
      : file.status === "D"
        ? "text-[var(--err)]"
        : "text-[var(--muted)]";
  return (
    <div className={`group flex h-8 items-center justify-between gap-1 rounded-lg px-2 font-mono text-xs transition-colors ${active ? "surface-selected font-medium" : "text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)]"}`}>
      <button type="button" onClick={onSelect} className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left cursor-pointer">
        <span className={`w-3 shrink-0 font-mono text-2xs font-semibold ${badgeColor}`}>{file.status}</span>
        <span className="truncate" title={file.old_path ? `${file.old_path} → ${file.path}` : file.path}>
          {dirPart && <span className="text-[var(--muted)]">{dirPart}</span>}
          <span className={active ? "font-medium" : ""}>{basePart}</span>
          {file.old_path && <span className="ml-1 text-2xs text-[var(--muted)]">← {file.old_path.split("/").pop()}</span>}
        </span>
        {file.binary && <span className="shrink-0 rounded bg-[var(--panel-alt)] px-1 text-2xs text-[var(--muted)]">BIN</span>}
        {file.too_large && <span className="shrink-0 rounded bg-[var(--err-soft)] px-1 text-2xs text-[var(--err)]">&gt;4MB</span>}
      </button>
      {confirming ? (
        <div className="flex shrink-0 items-center gap-1 font-sans">
          <button type="button" disabled={busy} onClick={onConfirmDiscard} className="h-5 rounded bg-[var(--err)] px-1.5 text-2xs font-medium text-[var(--on-solid)] cursor-pointer">确认丢弃</button>
          <button type="button" onClick={onCancelDiscard} className="h-5 rounded border border-[var(--border)] px-1.5 text-2xs text-[var(--muted)] hover:bg-[var(--hover)] cursor-pointer">取消</button>
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1">
          <span className="font-mono text-2xs tabular-nums">
            {file.additions > 0 && <span className="mr-1 text-[var(--ok)]">+{file.additions}</span>}
            {file.deletions > 0 && <span className="text-[var(--err)]">-{file.deletions}</span>}
          </span>
          {onStage && (
            <Tooltip content="暂存此文件">
              <button type="button" aria-label={`暂存 ${file.path}`} disabled={busy} onClick={onStage} className="hidden h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--panel-alt)] hover:text-[var(--ok)] group-hover:flex cursor-pointer">
                <IconAdd size={12} />
              </button>
            </Tooltip>
          )}
          {onUnstage && (
            <Tooltip content="取消暂存">
              <button type="button" aria-label={`取消暂存 ${file.path}`} disabled={busy} onClick={onUnstage} className="hidden h-5 w-5 items-center justify-center rounded font-sans text-xs text-[var(--muted)] hover:bg-[var(--panel-alt)] hover:text-[var(--text)] group-hover:flex cursor-pointer">
                −
              </button>
            </Tooltip>
          )}
          {onAskDiscard && source !== "branch" && source !== "staged" && (
            <Tooltip content="丢弃此文件改动">
              <button type="button" aria-label={`回滚 ${file.path}`} disabled={busy} onClick={onAskDiscard} className="hidden h-5 w-5 items-center justify-center rounded text-[var(--muted)] hover:bg-[var(--panel-alt)] hover:text-[var(--err)] group-hover:flex cursor-pointer">
                <IconUndo size={12} />
              </button>
            </Tooltip>
          )}
        </div>
      )}
    </div>
  );
}

export function InspectorChangesTab() {
  const state = useWorkbench();
  const gitState = useGitWorkbench();
  const thread = state.activeThreadId ? state.threads.find((t) => t.id === state.activeThreadId) : undefined;
  const threadId = thread?.id ?? null;

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [confirmMerge, setConfirmMerge] = useState(false);
  const [merging, setMerging] = useState(false);
  const [mergeConflict, setMergeConflict] = useState<{ message: string; conflicts: string[]; targetBranch?: string } | null>(null);
  const [mergeFeedback, setMergeFeedback] = useState<string | null>(null);

  const [commitMessage, setCommitMessage] = useState("");
  const [generatingMsg, setGeneratingMsg] = useState(false);
  const [confirmDiscardKey, setConfirmDiscardKey] = useState<string | null>(null);

  const isGitEnabled = thread?.workspace_mode !== "none" && thread?.is_git !== false;

  useEffect(() => {
    if (!isGitEnabled) return;
    void gitStore.refresh(threadId);
  }, [threadId, state.changes, state.branch, isGitEnabled]);

  const status = gitState.status;
  const staged = status?.staged ?? [];
  const unstaged = status?.unstaged ?? [];
  const untracked = status?.untracked ?? [];
  const conflicted = status?.conflicted ?? [];
  const unstagedAll: Array<{ file: WorkspaceFileChange; source: WorkspaceChangeSource }> = [
    ...unstaged.map((file) => ({ file, source: "unstaged" as const })),
    ...untracked.map((file) => ({ file, source: "untracked" as const })),
  ];
  const workingCount = staged.length + unstagedAll.length + conflicted.length;
  const allFiles = gitState.viewMode === "branch" ? (gitState.branchDiff?.files ?? []) : (status?.files ?? state.changes);
  const changeAdditions = allFiles.reduce((sum, f) => sum + f.additions, 0);
  const changeDeletions = allFiles.reduce((sum, f) => sum + f.deletions, 0);
  const changeTotal = Math.max(1, changeAdditions + changeDeletions);

  async function executeMerge() {
    if (!thread) return;
    setConfirmMerge(false);
    setMerging(true);
    setMergeFeedback(null);
    setMergeConflict(null);
    try {
      const res = await store.mergeWorktree(thread.id) as { status: "merged" | "conflict"; message?: string; conflicts?: string[]; target_branch?: string };
      if (res.status === "merged") {
        setMergeFeedback("已成功合入主分支");
      } else {
        setMergeConflict({ message: res.message ?? "", conflicts: res.conflicts ?? [], targetBranch: res.target_branch });
      }
      await gitStore.refresh(threadId);
    } catch (err) {
      setMergeFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setMerging(false);
    }
  }

  function delegateConflictToAgent() {
    if (!mergeConflict) return;
    const filesText = mergeConflict.conflicts.length
      ? mergeConflict.conflicts.map((f) => `- \`${f}\``).join("\n")
      : "（请运行 git status 查看冲突文件）";
    const target = mergeConflict.targetBranch || "主分支";
    const prompt = [
      `当前 Worktree 分支合入 \`${target}\` 时存在合并冲突，请在当前工作区执行 \`git merge ${target}\` 并解决以下冲突文件，确认代码可编译且测试通过后再告知我重新合入：`,
      filesText,
    ].join("\n");
    dispatchComposerCommand({ type: "insert", text: prompt, files: mergeConflict.conflicts });
    pushToast("已将冲突清单带入输入框，发送即可交给 Agent 处理", "info");
  }

  async function handleCommit() {
    const trimmed = commitMessage.trim();
    if (!trimmed || gitState.busy) return;
    const includeUnstaged = staged.length > 0 ? false : true;
    const ok = await gitStore.commit(threadId, trimmed, includeUnstaged);
    if (ok) setCommitMessage("");
  }

  async function handleGenerateMsg() {
    if (generatingMsg) return;
    setGeneratingMsg(true);
    try {
      const msg = await gitStore.generateCommitMessage(threadId);
      if (msg) setCommitMessage(msg);
    } finally {
      setGeneratingMsg(false);
    }
  }

  const hunkActions: HunkActions | undefined = gitState.viewMode === "working" && gitState.selectedPath && gitState.diffResult?.diff_hash
    ? gitState.selectedSource === "staged"
      ? {
          busy: gitState.busy,
          onUnstageHunk: (file, hunkIndex) => void gitStore.unstageHunk(threadId, file, hunkIndex),
        }
      : gitState.selectedSource === "unstaged" || gitState.selectedSource === "untracked"
        ? {
            busy: gitState.busy,
            onStageHunk: (file, hunkIndex) => void gitStore.stageHunk(threadId, file, hunkIndex),
            onDiscardHunk: (file, hunkIndex) => void gitStore.discardHunk(threadId, file, hunkIndex),
          }
        : undefined
    : undefined;

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-[var(--bg)]">
      {isGitEnabled && (
        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => setDrawerOpen((v) => !v)}
              className={`flex h-6 max-w-[160px] items-center gap-1 rounded-md border px-2 font-mono text-2xs transition-colors cursor-pointer ${drawerOpen ? "border-[var(--border-strong)] bg-[var(--panel-alt)] text-[var(--text)]" : "border-[var(--border)] bg-[var(--panel)] text-[var(--text-secondary)] hover:text-[var(--text)]"}`}
              title="管理分支、远端、Stash 与 Worktree"
            >
              <IconBranch size={12} className="shrink-0" />
              <span className="truncate">{status?.branch || state.branch || "HEAD"}</span>
              {status && (status.ahead > 0 || status.behind > 0) && (
                <span className="shrink-0 text-[var(--muted)]">
                  {status.ahead > 0 ? `↑${status.ahead}` : ""}{status.behind > 0 ? `↓${status.behind}` : ""}
                </span>
              )}
            </button>
            <div className="flex items-center rounded-md border border-[var(--border)] bg-[var(--panel)] p-0.5 text-2xs">
              <button
                type="button"
                onClick={() => void gitStore.setViewMode(threadId, "working")}
                className={`h-5 rounded px-1.5 transition-colors cursor-pointer ${gitState.viewMode === "working" ? "surface-selected font-medium text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
              >
                工作区 ({workingCount})
              </button>
              <button
                type="button"
                onClick={() => void gitStore.setViewMode(threadId, "branch")}
                className={`h-5 rounded px-1.5 transition-colors cursor-pointer ${gitState.viewMode === "branch" ? "surface-selected font-medium text-[var(--text)]" : "text-[var(--muted)] hover:text-[var(--text)]"}`}
              >
                分支对比
              </button>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Tooltip content="拉取远端 (Pull --ff-only)">
              <button
                type="button"
                disabled={gitState.busy}
                onClick={() => void gitStore.pullRemote(threadId)}
                className="flex h-6 items-center gap-1 rounded-md border border-[var(--border)] px-1.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
              >
                <IconArrowDown size={12} />
                <span>Pull</span>
              </button>
            </Tooltip>
            <Tooltip content="安全推送至远端 (Push)">
              <button
                type="button"
                disabled={gitState.busy}
                onClick={() => void gitStore.pushRemote(threadId)}
                className="flex h-6 items-center gap-1 rounded-md border border-[var(--border)] px-1.5 text-2xs text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
              >
                <IconSend size={12} />
                <span>Push</span>
              </button>
            </Tooltip>
          </div>
        </div>
      )}

      {drawerOpen && isGitEnabled && <GitManageDrawer threadId={threadId} onClose={() => setDrawerOpen(false)} />}

      {gitState.pushDiverged && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--err-soft)] px-3 py-2 text-xs text-[var(--err)]">
          <span>
            分支与远端已分叉（{gitState.pushDiverged.ahead !== undefined ? `↑${gitState.pushDiverged.ahead} ↓${gitState.pushDiverged.behind}` : "存在远端新提交"}）。建议先 Pull，或带租约安全强推：
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={gitState.busy}
              onClick={() => void gitStore.pushRemote(threadId, { remote_ref: gitState.pushDiverged!.remote_ref, expected_oid: gitState.pushDiverged!.remote_oid })}
              className="h-6 rounded-md bg-[var(--err)] px-2 text-2xs font-medium text-[var(--on-solid)] cursor-pointer"
            >
              安全强推 (--force-with-lease)
            </button>
            <button
              type="button"
              onClick={() => gitStore.clearPushDiverged()}
              className="h-6 rounded-md border border-[var(--border)] bg-[var(--bg)] px-2 text-2xs text-[var(--text-secondary)] cursor-pointer"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {status?.in_progress.includes("merge") && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--err-soft)] px-3 py-1.5 text-xs text-[var(--err)]">
          <span>当前存在进行中的合并（{conflicted.length} 个冲突文件）</span>
          <button
            type="button"
            disabled={gitState.busy}
            onClick={() => void gitStore.abortMerge(threadId)}
            className="h-6 rounded-md border border-[var(--err)]/40 bg-[var(--bg)] px-2 text-2xs font-medium text-[var(--err)] cursor-pointer"
          >
            中止合并
          </button>
        </div>
      )}

      {mergeFeedback && (
        <div className="border-b border-[var(--border)] bg-[var(--panel-alt)] px-3 py-2 text-xs whitespace-pre-wrap">
          {mergeFeedback}
        </div>
      )}

      {mergeConflict && (
        <div className="space-y-1.5 border-b border-[var(--border)] bg-[var(--err-soft)] px-3 py-2 text-xs">
          <div className="flex items-center justify-between gap-2 font-medium text-[var(--err)]">
            <span>合入主分支产生冲突（{mergeConflict.conflicts.length} 个文件）</span>
            <button
              type="button"
              onClick={delegateConflictToAgent}
              className="h-6 rounded-md bg-[var(--accent)] px-2.5 text-2xs font-medium text-[var(--on-solid)] cursor-pointer"
            >
              交给 Agent 解决冲突
            </button>
          </div>
          {mergeConflict.conflicts.length > 0 && (
            <div className="font-mono text-2xs text-[var(--text-secondary)]">
              {mergeConflict.conflicts.join("、")}
            </div>
          )}
        </div>
      )}

      {thread?.workspace_mode === "worktree" && (workingCount > 0 || state.changes.length > 0) && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--panel)]/50 px-3 py-1.5">
          <span className="text-2xs text-[var(--muted)]">Worktree 隔离分支</span>
          {confirmMerge ? (
            <div className="flex items-center gap-1">
              <button type="button" onClick={() => void executeMerge()} className="flex h-6 items-center gap-1 rounded-md bg-[var(--ok)] px-2.5 text-xs font-medium text-[var(--on-solid)] cursor-pointer">
                <IconCheck size={12} />
                <span>确认合入</span>
              </button>
              <button type="button" onClick={() => setConfirmMerge(false)} className="h-6 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--muted)] hover:bg-[var(--hover)] cursor-pointer">
                取消
              </button>
            </div>
          ) : (
            <button type="button" disabled={merging} onClick={() => setConfirmMerge(true)} className="flex h-6 items-center gap-1 rounded-md bg-[var(--ok-soft)] px-2.5 text-xs font-medium text-[var(--ok)] transition-opacity hover:opacity-90 disabled:opacity-45 cursor-pointer">
              <IconMerge size={12} />
              <span>{merging ? "合入中..." : "合入主分支"}</span>
            </button>
          )}
        </div>
      )}

      {gitState.viewMode === "branch" && isGitEnabled && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-2 text-xs">
          <span className="text-2xs text-[var(--muted)]">对比基准</span>
          <select
            value={gitState.selectedBaseRef ?? ""}
            onChange={(e) => void gitStore.setBaseRef(threadId, e.target.value)}
            className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2 font-mono text-xs text-[var(--text)] focus:outline-none"
          >
            {(gitState.branchDiff?.candidates ?? []).map((c) => (
              <option key={c.ref} value={c.ref}>
                {c.ref}{c.is_default ? " (默认)" : ""}
              </option>
            ))}
          </select>
        </div>
      )}

      {gitState.viewMode === "working" && workingCount > 0 && isGitEnabled && (
        <div className="space-y-2 border-b border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-2">
          <div className="flex items-center gap-1.5">
            <input
              value={commitMessage}
              onChange={(e) => setCommitMessage(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void handleCommit();
                }
              }}
              placeholder={staged.length > 0 ? `输入提交说明，⌘↵ 提交 ${staged.length} 个已暂存文件...` : "输入提交说明，⌘↵ 快速提交全部改动..."}
              className="h-7 min-w-0 flex-1 rounded-lg border border-[var(--border)] bg-[var(--panel-alt)] px-2.5 text-xs text-[var(--text)] placeholder:text-[var(--muted)] focus:border-[var(--border-strong)] focus:outline-none"
            />
            <button
              type="button"
              disabled={generatingMsg || gitState.busy}
              onClick={() => void handleGenerateMsg()}
              className="h-7 shrink-0 rounded-lg border border-[var(--border)] bg-[var(--panel)] px-2 text-2xs font-medium text-[var(--text-secondary)] hover:bg-[var(--hover)] hover:text-[var(--text)] disabled:opacity-40 cursor-pointer"
              title="根据当前 Diff 生成提交说明"
            >
              {generatingMsg ? "..." : "生成"}
            </button>
            <button
              type="button"
              disabled={gitState.busy || !commitMessage.trim()}
              onClick={() => void handleCommit()}
              className="h-7 shrink-0 rounded-lg bg-[var(--accent)] px-3 text-xs font-medium text-[var(--on-solid)] transition-opacity hover:opacity-90 disabled:opacity-40 cursor-pointer"
            >
              {gitState.busy ? "提交中..." : staged.length > 0 ? `提交暂存 (${staged.length})` : "提交"}
            </button>
          </div>
          <div className="flex items-center gap-2 font-mono text-2xs tabular-nums text-[var(--muted)]">
            <span>{workingCount} 文件</span>
            <span className="text-[var(--ok)]">+{changeAdditions}</span>
            <span className="text-[var(--err)]">-{changeDeletions}</span>
            <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--err-soft)]">
              <span className="block h-full rounded-full bg-[var(--ok)]" style={{ width: `${Math.round((changeAdditions / changeTotal) * 100)}%` }} />
            </span>
          </div>
        </div>
      )}

      <div className="max-h-56 shrink-0 overflow-y-auto border-b border-[var(--border)] bg-[var(--sidebar)]/60 p-2 space-y-2">
        {thread?.workspace_mode === "none" ? (
          <div className="p-4 text-center text-xs text-[var(--muted)]">当前为自由对话模式，未绑定工作目录。</div>
        ) : thread?.is_git === false ? (
          <div className="p-4 text-center text-xs text-[var(--muted)]">当前目录未初始化 Git，暂不统计代码变更。</div>
        ) : gitState.viewMode === "branch" ? (
          (gitState.branchDiff?.files.length ?? 0) === 0 ? (
            <div className="p-4 text-center text-xs text-[var(--muted)]">
              {gitState.branchDiff?.warning || "当前分支相对基准分支暂无差异"}
            </div>
          ) : (
            <div className="space-y-0.5">
              {gitState.branchDiff!.files.map((file) => (
                <ChangeRow
                  key={`branch:${file.path}`}
                  file={file}
                  source="branch"
                  active={gitState.selectedSource === "branch" && gitState.selectedPath === file.path}
                  busy={gitState.busy}
                  confirming={false}
                  onSelect={() => void gitStore.selectEntry(threadId, file.path, "branch", file.old_path)}
                />
              ))}
            </div>
          )
        ) : workingCount === 0 ? (
          <MascotEmpty name="scene-coffee" size={64} title="工作区干净，暂无未提交改动" className="p-4 text-xs text-[var(--muted)]" />
        ) : (
          <>
            {conflicted.length > 0 && (
              <div className="space-y-0.5">
                <div className="flex items-center justify-between px-1 text-2xs font-medium text-[var(--err)]">
                  <span>冲突文件 ({conflicted.length})</span>
                </div>
                {conflicted.map((file) => (
                  <ChangeRow
                    key={`conflicted:${file.path}`}
                    file={file}
                    source="conflicted"
                    active={gitState.selectedSource === "conflicted" && gitState.selectedPath === file.path}
                    busy={gitState.busy}
                    confirming={false}
                    onSelect={() => void gitStore.selectEntry(threadId, file.path, "conflicted", file.old_path)}
                    onStage={() => void gitStore.stageFiles(threadId, [file.path])}
                  />
                ))}
              </div>
            )}

            {staged.length > 0 && (
              <div className="space-y-0.5">
                <div className="flex items-center justify-between px-1 text-2xs font-medium text-[var(--ok)]">
                  <span>已暂存 ({staged.length})</span>
                  <button type="button" disabled={gitState.busy} onClick={() => void gitStore.unstageFiles(threadId, undefined, true)} className="text-[var(--muted)] hover:text-[var(--text)] cursor-pointer">
                    全部取消暂存
                  </button>
                </div>
                {staged.map((file) => (
                  <ChangeRow
                    key={`staged:${file.path}`}
                    file={file}
                    source="staged"
                    active={gitState.selectedSource === "staged" && gitState.selectedPath === file.path}
                    busy={gitState.busy}
                    confirming={false}
                    onSelect={() => void gitStore.selectEntry(threadId, file.path, "staged", file.old_path)}
                    onUnstage={() => void gitStore.unstageFiles(threadId, [file.path])}
                  />
                ))}
              </div>
            )}

            {unstagedAll.length > 0 && (
              <div className="space-y-0.5">
                <div className="flex items-center justify-between px-1 text-2xs font-medium text-[var(--text-secondary)]">
                  <span>未暂存 ({unstagedAll.length})</span>
                  <div className="flex items-center gap-2">
                    <button type="button" disabled={gitState.busy} onClick={() => void gitStore.stageFiles(threadId, undefined, true)} className="text-[var(--muted)] hover:text-[var(--ok)] cursor-pointer">
                      全部暂存
                    </button>
                  </div>
                </div>
                {unstagedAll.map(({ file, source }) => {
                  const key = `${source}:${file.path}`;
                  return (
                    <ChangeRow
                      key={key}
                      file={file}
                      source={source}
                      active={gitState.selectedSource === source && gitState.selectedPath === file.path}
                      busy={gitState.busy}
                      confirming={confirmDiscardKey === key}
                      onSelect={() => void gitStore.selectEntry(threadId, file.path, source, file.old_path)}
                      onStage={() => void gitStore.stageFiles(threadId, [file.path])}
                      onAskDiscard={() => setConfirmDiscardKey(key)}
                      onConfirmDiscard={() => {
                        setConfirmDiscardKey(null);
                        void gitStore.discardFiles(threadId, [file.path], { unstaged_only: true });
                      }}
                      onCancelDiscard={() => setConfirmDiscardKey(null)}
                    />
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-auto bg-[var(--bg)]">
        {gitState.imageDiff && (gitState.imageDiff.old || gitState.imageDiff.new) ? (
          <ImageDiffView diff={gitState.imageDiff} />
        ) : gitState.diffResult?.too_large ? (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-xs text-[var(--muted)]">
            <IconDiff size={20} />
            <span>文件超过 4MB 预览上限，已跳过全文 Diff 以保护性能</span>
          </div>
        ) : gitState.diffResult?.diff ? (
          <GutterDiffView
            text={gitState.diffResult.diff}
            ignoreWhitespace={gitState.ignoreWhitespace}
            onToggleIgnoreWhitespace={() => void gitStore.toggleIgnoreWhitespace(threadId)}
            hunkActions={hunkActions}
            onQuoteLine={(file, line, code) => {
              dispatchComposerCommand({ type: "quote", quote: code, file, line });
              pushToast(`已引用 ${file}:${line}`, "info");
            }}
            onAskFile={(file) => {
              dispatchComposerCommand({ type: "insert", text: `请检查 \`${file}\` 的当前变更：`, files: [file] });
              pushToast(`已带入 ${file} 至输入框`, "info");
            }}
          />
        ) : (
          <div className="flex flex-col items-center gap-2 p-6 text-center text-xs text-[var(--muted)]">
            <IconDiff size={20} />
            <span>{gitState.selectedPath && isPreviewableImagePath(gitState.selectedPath) ? "图片变更无法以文本 Diff 预览" : "选择上方文件查看代码 Diff"}</span>
            {gitState.selectedPath && isPreviewableImagePath(gitState.selectedPath) ? (
              <button
                type="button"
                onClick={() => void store.openFilePreview(gitState.selectedPath!)}
                className="h-7 rounded-md border border-[var(--border)] px-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--hover)] cursor-pointer"
              >
                预览图片
              </button>
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
}
