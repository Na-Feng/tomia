import { useSyncExternalStore } from "react";
import type {
  WorkspaceBranchDiffResult,
  WorkspaceBranchEntry,
  WorkspaceChangeSource,
  WorkspaceDiffResult,
  WorkspaceGitStatus,
  WorkspaceImageDiffResult,
  WorkspaceStashEntry,
  WorkspaceWorktreeEntry,
} from "../types";
import { rpc, RpcError } from "./api";
import { isPreviewableImagePath } from "./markdown";
import { store } from "./store";
import { pushToast } from "./toast";

export type GitViewMode = "working" | "branch";

export interface PushDivergedState {
  ahead?: number;
  behind?: number;
  remote_ref: string;
  remote_oid: string;
  upstream?: string;
}

export interface GitPanelState {
  threadId: string | null;
  viewMode: GitViewMode;
  status: WorkspaceGitStatus | null;
  selectedPath: string | null;
  selectedSource: WorkspaceChangeSource;
  selectedOldPath?: string;
  diffResult: WorkspaceDiffResult | null;
  imageDiff: WorkspaceImageDiffResult | null;
  ignoreWhitespace: boolean;
  branchDiff: WorkspaceBranchDiffResult | null;
  selectedBaseRef: string | null;
  branches: WorkspaceBranchEntry[];
  stashes: WorkspaceStashEntry[];
  worktrees: WorkspaceWorktreeEntry[];
  busy: boolean;
  pushDiverged: PushDivergedState | null;
}

const INITIAL_STATE: GitPanelState = {
  threadId: null,
  viewMode: "working",
  status: null,
  selectedPath: null,
  selectedSource: "unstaged",
  diffResult: null,
  imageDiff: null,
  ignoreWhitespace: false,
  branchDiff: null,
  selectedBaseRef: null,
  branches: [],
  stashes: [],
  worktrees: [],
  busy: false,
  pushDiverged: null,
};

function rpcErrorCode(err: unknown): string | undefined {
  if (!(err instanceof RpcError) || !err.data || typeof err.data !== "object") return undefined;
  const code = (err.data as Record<string, unknown>).error_code;
  return typeof code === "string" ? code : undefined;
}

class GitPanelStore {
  private state: GitPanelState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private refreshSeq = 0;

  getSnapshot = (): GitPanelState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(partial: Partial<GitPanelState>): void {
    this.state = { ...this.state, ...partial };
    for (const fn of this.listeners) fn();
  }

  private tidParams(threadId: string | null): Record<string, unknown> {
    return threadId ? { thread_id: threadId } : {};
  }

  async refresh(threadId: string | null): Promise<void> {
    const seq = ++this.refreshSeq;
    const switchedThread = this.state.threadId !== threadId;
    if (switchedThread) {
      this.set({
        threadId,
        selectedPath: null,
        selectedOldPath: undefined,
        diffResult: null,
        imageDiff: null,
        selectedBaseRef: null,
        pushDiverged: null,
      });
    }
    try {
      const status = await rpc<WorkspaceGitStatus>("workspace.changes", this.tidParams(threadId));
      if (seq !== this.refreshSeq) return;
      this.set({ status });

      if (this.state.viewMode === "branch") {
        await this.loadBranchDiff(threadId, this.state.selectedBaseRef ?? undefined);
        return;
      }

      const pick = this.resolveValidSelection(status);
      if (pick) {
        await this.loadFileDiff(threadId, pick.path, pick.source, pick.old_path);
      } else {
        this.set({ selectedPath: null, selectedOldPath: undefined, diffResult: null, imageDiff: null });
      }
    } catch {
      if (seq !== this.refreshSeq) return;
      this.set({ status: null, diffResult: null, imageDiff: null });
    }
  }

  private resolveValidSelection(status: WorkspaceGitStatus): { path: string; source: WorkspaceChangeSource; old_path?: string } | null {
    const { selectedPath, selectedSource } = this.state;
    const bucketFor = (src: WorkspaceChangeSource) =>
      src === "staged" ? status.staged : src === "untracked" ? status.untracked : src === "conflicted" ? status.conflicted : status.unstaged;
    if (selectedPath) {
      const exact = bucketFor(selectedSource).find((f) => f.path === selectedPath);
      if (exact) return { path: exact.path, source: selectedSource, old_path: exact.old_path };
      for (const [src, list] of [["unstaged", status.unstaged], ["untracked", status.untracked], ["staged", status.staged], ["conflicted", status.conflicted]] as const) {
        const hit = list.find((f) => f.path === selectedPath);
        if (hit) return { path: hit.path, source: src, old_path: hit.old_path };
      }
    }
    const first = status.conflicted[0] ?? status.unstaged[0] ?? status.untracked[0] ?? status.staged[0];
    if (!first) return null;
    const src: WorkspaceChangeSource = status.conflicted.includes(first)
      ? "conflicted"
      : status.unstaged.includes(first)
        ? "unstaged"
        : status.untracked.includes(first)
          ? "untracked"
          : "staged";
    return { path: first.path, source: src, old_path: first.old_path };
  }

  async selectEntry(threadId: string | null, path: string, source: WorkspaceChangeSource, oldPath?: string): Promise<void> {
    this.set({ selectedPath: path, selectedSource: source, selectedOldPath: oldPath });
    await this.loadFileDiff(threadId, path, source, oldPath);
  }

  async loadFileDiff(threadId: string | null, path: string, source: WorkspaceChangeSource, oldPath?: string): Promise<void> {
    this.set({ selectedPath: path, selectedSource: source, selectedOldPath: oldPath });
    const rpcSource = source === "staged" ? "staged" : source === "branch" ? "branch" : "unstaged";
    try {
      const res = await rpc<WorkspaceDiffResult>("workspace.diff", {
        ...this.tidParams(threadId),
        file: path,
        source: rpcSource,
        ...(rpcSource === "branch" && this.state.selectedBaseRef ? { base_ref: this.state.selectedBaseRef } : {}),
        ...(this.state.ignoreWhitespace ? { ignore_whitespace: true } : {}),
      });
      if (this.state.selectedPath !== path) return;
      let imageDiff: WorkspaceImageDiffResult | null = null;
      if (isPreviewableImagePath(path)) {
        try {
          imageDiff = await rpc<WorkspaceImageDiffResult>("workspace.image_diff", {
            ...this.tidParams(threadId),
            path,
            ...(oldPath ? { old_path: oldPath } : {}),
            source: rpcSource,
            ...(rpcSource === "branch" && this.state.selectedBaseRef ? { base_ref: this.state.selectedBaseRef } : {}),
          });
        } catch { imageDiff = null; }
      }
      this.set({ diffResult: res, imageDiff });
    } catch {
      this.set({ diffResult: null, imageDiff: null });
    }
  }

  async loadBranchDiff(threadId: string | null, baseRef?: string): Promise<void> {
    try {
      const res = await rpc<WorkspaceBranchDiffResult>("workspace.branch_diff", {
        ...this.tidParams(threadId),
        ...(baseRef ? { base_ref: baseRef } : {}),
        ...(this.state.ignoreWhitespace ? { ignore_whitespace: true } : {}),
      });
      const currentPath = this.state.selectedPath && res.files.some((f) => f.path === this.state.selectedPath)
        ? this.state.selectedPath
        : res.files[0]?.path ?? null;
      const oldPath = res.files.find((f) => f.path === currentPath)?.old_path;
      this.set({ branchDiff: res, selectedBaseRef: res.base_ref, selectedPath: currentPath, selectedSource: "branch", selectedOldPath: oldPath });
      if (currentPath) {
        await this.loadFileDiff(threadId, currentPath, "branch", oldPath);
      } else {
        this.set({ diffResult: { diff: res.diff, diff_hash: res.diff_hash, truncated: res.truncated }, imageDiff: null });
      }
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "err");
    }
  }

  async setViewMode(threadId: string | null, viewMode: GitViewMode): Promise<void> {
    if (this.state.viewMode === viewMode) return;
    this.set({ viewMode, selectedPath: null, diffResult: null, imageDiff: null });
    await this.refresh(threadId);
  }

  async setBaseRef(threadId: string | null, baseRef: string): Promise<void> {
    this.set({ selectedBaseRef: baseRef });
    await this.loadBranchDiff(threadId, baseRef);
  }

  async toggleIgnoreWhitespace(threadId: string | null): Promise<void> {
    const next = !this.state.ignoreWhitespace;
    this.set({ ignoreWhitespace: next });
    if (this.state.selectedPath) {
      await this.loadFileDiff(threadId, this.state.selectedPath, this.state.selectedSource, this.state.selectedOldPath);
    }
  }

  private async runMutation(threadId: string | null, fn: () => Promise<void>): Promise<void> {
    if (this.state.busy) return;
    this.set({ busy: true });
    try {
      await fn();
      await Promise.all([this.refresh(threadId), store.refreshWorkspace(threadId)]);
    } catch (err) {
      const code = rpcErrorCode(err);
      if (code === "STALE_DIFF") {
        pushToast("文件已变化，已为你刷新最新 Diff，请重试", "info");
        await this.refresh(threadId);
      } else {
        pushToast(err instanceof Error ? err.message : String(err), "err");
      }
    } finally {
      this.set({ busy: false });
    }
  }

  stageFiles(threadId: string | null, paths?: string[], all = false): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc("workspace.stage", { ...this.tidParams(threadId), ...(all ? { all: true } : { paths }) });
    });
  }

  unstageFiles(threadId: string | null, paths?: string[], all = false): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc("workspace.unstage", { ...this.tidParams(threadId), ...(all ? { all: true } : { paths }) });
    });
  }

  discardFiles(threadId: string | null, paths?: string[], options: { all?: boolean; unstaged_only?: boolean } = {}): Promise<void> {
    return this.runMutation(threadId, async () => {
      if (paths?.length === 1 && !options.unstaged_only && !options.all) {
        const res = await rpc<{ discarded: boolean }>("workspace.discard", { ...this.tidParams(threadId), path: paths[0] });
        pushToast(res.discarded ? `已回滚 ${paths[0]}` : `${paths[0]} 无未提交改动`, "info");
      } else {
        const res = await rpc<{ discarded: boolean; count?: number }>("workspace.discard", {
          ...this.tidParams(threadId),
          ...(options.all ? { all: true } : { paths }),
          ...(options.unstaged_only ? { unstaged_only: true } : {}),
        });
        pushToast(res.discarded ? `已丢弃 ${res.count ?? paths?.length ?? 0} 个文件改动` : "没有可丢弃的改动", "info");
      }
    });
  }

  stageHunk(threadId: string | null, path: string, hunkIndex: number): Promise<void> {
    const hash = this.state.diffResult?.diff_hash;
    if (!hash) return Promise.resolve();
    return this.runMutation(threadId, async () => {
      await rpc("workspace.stage", {
        ...this.tidParams(threadId),
        hunk: { path, hunk_index: hunkIndex, diff_hash: hash, ...(this.state.ignoreWhitespace ? { ignore_whitespace: true } : {}) },
      });
    });
  }

  unstageHunk(threadId: string | null, path: string, hunkIndex: number): Promise<void> {
    const hash = this.state.diffResult?.diff_hash;
    if (!hash) return Promise.resolve();
    return this.runMutation(threadId, async () => {
      await rpc("workspace.unstage", {
        ...this.tidParams(threadId),
        hunk: { path, hunk_index: hunkIndex, diff_hash: hash, ...(this.state.ignoreWhitespace ? { ignore_whitespace: true } : {}) },
      });
    });
  }

  discardHunk(threadId: string | null, path: string, hunkIndex: number): Promise<void> {
    const hash = this.state.diffResult?.diff_hash;
    if (!hash) return Promise.resolve();
    return this.runMutation(threadId, async () => {
      await rpc("workspace.discard", {
        ...this.tidParams(threadId),
        hunk: { path, hunk_index: hunkIndex, diff_hash: hash, ...(this.state.ignoreWhitespace ? { ignore_whitespace: true } : {}) },
      });
      pushToast(`已丢弃 ${path} 第 ${hunkIndex + 1} 处改动`, "info");
    });
  }

  async commit(threadId: string | null, message: string, includeUnstaged?: boolean): Promise<boolean> {
    let ok = false;
    await this.runMutation(threadId, async () => {
      const res = await rpc<{ short_hash: string; branch: string }>("workspace.commit", {
        ...this.tidParams(threadId),
        message: message.trim(),
        ...(includeUnstaged !== undefined ? { include_unstaged: includeUnstaged } : {}),
      });
      pushToast(`已提交至 ${res.branch || "HEAD"} (${res.short_hash})`, "ok");
      ok = true;
    });
    return ok;
  }

  async generateCommitMessage(threadId: string | null): Promise<string | null> {
    try {
      const res = await rpc<{ message: string }>("workspace.generate_commit_message", this.tidParams(threadId));
      return res.message;
    } catch (err) {
      pushToast(err instanceof Error ? err.message : String(err), "err");
      return null;
    }
  }

  async abortMerge(threadId: string | null): Promise<void> {
    await this.runMutation(threadId, async () => {
      await rpc("workspace.merge_abort", this.tidParams(threadId));
      pushToast("已中止当前合并", "info");
    });
  }

  async loadBranches(threadId: string | null): Promise<void> {
    try {
      const res = await rpc<{ branches: WorkspaceBranchEntry[] }>("workspace.branches", this.tidParams(threadId));
      this.set({ branches: res.branches });
    } catch { /* ignore */ }
  }

  createBranch(threadId: string | null, name: string): Promise<void> {
    return this.runMutation(threadId, async () => {
      const res = await rpc<{ branch: string }>("workspace.branch_create", { ...this.tidParams(threadId), name, checkout: true });
      pushToast(`已创建并切换至分支 ${res.branch}`, "ok");
      await this.loadBranches(threadId);
    });
  }

  checkoutBranch(threadId: string | null, name: string): Promise<void> {
    return this.runMutation(threadId, async () => {
      const res = await rpc<{ branch: string }>("workspace.branch_checkout", { ...this.tidParams(threadId), name });
      pushToast(`已切换至分支 ${res.branch}`, "ok");
      await this.loadBranches(threadId);
    });
  }

  deleteBranch(threadId: string | null, name: string, force = false): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc("workspace.branch_delete", { ...this.tidParams(threadId), name, force });
      pushToast(`已删除分支 ${name}`, "info");
      await this.loadBranches(threadId);
    });
  }

  fetchRemote(threadId: string | null): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc("workspace.fetch", this.tidParams(threadId));
      pushToast("已拉取远端更新（Fetch）", "ok");
      await this.loadBranches(threadId);
    });
  }

  pullRemote(threadId: string | null, rebase = false): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc("workspace.pull", { ...this.tidParams(threadId), rebase });
      pushToast("拉取成功", "ok");
      await this.loadBranches(threadId);
    });
  }

  async pushRemote(threadId: string | null, confirmForce?: { remote_ref: string; expected_oid: string }): Promise<void> {
    if (this.state.busy) return;
    this.set({ busy: true, pushDiverged: null });
    try {
      const res = await rpc<{ branch: string; remote: string; forced: boolean }>("workspace.push", {
        ...this.tidParams(threadId),
        ...(confirmForce ? { confirm_force: confirmForce } : {}),
      });
      pushToast(res.forced ? `已安全强推至 ${res.remote}/${res.branch}` : `已推送至 ${res.remote}/${res.branch}`, "ok");
      await Promise.all([this.refresh(threadId), this.loadBranches(threadId)]);
    } catch (err) {
      const code = rpcErrorCode(err);
      if (code === "PUSH_DIVERGED" && err instanceof RpcError && err.data && typeof err.data === "object") {
        const d = err.data as Record<string, unknown>;
        if (typeof d.remote_ref === "string" && typeof d.remote_oid === "string" && d.remote_oid) {
          this.set({
            pushDiverged: {
              ahead: typeof d.ahead === "number" ? d.ahead : undefined,
              behind: typeof d.behind === "number" ? d.behind : undefined,
              remote_ref: d.remote_ref,
              remote_oid: d.remote_oid,
              upstream: typeof d.upstream === "string" ? d.upstream : undefined,
            },
          });
        }
        pushToast(err.message, "err");
      } else {
        pushToast(err instanceof Error ? err.message : String(err), "err");
      }
    } finally {
      this.set({ busy: false });
    }
  }

  clearPushDiverged(): void {
    this.set({ pushDiverged: null });
  }

  async loadStashes(threadId: string | null): Promise<void> {
    try {
      const res = await rpc<{ stashes: WorkspaceStashEntry[] }>("workspace.stash_list", this.tidParams(threadId));
      this.set({ stashes: res.stashes });
    } catch { /* ignore */ }
  }

  stashPush(threadId: string | null, message?: string): Promise<void> {
    return this.runMutation(threadId, async () => {
      const res = await rpc<{ stashed: boolean }>("workspace.stash_push", {
        ...this.tidParams(threadId),
        ...(message?.trim() ? { message: message.trim() } : {}),
        include_untracked: true,
      });
      pushToast(res.stashed ? "已将当前改动暂存到 Stash" : "当前工作区无可暂存改动", "info");
      await this.loadStashes(threadId);
    });
  }

  stashApply(threadId: string | null, ref: string, pop = false): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc(pop ? "workspace.stash_pop" : "workspace.stash_apply", { ...this.tidParams(threadId), ref });
      pushToast(pop ? `已弹出 ${ref}` : `已应用 ${ref}`, "ok");
      await this.loadStashes(threadId);
    });
  }

  stashDrop(threadId: string | null, ref: string): Promise<void> {
    return this.runMutation(threadId, async () => {
      await rpc("workspace.stash_drop", { ...this.tidParams(threadId), ref });
      pushToast(`已删除 ${ref}`, "info");
      await this.loadStashes(threadId);
    });
  }

  async loadWorktrees(threadId: string | null): Promise<void> {
    try {
      const res = await rpc<{ worktrees: WorkspaceWorktreeEntry[] }>("workspace.worktrees", this.tidParams(threadId));
      this.set({ worktrees: res.worktrees });
    } catch { /* ignore */ }
  }

  pruneWorktrees(threadId: string | null, paths?: string[]): Promise<void> {
    return this.runMutation(threadId, async () => {
      const res = await rpc<{ removed: string[]; pruned_branches: string[] }>("workspace.worktree_prune", {
        ...this.tidParams(threadId),
        ...(paths?.length ? { paths } : { prune_orphans: true }),
      });
      pushToast(`已清理 ${res.removed.length} 个 Worktree、${res.pruned_branches.length} 个残余分支`, "ok");
      await this.loadWorktrees(threadId);
    });
  }
}

export const gitStore = new GitPanelStore();

export function useGitWorkbench(): GitPanelState {
  return useSyncExternalStore(gitStore.subscribe, gitStore.getSnapshot, gitStore.getSnapshot);
}
