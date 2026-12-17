import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { currentBranch, git, isGitRepository, removeWorktree, runGit, withRepoGitLock } from "./git.js";
import { GitReviewError } from "./git-patch.js";
import { getWorkspaceFileDiff, getWorkspaceGitStatus, isSafeGitRef, listBranchBaseCandidates } from "./git-review.js";
import type {
  ThreadRecord,
  WorkspaceBranchCandidate,
  WorkspaceBranchEntry,
  WorkspaceStashEntry,
  WorkspaceWorktreeEntry,
} from "./types.js";

const NETWORK_TIMEOUT_MS = 60_000;

async function assertValidBranchName(cwd: string, name: string): Promise<string> {
  const clean = name.trim();
  if (!isSafeGitRef(clean)) throw new Error(`无效的分支名称: ${name}`);
  const check = await runGit(cwd, ["check-ref-format", "--branch", clean], { timeoutMs: 5_000 });
  if (check.code !== 0) throw new Error(`不合法的 Git 分支名称: ${clean}`);
  return clean;
}

function parseTrackCounts(track: string): { ahead: number; behind: number } {
  const aheadMatch = /ahead (\d+)/.exec(track);
  const behindMatch = /behind (\d+)/.exec(track);
  return {
    ahead: aheadMatch ? Number(aheadMatch[1]) || 0 : 0,
    behind: behindMatch ? Number(behindMatch[1]) || 0 : 0,
  };
}

export async function listWorkspaceBranches(cwd: string): Promise<{
  current: string;
  branches: WorkspaceBranchEntry[];
  candidates: WorkspaceBranchCandidate[];
}> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) {
    return { current: "", branches: [], candidates: [] };
  }
  const root = realpathSync(cwd);
  const [current, refsRes, candidates] = await Promise.all([
    currentBranch(root),
    runGit(root, [
      "for-each-ref",
      "--sort=-committerdate",
      "--format=%(HEAD)%1f%(refname)%1f%(refname:short)%1f%(objectname:short)%1f%(upstream:short)%1f%(upstream:track)%1f%(worktreepath)",
      "refs/heads",
      "refs/remotes",
    ], { timeoutMs: 10_000 }),
    listBranchBaseCandidates(root),
  ]);
  const branches: WorkspaceBranchEntry[] = [];
  if (refsRes.code === 0) {
    for (const line of refsRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [headMark = "", full = "", short = "", oid = "", upstream = "", track = "", wtPath = ""] = line.split("\x1f");
      if (!full || !short || full.endsWith("/HEAD") || short.endsWith("/HEAD")) continue;
      const kind = full.startsWith("refs/heads/") ? "local" : "remote";
      const counts = parseTrackCounts(track);
      branches.push({
        name: short,
        kind,
        current: headMark === "*",
        ...(upstream ? { upstream } : {}),
        ahead: counts.ahead,
        behind: counts.behind,
        oid,
        ...(wtPath ? { worktree_path: wtPath } : {}),
      });
    }
  }
  return { current, branches, candidates };
}

export async function createWorkspaceBranch(
  cwd: string,
  name: string,
  options: { start_point?: string; checkout?: boolean } = {},
): Promise<{ branch: string; checked_out: boolean }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const cleanName = await assertValidBranchName(root, name);
  const startPoint = options.start_point?.trim();
  if (startPoint && !isSafeGitRef(startPoint) && !/^[0-9a-fA-F]{4,64}$/.test(startPoint)) {
    throw new Error(`无效的起始引用: ${startPoint}`);
  }
  return withRepoGitLock(root, async () => {
    const checkout = options.checkout !== false;
    const args = checkout
      ? ["checkout", "-b", cleanName, ...(startPoint ? [startPoint] : [])]
      : ["branch", cleanName, ...(startPoint ? [startPoint] : [])];
    await git(root, args);
    return { branch: cleanName, checked_out: checkout };
  });
}

export async function checkoutWorkspaceBranch(cwd: string, name: string): Promise<{ branch: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const target = name.trim();
  if (!isSafeGitRef(target)) throw new Error(`无效的分支名称: ${name}`);
  return withRepoGitLock(root, async () => {
    const status = await getWorkspaceGitStatus(root);
    if (status.staged.length > 0 || status.unstaged.length > 0 || status.conflicted.length > 0) {
      throw new Error("当前工作区存在未提交改动，请先提交或暂存（Stash）后再切换分支");
    }
    const localExists = (await runGit(root, ["show-ref", "--verify", "--quiet", `refs/heads/${target}`])).code === 0;
    if (localExists) {
      await git(root, ["checkout", target]);
      return { branch: target };
    }
    const remoteExists = (await runGit(root, ["show-ref", "--verify", "--quiet", `refs/remotes/${target}`])).code === 0;
    if (remoteExists) {
      await git(root, ["checkout", "--track", target]);
      return { branch: await currentBranch(root) };
    }
    throw new Error(`分支不存在: ${target}`);
  });
}

export async function deleteWorkspaceBranch(cwd: string, name: string, force = false): Promise<{ deleted: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const cleanName = await assertValidBranchName(root, name);
  return withRepoGitLock(root, async () => {
    const cur = await currentBranch(root);
    if (cur === cleanName) throw new Error("不能删除当前正在检出的分支");
    await git(root, ["branch", force ? "-D" : "-d", cleanName]);
    return { deleted: cleanName };
  });
}

export async function fetchWorkspace(cwd: string, remote?: string): Promise<{ ok: true; output: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const cleanRemote = remote?.trim();
  if (cleanRemote && !isSafeGitRef(cleanRemote)) throw new Error(`无效的远端名称: ${remote}`);
  return withRepoGitLock(root, async () => {
    const res = await runGit(root, ["fetch", "--prune", ...(cleanRemote ? [cleanRemote] : ["--all"])], { timeoutMs: NETWORK_TIMEOUT_MS });
    if (res.code !== 0) throw new Error(`拉取远端信息失败：${(res.stderr || res.stdout).trim()}`);
    return { ok: true, output: (res.stderr || res.stdout).trim() };
  });
}

export async function pullWorkspace(cwd: string, options: { rebase?: boolean } = {}): Promise<{ ok: true; output: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    const status = await getWorkspaceGitStatus(root);
    if (status.staged.length > 0 || status.unstaged.length > 0 || status.conflicted.length > 0) {
      throw new Error("当前工作区存在未提交改动，请先提交或暂存（Stash）后再拉取");
    }
    const args = options.rebase ? ["pull", "--rebase"] : ["pull", "--ff-only"];
    const res = await runGit(root, args, { timeoutMs: NETWORK_TIMEOUT_MS });
    if (res.code !== 0) throw new Error(`拉取失败：${(res.stderr || res.stdout).trim()}`);
    return { ok: true, output: (res.stdout || res.stderr).trim() };
  });
}

export async function pushWorkspace(
  cwd: string,
  options: {
    remote?: string;
    set_upstream?: boolean;
    confirm_force?: { remote_ref: string; expected_oid: string };
  } = {},
): Promise<{ ok: true; branch: string; remote: string; forced: boolean; output: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    const status = await getWorkspaceGitStatus(root);
    if (status.detached || !status.branch || status.branch === "HEAD") {
      throw new Error("当前处于游离 HEAD 状态，请先切换到具名分支后再推送");
    }
    if (status.unborn) {
      throw new Error("当前分支尚无提交记录，无法推送");
    }

    if (status.upstream) {
      const slash = status.upstream.indexOf("/");
      const remoteName = options.remote?.trim() || (slash > 0 ? status.upstream.slice(0, slash) : "origin");
      const remoteBranch = slash > 0 ? status.upstream.slice(slash + 1) : status.branch;
      const fullRemoteRef = `refs/heads/${remoteBranch}`;

      if (status.ahead === 0 && status.behind > 0) {
        throw new GitReviewError("PUSH_DIVERGED", "本地没有新提交且落后于远端，已禁止覆盖远端分支", {
          ahead: status.ahead, behind: status.behind, remote_ref: fullRemoteRef, upstream: status.upstream,
        });
      }

      if (status.behind > 0) {
        const oidRes = await runGit(root, ["rev-parse", "--verify", status.upstream], { timeoutMs: 5_000 });
        const remoteOid = oidRes.code === 0 ? oidRes.stdout.trim() : "";
        if (!options.confirm_force) {
          throw new GitReviewError("PUSH_DIVERGED", `分支与 ${status.upstream} 已分叉（领先 ${status.ahead}、落后 ${status.behind}），请先拉取合并或确认强制推送`, {
            ahead: status.ahead, behind: status.behind, remote_ref: fullRemoteRef, remote_oid: remoteOid, upstream: status.upstream,
          });
        }
        const leaseRef = options.confirm_force.remote_ref.trim();
        const leaseOid = options.confirm_force.expected_oid.trim();
        if (!isSafeGitRef(leaseRef) || !/^[0-9a-fA-F]{7,64}$/.test(leaseOid)) {
          throw new Error("无效的强制推送租约参数");
        }
        const res = await runGit(root, ["push", `--force-with-lease=${leaseRef}:${leaseOid}`, remoteName, `HEAD:${fullRemoteRef}`], { timeoutMs: NETWORK_TIMEOUT_MS });
        if (res.code !== 0) {
          const text = (res.stderr || res.stdout).trim();
          if (/stale info|rejected|fetch first/i.test(text)) {
            throw new GitReviewError("PUSH_LEASE_EXPIRED", "远端分支在确认后发生了更新，强制推送已被安全拦截，请重新拉取后再试", { detail: text });
          }
          throw new Error(`强制推送失败：${text}`);
        }
        return { ok: true, branch: status.branch, remote: remoteName, forced: true, output: (res.stderr || res.stdout).trim() };
      }

      const res = await runGit(root, ["push", remoteName, `HEAD:${fullRemoteRef}`], { timeoutMs: NETWORK_TIMEOUT_MS });
      if (res.code !== 0) {
        const text = (res.stderr || res.stdout).trim();
        if (/non-fast-forward|fetch first|rejected/i.test(text)) {
          const lsRes = await runGit(root, ["ls-remote", remoteName, fullRemoteRef], { timeoutMs: NETWORK_TIMEOUT_MS });
          const remoteOid = lsRes.code === 0 ? (lsRes.stdout.trim().split(/\s+/)[0] ?? "") : "";
          throw new GitReviewError("PUSH_DIVERGED", "远端存在本地尚未拉取的新提交，请先 Fetch/Pull 后再推送", {
            remote_ref: fullRemoteRef, remote_oid: remoteOid, detail: text,
          });
        }
        throw new Error(`推送失败：${text}`);
      }
      return { ok: true, branch: status.branch, remote: remoteName, forced: false, output: (res.stderr || res.stdout).trim() };
    }

    let remoteName = options.remote?.trim();
    if (!remoteName) {
      const remotesRes = await runGit(root, ["remote"], { timeoutMs: 5_000 });
      const remotes = remotesRes.code === 0 ? remotesRes.stdout.split("\n").map((s) => s.trim()).filter(Boolean) : [];
      remoteName = remotes.includes("origin") ? "origin" : remotes[0];
    }
    if (!remoteName) throw new Error("仓库尚未配置任何远端（remote），无法推送");
    if (!isSafeGitRef(remoteName)) throw new Error(`无效的远端名称: ${remoteName}`);
    const args = options.set_upstream === false ? ["push", remoteName, "HEAD"] : ["push", "-u", remoteName, "HEAD"];
    const res = await runGit(root, args, { timeoutMs: NETWORK_TIMEOUT_MS });
    if (res.code !== 0) throw new Error(`推送失败：${(res.stderr || res.stdout).trim()}`);
    return { ok: true, branch: status.branch, remote: remoteName, forced: false, output: (res.stderr || res.stdout).trim() };
  });
}

export async function listWorkspaceStashes(cwd: string): Promise<{ stashes: WorkspaceStashEntry[] }> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) return { stashes: [] };
  const root = realpathSync(cwd);
  const res = await runGit(root, ["stash", "list", "--format=%gd%x1f%gs%x1f%aI"], { timeoutMs: 10_000 });
  if (res.code !== 0 || !res.stdout.trim()) return { stashes: [] };
  const stashes: WorkspaceStashEntry[] = [];
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [ref = "", subject = "", date = ""] = line.split("\x1f");
    const idxMatch = /^stash@\{(\d+)\}$/.exec(ref);
    if (!idxMatch) continue;
    const branchMatch = /^(?:WIP on|On) ([^:]+): (.*)$/.exec(subject);
    stashes.push({
      ref,
      index: Number(idxMatch[1]),
      branch: branchMatch?.[1] ?? "",
      message: branchMatch?.[2] ?? subject,
      date,
    });
  }
  return { stashes };
}

export async function pushWorkspaceStash(cwd: string, message?: string, includeUntracked = true): Promise<{ stashed: boolean; ref?: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    const status = await getWorkspaceGitStatus(root);
    const hasChanges = status.staged.length > 0 || status.unstaged.length > 0 || (includeUntracked && status.untracked.length > 0);
    if (!hasChanges) return { stashed: false };
    const args = ["stash", "push"];
    if (includeUntracked) args.push("-u");
    if (message?.trim()) args.push("-m", message.trim());
    args.push("--", ".", ":!.tomia/runtime");
    const res = await runGit(root, args);
    if (res.code !== 0) throw new Error(`暂存失败：${(res.stderr || res.stdout).trim()}`);
    return { stashed: true, ref: "stash@{0}" };
  });
}

function assertStashRef(ref: string): string {
  const clean = ref.trim();
  if (!/^stash@\{\d+\}$/.test(clean)) throw new Error(`无效的 Stash 引用: ${ref}`);
  return clean;
}

export async function applyWorkspaceStash(cwd: string, ref: string, pop = false): Promise<{ ok: true; ref: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const cleanRef = assertStashRef(ref);
  return withRepoGitLock(root, async () => {
    const res = await runGit(root, ["stash", pop ? "pop" : "apply", cleanRef]);
    if (res.code !== 0) throw new Error(`恢复暂存失败：${(res.stderr || res.stdout).trim()}`);
    return { ok: true, ref: cleanRef };
  });
}

export async function dropWorkspaceStash(cwd: string, ref: string): Promise<{ ok: true; ref: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const cleanRef = assertStashRef(ref);
  return withRepoGitLock(root, async () => {
    const res = await runGit(root, ["stash", "drop", cleanRef]);
    if (res.code !== 0) throw new Error(`删除暂存失败：${(res.stderr || res.stdout).trim()}`);
    return { ok: true, ref: cleanRef };
  });
}

function measureDirBytes(dir: string, limitFiles = 4000): number {
  if (!existsSync(dir)) return 0;
  let total = 0;
  let visited = 0;
  const stack = [dir];
  while (stack.length > 0 && visited < limitFiles) {
    const cur = stack.pop()!;
    let entries;
    try { entries = readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name === ".git" || entry.name === "node_modules" || entry.isSymbolicLink()) continue;
      const full = resolve(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        visited += 1;
        try { total += statSync(full).size; } catch { /* ignore transient file */ }
        if (visited >= limitFiles) break;
      }
    }
  }
  return total;
}

export async function listWorkspaceWorktrees(cwd: string, threads: ThreadRecord[] = []): Promise<{ worktrees: WorkspaceWorktreeEntry[] }> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) return { worktrees: [] };
  const root = realpathSync(cwd);
  const res = await runGit(root, ["worktree", "list", "--porcelain"], { timeoutMs: 10_000 });
  if (res.code !== 0) return { worktrees: [] };

  const threadByCwd = new Map<string, ThreadRecord>();
  for (const t of threads) {
    if (!t.cwd) continue;
    const key = existsSync(t.cwd) ? realpathSync(t.cwd) : resolve(t.cwd);
    threadByCwd.set(key, t);
  }

  const worktrees: WorkspaceWorktreeEntry[] = [];
  let current: WorkspaceWorktreeEntry | null = null;
  let idx = 0;
  const flush = () => {
    if (!current) return;
    const normalized = existsSync(current.path) ? realpathSync(current.path) : resolve(current.path);
    const linked = threadByCwd.get(normalized);
    if (linked) {
      current.thread_id = linked.id;
      current.thread_title = linked.title;
      current.thread_status = linked.status;
    }
    if (!current.is_main && existsSync(current.path)) {
      current.size_bytes = measureDirBytes(current.path);
    }
    worktrees.push(current);
    current = null;
  };

  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) { flush(); continue; }
    if (line.startsWith("worktree ")) {
      flush();
      current = { path: line.slice(9).trim(), is_main: idx === 0 };
      idx += 1;
    } else if (current) {
      if (line.startsWith("HEAD ")) current.head = line.slice(5).trim();
      else if (line.startsWith("branch ")) current.branch = line.slice(7).trim().replace(/^refs\/heads\//, "");
      else if (line === "bare") current.bare = true;
      else if (line === "detached") current.detached = true;
      else if (line.startsWith("prunable")) current.prunable = true;
    }
  }
  flush();
  return { worktrees };
}

export async function pruneWorkspaceWorktrees(
  cwd: string,
  threads: ThreadRecord[],
  options: { paths?: string[]; prune_orphans?: boolean } = {},
): Promise<{ removed: string[]; pruned_branches: string[] }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const { worktrees } = await listWorkspaceWorktrees(root, threads);
  const removed: string[] = [];
  const pruned_branches: string[] = [];
  const requested = options.paths ? new Set(options.paths.map((p) => (existsSync(p) ? realpathSync(p) : resolve(p)))) : null;

  for (const wt of worktrees) {
    if (wt.is_main) continue;
    const norm = existsSync(wt.path) ? realpathSync(wt.path) : resolve(wt.path);
    const isOrphan = !wt.thread_id || wt.thread_status === "ARCHIVED" || Boolean(wt.prunable);
    const shouldRemove = requested ? requested.has(norm) : Boolean(options.prune_orphans && isOrphan);
    if (!shouldRemove) continue;
    const branchToDelete = wt.branch?.startsWith("tomia/thread/") ? wt.branch : undefined;
    try {
      await removeWorktree(root, wt.path, branchToDelete ? { deleteBranch: branchToDelete } : {});
      removed.push(wt.path);
      if (branchToDelete) pruned_branches.push(branchToDelete);
    } catch {
      await runGit(root, ["worktree", "prune"]);
    }
  }
  await withRepoGitLock(root, async () => {
    await runGit(root, ["worktree", "prune"]);
  });
  return { removed, pruned_branches };
}

export async function generateWorkspaceCommitMessage(cwd: string): Promise<{ message: string; source: "staged" | "unstaged"; file_count: number }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  const status = await getWorkspaceGitStatus(root);
  const useStaged = status.staged.length > 0;
  const targetFiles = useStaged ? status.staged : [...status.unstaged, ...status.untracked];
  if (!targetFiles.length) throw new Error("当前没有可生成提交说明的改动");

  const diffRes = await getWorkspaceFileDiff(root, "", "project", { source: useStaged ? "staged" : "unstaged" });
  const logRes = await runGit(root, ["log", "-n5", "--pretty=format:%s"], { timeoutMs: 5_000 });
  const recent = logRes.code === 0 ? logRes.stdout.split("\n").filter(Boolean) : [];
  const usesConventional = recent.length === 0 || recent.some((line) => /^(feat|fix|chore|docs|refactor|test|style|perf|build|ci)(\(.+\))?:/i.test(line));

  const paths = targetFiles.map((f) => f.path);
  const allDocs = paths.every((p) => /\.(md|mdx|txt|rst)$/i.test(p) || p.startsWith("docs/"));
  const allTests = paths.every((p) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[a-z]+$/i.test(p));
  const allConfig = paths.every((p) => /(package\.json|tsconfig|vite\.config|eslint|prettier|\.ya?ml$|\.toml$|\.json$)/i.test(p));
  const allNew = targetFiles.every((f) => f.status === "A" || f.status === "U");
  const allDeleted = targetFiles.every((f) => f.status === "D");
  const hasFixSignal = /\b(fix|bug|guard|prevent|avoid|fallback|null|undefined|error|stale|lock)\b/i.test(diffRes.diff.slice(0, 8000));

  let kind = "chore";
  if (allDocs) kind = "docs";
  else if (allTests) kind = "test";
  else if (allConfig) kind = "chore";
  else if (allNew) kind = "feat";
  else if (hasFixSignal && !allDeleted) kind = "fix";
  else if (targetFiles.some((f) => f.status === "A" || f.status === "U" || f.additions > f.deletions * 2)) kind = "feat";
  else kind = "refactor";

  const topSegments = [...new Set(paths.map((p) => {
    const parts = p.split("/");
    if (parts[0] === "src" && parts.length > 2) return parts[1]!;
    if (parts.length > 1) return parts[0]!;
    return p.replace(/\.[^.]+$/, "");
  }))];
  const scope = topSegments.length === 1 && topSegments[0] && /^[a-zA-Z0-9_-]{1,20}$/.test(topSegments[0]) ? topSegments[0] : "";

  const baseNames = paths.slice(0, 3).map((p) => p.split("/").pop() ?? p);
  const verb = allDeleted ? "remove" : allNew ? "add" : kind === "fix" ? "fix" : "update";
  const summaryTarget = paths.length === 1
    ? paths[0]!
    : paths.length <= 3
      ? baseNames.join(", ")
      : `${baseNames.slice(0, 2).join(", ")} and ${paths.length - 2} more files`;
  const prefix = usesConventional ? `${kind}${scope ? `(${scope})` : ""}: ` : "";
  const message = `${prefix}${verb} ${summaryTarget}`;
  return { message, source: useStaged ? "staged" : "unstaged", file_count: targetFiles.length };
}
