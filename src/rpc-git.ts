import {
  applyWorkspaceStash,
  checkoutWorkspaceBranch,
  createWorkspaceBranch,
  deleteWorkspaceBranch,
  dropWorkspaceStash,
  fetchWorkspace,
  generateWorkspaceCommitMessage,
  listWorkspaceBranches,
  listWorkspaceStashes,
  listWorkspaceWorktrees,
  pruneWorkspaceWorktrees,
  pullWorkspace,
  pushWorkspace,
  pushWorkspaceStash,
} from "./git-branch.js";
import {
  discardWorkspaceHunk,
  discardWorkspacePaths,
  stageWorkspaceFiles,
  stageWorkspaceHunk,
  unstageWorkspaceFiles,
  unstageWorkspaceHunk,
  type HunkPatchInput,
} from "./git-patch.js";
import { getBranchDiff, hashDiff, readWorkspaceImageDiff } from "./git-review.js";
import { listThreadTurnSnapshots, rewindTurnSnapshot } from "./git-turn-snapshot.js";
import type { RpcRouterContext } from "./rpc-router.js";
import {
  abortWorkspaceMerge,
  commitWorkspaceChanges,
  discardWorkspaceFile,
  getWorkspaceCommitDetail,
  getWorkspaceDiff,
  listWorkspaceChanges,
  listWorkspaceCommits,
  mergeThreadWorktree,
} from "./workspace.js";
import type { ThreadRecord } from "./types.js";

function maybeString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function required(value: unknown): string {
  if (typeof value !== "string" || !value.trim()) throw new Error("Required string parameter missing");
  return value.trim();
}

function resolveGitCwd(ctx: RpcRouterContext, params: Record<string, unknown>, allowMissing = false): { threadId?: string; thread?: ThreadRecord; cwd?: string } {
  const threadId = maybeString(params.thread_id);
  const hasDefaultProject = ctx.hasDefaultProject ?? true;
  if (threadId) {
    const { thread } = ctx.threads.get(threadId);
    if (thread.workspace_mode === "none") {
      if (allowMissing) return { threadId, thread };
      throw new Error("自由对话模式未绑定工作目录");
    }
    return { threadId, thread, cwd: thread.cwd };
  }
  if (!hasDefaultProject) {
    if (allowMissing) return {};
    throw new Error("请先选择工作目录");
  }
  return { cwd: ctx.paths.project };
}

function parseHunkInput(raw: unknown): HunkPatchInput | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.path !== "string" || typeof obj.hunk_index !== "number" || typeof obj.diff_hash !== "string") return undefined;
  return {
    path: obj.path,
    hunk_index: obj.hunk_index,
    diff_hash: obj.diff_hash,
    ...(obj.ignore_whitespace === true ? { ignore_whitespace: true } : {}),
  };
}

function stringArray(raw: unknown): string[] | undefined {
  return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : undefined;
}

export async function handleGitRpc(
  ctx: RpcRouterContext,
  method: string,
  params: Record<string, unknown>,
): Promise<{ handled: boolean; result?: unknown }> {
  if (method === "workspace.changes") {
    const { threadId, thread, cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) {
      return {
        handled: true,
        result: { branch: "", ahead: 0, behind: 0, detached: false, unborn: false, in_progress: [], staged: [], unstaged: [], untracked: [], conflicted: [], files: [] },
      };
    }
    if (threadId) void ctx.gitWatch?.watchThread(threadId, cwd).catch(() => undefined);
    const result = await listWorkspaceChanges(cwd, thread?.base_commit ?? "", thread?.workspace_mode ?? "project");
    return { handled: true, result };
  }

  if (method === "workspace.diff") {
    const { thread, cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) return { handled: true, result: { diff: "", diff_hash: hashDiff("") } };
    const sourceRaw = maybeString(params.source);
    const source = sourceRaw === "staged" || sourceRaw === "unstaged" || sourceRaw === "branch" || sourceRaw === "auto" ? sourceRaw : "auto";
    const result = await getWorkspaceDiff(cwd, thread?.base_commit ?? "", thread?.workspace_mode ?? "project", maybeString(params.file), {
      source,
      ...(maybeString(params.base_ref) ? { base_ref: maybeString(params.base_ref) } : {}),
      ...(params.ignore_whitespace === true ? { ignore_whitespace: true } : {}),
    });
    return { handled: true, result };
  }

  if (method === "workspace.branch_diff") {
    const { thread, cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) {
      return { handled: true, result: { base_ref: null, merge_base: null, head: null, candidates: [], files: [], diff: "", diff_hash: hashDiff("") } };
    }
    const baseRef = maybeString(params.base_ref) ?? (thread?.workspace_mode === "worktree" ? thread.base_commit || undefined : undefined);
    const result = await getBranchDiff(cwd, {
      ...(baseRef ? { base_ref: baseRef } : {}),
      ...(maybeString(params.file) ? { file: maybeString(params.file) } : {}),
      ...(params.ignore_whitespace === true ? { ignore_whitespace: true } : {}),
    });
    return { handled: true, result };
  }

  if (method === "workspace.image_diff") {
    const { cwd } = resolveGitCwd(ctx, params);
    const sourceRaw = maybeString(params.source);
    const source = sourceRaw === "staged" || sourceRaw === "unstaged" || sourceRaw === "branch" || sourceRaw === "commit" ? sourceRaw : "unstaged";
    const result = await readWorkspaceImageDiff(cwd!, required(params.path), {
      source,
      ...(maybeString(params.old_path) ? { old_path: maybeString(params.old_path) } : {}),
      ...(maybeString(params.base_ref) ? { base_ref: maybeString(params.base_ref) } : {}),
      ...(maybeString(params.commit) ? { commit: maybeString(params.commit) } : {}),
    });
    return { handled: true, result };
  }

  if (method === "workspace.commits") {
    const { cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) return { handled: true, result: { branch: "", commits: [], has_more: false } };
    const limit = typeof params.limit === "number" ? params.limit : 30;
    const skip = typeof params.skip === "number" ? params.skip : 0;
    return { handled: true, result: await listWorkspaceCommits(cwd, limit, skip) };
  }

  if (method === "workspace.commit_diff") {
    const { cwd } = resolveGitCwd(ctx, params);
    return { handled: true, result: await getWorkspaceCommitDetail(cwd!, required(params.hash), maybeString(params.file)) };
  }

  if (method === "workspace.stage") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const hunk = parseHunkInput(params.hunk);
    const result = hunk
      ? await stageWorkspaceHunk(cwd!, hunk)
      : await stageWorkspaceFiles(cwd!, { paths: stringArray(params.paths), all: params.all === true });
    ctx.log.info("workspace.stage", { thread_id: threadId ?? null, hunk: hunk ? `${hunk.path}#${hunk.hunk_index}` : null, all: params.all === true });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.unstage") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const hunk = parseHunkInput(params.hunk);
    const result = hunk
      ? await unstageWorkspaceHunk(cwd!, hunk)
      : await unstageWorkspaceFiles(cwd!, { paths: stringArray(params.paths), all: params.all === true });
    ctx.log.info("workspace.unstage", { thread_id: threadId ?? null, hunk: hunk ? `${hunk.path}#${hunk.hunk_index}` : null, all: params.all === true });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.discard") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const hunk = parseHunkInput(params.hunk);
    if (hunk) {
      const result = await discardWorkspaceHunk(cwd!, hunk);
      ctx.log.info("workspace.discard.hunk", { thread_id: threadId ?? null, path: hunk.path, hunk_index: hunk.hunk_index });
      if (threadId) ctx.web.emitWorkspaceChanged(threadId);
      return { handled: true, result: { ...result, discarded: true } };
    }
    const paths = stringArray(params.paths);
    if (paths?.length || params.all === true) {
      const result = await discardWorkspacePaths(cwd!, { paths, all: params.all === true, unstaged_only: params.unstaged_only === true });
      ctx.log.info("workspace.discard.batch", { thread_id: threadId ?? null, count: result.count, all: params.all === true });
      if (result.discarded && threadId) ctx.web.emitWorkspaceChanged(threadId);
      return { handled: true, result };
    }
    const result = await discardWorkspaceFile(cwd!, required(params.path));
    ctx.log.info("workspace.discard", { thread_id: threadId ?? null, path: result.path, discarded: result.discarded });
    if (result.discarded && threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.commit") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const files = stringArray(params.files);
    const includeUnstaged = typeof params.include_unstaged === "boolean" ? params.include_unstaged : undefined;
    const result = await commitWorkspaceChanges(cwd!, required(params.message), files, {
      ...(includeUnstaged !== undefined ? { include_unstaged: includeUnstaged } : {}),
    });
    ctx.log.info("workspace.commit", { thread_id: threadId ?? null, commit: result.short_hash, branch: result.branch, file_count: files?.length ?? null, include_unstaged: includeUnstaged ?? null });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.generate_commit_message") {
    const { cwd } = resolveGitCwd(ctx, params);
    return { handled: true, result: await generateWorkspaceCommitMessage(cwd!) };
  }

  if (method === "workspace.merge") {
    const threadId = required(params.thread_id);
    const { thread } = ctx.threads.get(threadId);
    const result = await mergeThreadWorktree(ctx.paths.project, thread, { keep_conflict: params.keep_conflict === true });
    ctx.db.appendThreadItemWithEvent(threadId, "notice", {
      kind: result.status === "merged" ? "merged" : "conflict",
      message: result.status === "merged" ? `已合入主分支，提交 ${result.commit?.slice(0, 8) ?? ""}` : `合并冲突：\n${result.message ?? ""}`,
    }, { worker_id: thread.worker_id });
    ctx.log.info("workspace.merge", { thread_id: threadId, status: result.status, conflicts: result.conflicts?.length ?? 0 });
    ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.merge_abort") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await abortWorkspaceMerge(cwd!);
    ctx.log.info("workspace.merge_abort", { thread_id: threadId ?? null });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.branches") {
    const { cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) return { handled: true, result: { current: "", branches: [], candidates: [] } };
    return { handled: true, result: await listWorkspaceBranches(cwd) };
  }

  if (method === "workspace.branch_create") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await createWorkspaceBranch(cwd!, required(params.name), {
      ...(maybeString(params.start_point) ? { start_point: maybeString(params.start_point) } : {}),
      ...(typeof params.checkout === "boolean" ? { checkout: params.checkout } : {}),
    });
    ctx.log.info("workspace.branch_create", { thread_id: threadId ?? null, branch: result.branch, checked_out: result.checked_out });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.branch_checkout") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await checkoutWorkspaceBranch(cwd!, required(params.name));
    ctx.log.info("workspace.branch_checkout", { thread_id: threadId ?? null, branch: result.branch });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.branch_delete") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await deleteWorkspaceBranch(cwd!, required(params.name), params.force === true);
    ctx.log.info("workspace.branch_delete", { thread_id: threadId ?? null, branch: result.deleted, force: params.force === true });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.fetch") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await fetchWorkspace(cwd!, maybeString(params.remote));
    ctx.log.info("workspace.fetch", { thread_id: threadId ?? null, remote: maybeString(params.remote) ?? "all" });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.pull") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await pullWorkspace(cwd!, { rebase: params.rebase === true });
    ctx.log.info("workspace.pull", { thread_id: threadId ?? null, rebase: params.rebase === true });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.push") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const cf = params.confirm_force && typeof params.confirm_force === "object"
      ? params.confirm_force as { remote_ref?: string; expected_oid?: string }
      : undefined;
    const result = await pushWorkspace(cwd!, {
      ...(maybeString(params.remote) ? { remote: maybeString(params.remote) } : {}),
      ...(typeof params.set_upstream === "boolean" ? { set_upstream: params.set_upstream } : {}),
      ...(cf?.remote_ref && cf?.expected_oid ? { confirm_force: { remote_ref: cf.remote_ref, expected_oid: cf.expected_oid } } : {}),
    });
    ctx.log.info("workspace.push", { thread_id: threadId ?? null, branch: result.branch, remote: result.remote, forced: result.forced });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.stash_list") {
    const { cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) return { handled: true, result: { stashes: [] } };
    return { handled: true, result: await listWorkspaceStashes(cwd) };
  }

  if (method === "workspace.stash_push") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await pushWorkspaceStash(cwd!, maybeString(params.message), params.include_untracked !== false);
    ctx.log.info("workspace.stash_push", { thread_id: threadId ?? null, stashed: result.stashed });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.stash_apply" || method === "workspace.stash_pop") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const pop = method === "workspace.stash_pop";
    const result = await applyWorkspaceStash(cwd!, required(params.ref), pop);
    ctx.log.info(method, { thread_id: threadId ?? null, ref: result.ref });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.stash_drop") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const result = await dropWorkspaceStash(cwd!, required(params.ref));
    ctx.log.info("workspace.stash_drop", { thread_id: threadId ?? null, ref: result.ref });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "workspace.worktrees") {
    const { cwd } = resolveGitCwd(ctx, params, true);
    if (!cwd) return { handled: true, result: { worktrees: [] } };
    const threads = ctx.threads.list(true);
    return { handled: true, result: await listWorkspaceWorktrees(cwd, threads) };
  }

  if (method === "workspace.worktree_prune") {
    const { threadId, cwd } = resolveGitCwd(ctx, params);
    const threads = ctx.threads.list(true);
    const result = await pruneWorkspaceWorktrees(cwd!, threads, {
      paths: stringArray(params.paths),
      prune_orphans: params.prune_orphans !== false,
    });
    ctx.log.info("workspace.worktree_prune", { thread_id: threadId ?? null, removed: result.removed.length, pruned_branches: result.pruned_branches.length });
    if (threadId) ctx.web.emitWorkspaceChanged(threadId);
    return { handled: true, result };
  }

  if (method === "thread.turn_snapshots") {
    const threadId = required(params.thread_id);
    ctx.threads.get(threadId);
    return { handled: true, result: { snapshots: listThreadTurnSnapshots(ctx.db, threadId) } };
  }

  if (method === "thread.rewind_turn_changes") {
    const snapshotId = required(params.snapshot_id);
    const action = params.action === "redo" ? "redo" : "undo";
    const updated = await rewindTurnSnapshot({
      db: ctx.db,
      artifacts: ctx.orchestrator.artifacts,
      log: ctx.log,
      snapshotId,
      action,
    });
    ctx.web.emitWorkspaceChanged(updated.thread_id);
    return { handled: true, result: updated };
  }

  return { handled: false };
}
