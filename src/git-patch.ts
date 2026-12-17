import { existsSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { git, isGitRepository, literalPathspec, runGit, withRepoGitLock } from "./git.js";
import { getWorkspaceFileDiff, hashDiff } from "./git-review.js";
import { isWithinDirectory } from "./platform.js";
import { resolveSafeRelativePath } from "./workspace.js";

export type GitReviewErrorCode =
  | "STALE_DIFF"
  | "UNSUPPORTED_PATCH"
  | "PUSH_DIVERGED"
  | "PUSH_LEASE_EXPIRED"
  | "REWIND_CONFLICT";

export class GitReviewError extends Error {
  readonly code = -32000;
  readonly data: Record<string, unknown>;

  constructor(readonly errorCode: GitReviewErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = "GitReviewError";
    this.data = { error_code: errorCode, ...extra };
  }
}

export interface HunkPatchInput {
  path: string;
  hunk_index: number;
  diff_hash: string;
  ignore_whitespace?: boolean;
}

interface ExtractedPatch {
  headerLines: string[];
  hunks: string[][];
  isNewFile: boolean;
  isDeletedFile: boolean;
  isBinary: boolean;
}

export function extractPatchHunks(rawDiff: string): ExtractedPatch {
  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const headerLines: string[] = [];
  const hunks: string[][] = [];
  let currentHunk: string[] | null = null;
  let isNewFile = false;
  let isDeletedFile = false;
  let isBinary = false;

  for (const line of lines) {
    if (line.startsWith("@@ ")) {
      currentHunk = [line];
      hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk) {
      if (line.startsWith("new file mode ")) isNewFile = true;
      if (line.startsWith("deleted file mode ")) isDeletedFile = true;
      if (line.startsWith("Binary files ") || line === "GIT binary patch") isBinary = true;
      if (line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ ") || line.startsWith("new file mode ") || line.startsWith("deleted file mode ")) {
        headerLines.push(line);
      }
    } else {
      if (line.startsWith("diff --git ")) break;
      currentHunk.push(line);
    }
  }
  return { headerLines, hunks, isNewFile, isDeletedFile, isBinary };
}

function buildSingleHunkPatch(extracted: ExtractedPatch, hunkIndex: number): string {
  if (extracted.isBinary) {
    throw new GitReviewError("UNSUPPORTED_PATCH", "二进制文件不支持按块操作，请改为按文件操作");
  }
  const hunk = extracted.hunks[hunkIndex];
  if (!hunk) {
    throw new GitReviewError("STALE_DIFF", "目标代码块不存在或已变化，请刷新后重试");
  }
  const headers = extracted.headerLines.filter((line) => line.startsWith("diff --git ") || line.startsWith("--- ") || line.startsWith("+++ "));
  if (!headers.some((l) => l.startsWith("--- ")) || !headers.some((l) => l.startsWith("+++ "))) {
    throw new GitReviewError("UNSUPPORTED_PATCH", "当前变更仅包含权限或重命名元数据，不支持按块操作");
  }
  return `${[...headers, ...hunk].join("\n")}\n`;
}

export async function stageWorkspaceFiles(cwd: string, options: { paths?: string[]; all?: boolean }): Promise<{ staged: boolean; count: number }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    if (options.all) {
      await git(root, ["add", "-A", "--", ".", ":!.tomia/runtime"]);
      return { staged: true, count: -1 };
    }
    const paths = options.paths ?? [];
    if (!paths.length) return { staged: false, count: 0 };
    const specs = paths.map((p) => literalPathspec(resolveSafeRelativePath(root, p).rel));
    await git(root, ["add", "-A", "--", ...specs]);
    return { staged: true, count: specs.length };
  });
}

export async function unstageWorkspaceFiles(cwd: string, options: { paths?: string[]; all?: boolean }): Promise<{ unstaged: boolean; count: number }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    const hasHead = (await runGit(root, ["rev-parse", "--verify", "HEAD"])).code === 0;
    if (options.all) {
      if (hasHead) {
        await git(root, ["reset", "HEAD"]);
      } else {
        await runGit(root, ["rm", "--cached", "-r", "-f", "--", "."]);
      }
      return { unstaged: true, count: -1 };
    }
    const paths = options.paths ?? [];
    if (!paths.length) return { unstaged: false, count: 0 };
    const specs = paths.map((p) => literalPathspec(resolveSafeRelativePath(root, p).rel));
    if (hasHead) {
      await git(root, ["reset", "HEAD", "--", ...specs]);
    } else {
      await runGit(root, ["rm", "--cached", "-f", "--", ...specs]);
    }
    return { unstaged: true, count: specs.length };
  });
}

export async function discardWorkspacePaths(
  cwd: string,
  options: { paths?: string[]; all?: boolean; unstaged_only?: boolean },
): Promise<{ discarded: boolean; count: number }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    const hasHead = (await runGit(root, ["rev-parse", "--verify", "HEAD"])).code === 0;
    let targets: string[] = [];
    if (options.all) {
      const status = await runGit(root, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]);
      if (status.code !== 0) throw new Error(status.stderr || "无法读取工作区状态");
      const tokens = status.stdout.split("\0");
      for (let i = 0; i < tokens.length; i += 1) {
        const tok = tokens[i]!;
        if (!tok) continue;
        if (tok.startsWith("? ")) {
          const p = tok.slice(2);
          if (p && !p.startsWith(".tomia/runtime/")) targets.push(p);
        } else if (tok.startsWith("1 ")) {
          const parts = tok.split(" ");
          const xy = parts[1] ?? "..";
          const path = parts.slice(8).join(" ");
          if (path && !path.startsWith(".tomia/runtime/") && (!options.unstaged_only || xy[1] !== ".")) targets.push(path);
        } else if (tok.startsWith("2 ")) {
          const parts = tok.split(" ");
          const xy = parts[1] ?? "..";
          const path = parts.slice(9).join(" ");
          i += 1;
          if (path && !path.startsWith(".tomia/runtime/") && (!options.unstaged_only || xy[1] !== ".")) targets.push(path);
        }
      }
    } else {
      targets = (options.paths ?? []).map((p) => resolveSafeRelativePath(root, p).rel);
    }

    let discardedCount = 0;
    for (const rel of targets) {
      const { candidate } = resolveSafeRelativePath(root, rel);
      const spec = literalPathspec(rel);
      const st = await runGit(root, ["status", "--porcelain=v2", "-z", "--", spec]);
      if (st.code !== 0 || !st.stdout.trim()) continue;
      if (options.unstaged_only) {
        const inIndex = (await runGit(root, ["ls-files", "--error-unmatch", "--", spec])).code === 0;
        if (inIndex) {
          await git(root, ["checkout", "--", spec]);
          discardedCount += 1;
        } else if (existsSync(candidate)) {
          const realTarget = realpathSync(candidate);
          if (!isWithinDirectory(root, realTarget)) throw new Error("禁止删除工作区外文件");
          if (statSync(realTarget).isFile()) {
            unlinkSync(realTarget);
            discardedCount += 1;
          }
        }
      } else {
        if (hasHead) await runGit(root, ["reset", "HEAD", "--", spec]);
        else await runGit(root, ["rm", "--cached", "-f", "--", spec]);
        const trackedInHead = hasHead && (await runGit(root, ["cat-file", "-e", `HEAD:${rel}`])).code === 0;
        if (trackedInHead) {
          await git(root, ["checkout", "HEAD", "--", spec]);
          discardedCount += 1;
        } else if (existsSync(candidate)) {
          const realTarget = realpathSync(candidate);
          if (!isWithinDirectory(root, realTarget)) throw new Error("禁止删除工作区外文件");
          if (statSync(realTarget).isFile()) {
            unlinkSync(realTarget);
            discardedCount += 1;
          }
        }
      }
    }
    return { discarded: discardedCount > 0, count: discardedCount };
  });
}

async function applyHunkMutation(
  cwd: string,
  action: "stage" | "unstage" | "discard",
  input: HunkPatchInput,
): Promise<{ ok: true; path: string; hunk_index: number }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const { root, rel, candidate } = resolveSafeRelativePath(cwd, input.path);
  return withRepoGitLock(root, async () => {
    const source = action === "unstage" ? "staged" : "unstaged";
    const freshView = await getWorkspaceFileDiff(root, "", "project", {
      file: rel,
      source,
      ...(input.ignore_whitespace ? { ignore_whitespace: true } : {}),
    });
    if (freshView.diff_hash !== input.diff_hash) {
      throw new GitReviewError("STALE_DIFF", "文件改动已过期，请刷新后重试", {
        path: rel,
        expected_hash: input.diff_hash,
        actual_hash: freshView.diff_hash,
      });
    }

    const rawDiffRes = input.ignore_whitespace
      ? await getWorkspaceFileDiff(root, "", "project", { file: rel, source })
      : freshView;
    const extracted = extractPatchHunks(rawDiffRes.diff);
    if (extracted.isBinary) {
      throw new GitReviewError("UNSUPPORTED_PATCH", "二进制文件不支持按块操作，请改为按文件操作");
    }

    const spec = literalPathspec(rel);
    if (action === "unstage" && extracted.isNewFile && extracted.hunks.length <= 1) {
      const hasHead = (await runGit(root, ["rev-parse", "--verify", "HEAD"])).code === 0;
      if (hasHead) await git(root, ["reset", "HEAD", "--", spec]);
      else await runGit(root, ["rm", "--cached", "-f", "--", spec]);
      return { ok: true, path: rel, hunk_index: input.hunk_index };
    }
    if (action === "stage" && extracted.isNewFile && extracted.hunks.length <= 1) {
      await git(root, ["add", "--", spec]);
      return { ok: true, path: rel, hunk_index: input.hunk_index };
    }
    if (action === "discard" && extracted.isNewFile && extracted.hunks.length <= 1) {
      const inIndex = (await runGit(root, ["ls-files", "--error-unmatch", "--", spec])).code === 0;
      if (!inIndex && existsSync(candidate)) {
        const realTarget = realpathSync(candidate);
        if (isWithinDirectory(root, realTarget) && statSync(realTarget).isFile()) unlinkSync(realTarget);
        return { ok: true, path: rel, hunk_index: input.hunk_index };
      }
    }

    const patch = buildSingleHunkPatch(extracted, input.hunk_index);
    const applyArgs = action === "stage"
      ? ["apply", "--cached", "--unidiff-zero", "--whitespace=nowarn", "-"]
      : action === "unstage"
        ? ["apply", "--cached", "-R", "--unidiff-zero", "--whitespace=nowarn", "-"]
        : ["apply", "-R", "--unidiff-zero", "--whitespace=nowarn", "-"];
    const applied = await runGit(root, applyArgs, { limits: { stdin: patch } });
    if (applied.code !== 0) {
      throw new GitReviewError("UNSUPPORTED_PATCH", `应用代码块失败：${(applied.stderr || applied.stdout).trim()}`);
    }
    return { ok: true, path: rel, hunk_index: input.hunk_index };
  });
}

export function stageWorkspaceHunk(cwd: string, input: HunkPatchInput): Promise<{ ok: true; path: string; hunk_index: number }> {
  return applyHunkMutation(cwd, "stage", input);
}

export function unstageWorkspaceHunk(cwd: string, input: HunkPatchInput): Promise<{ ok: true; path: string; hunk_index: number }> {
  return applyHunkMutation(cwd, "unstage", input);
}

export function discardWorkspaceHunk(cwd: string, input: HunkPatchInput): Promise<{ ok: true; path: string; hunk_index: number }> {
  return applyHunkMutation(cwd, "discard", input);
}

export { hashDiff };
