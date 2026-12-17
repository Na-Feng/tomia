import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { detectImageMime, MAX_IMAGE_BYTES } from "./artifacts.js";
import { git, isGitRepository, literalPathspec, resolveGitDir, runGit, runGitBuffer } from "./git.js";
import { isWithinDirectory } from "./platform.js";
import type {
  WorkspaceBranchCandidate,
  WorkspaceBranchDiffResult,
  WorkspaceCommitDetail,
  WorkspaceDiffResult,
  WorkspaceFileChange,
  WorkspaceGitStatus,
  WorkspaceImageDiffResult,
  WorkspaceImageDiffSide,
  WorkspaceMode,
} from "./types.js";

export const MAX_DIFF_CHARS = 512_000;
export const MAX_UNTRACKED_DIFF_BYTES = 4 * 1024 * 1024;
const NUL_SNIFF_BYTES = 8192;
const DIFF_MAX_STDOUT_BYTES = 16 * 1024 * 1024;

export function hashDiff(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function isInternalIgnoredPath(file: string): boolean {
  return !file || file === ".tomia/runtime" || file.startsWith(".tomia/runtime/");
}

function mapStatusChar(ch: string): WorkspaceFileChange["status"] {
  if (ch === "A") return "A";
  if (ch === "D") return "D";
  if (ch === "R") return "R";
  if (ch === "C") return "C";
  if (ch === "T") return "T";
  if (ch === "U") return "U";
  return "M";
}

function splitFields(line: string, count: number): { fields: string[]; rest: string } {
  const fields: string[] = [];
  let pos = 0;
  for (let i = 0; i < count; i += 1) {
    const space = line.indexOf(" ", pos);
    if (space < 0) return { fields, rest: "" };
    fields.push(line.slice(pos, space));
    pos = space + 1;
  }
  return { fields, rest: line.slice(pos) };
}

export interface ParsedNumstatEntry {
  additions: number;
  deletions: number;
  binary: boolean;
  old_path?: string;
}

export function parseNumstatZ(stdout: string): Map<string, ParsedNumstatEntry> {
  const map = new Map<string, ParsedNumstatEntry>();
  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token) continue;
    const tab1 = token.indexOf("\t");
    if (tab1 < 0) continue;
    const tab2 = token.indexOf("\t", tab1 + 1);
    if (tab2 < 0) continue;
    const addRaw = token.slice(0, tab1);
    const delRaw = token.slice(tab1 + 1, tab2);
    const rest = token.slice(tab2 + 1);
    const binary = addRaw === "-" && delRaw === "-";
    const additions = binary ? 0 : Number(addRaw) || 0;
    const deletions = binary ? 0 : Number(delRaw) || 0;
    if (rest === "") {
      const oldPath = tokens[i++] ?? "";
      const newPath = tokens[i++] ?? "";
      if (newPath) map.set(newPath, { additions, deletions, binary, ...(oldPath ? { old_path: oldPath } : {}) });
    } else {
      map.set(rest, { additions, deletions, binary });
    }
  }
  return map;
}

export function parseNameStatusZ(stdout: string): Array<{ path: string; old_path?: string; status: WorkspaceFileChange["status"] }> {
  const out: Array<{ path: string; old_path?: string; status: WorkspaceFileChange["status"] }> = [];
  const tokens = stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const code = tokens[i++];
    if (!code) continue;
    const ch = code[0] ?? "M";
    if (ch === "R" || ch === "C") {
      const oldPath = tokens[i++] ?? "";
      const newPath = tokens[i++] ?? "";
      if (newPath) out.push({ path: newPath, ...(oldPath ? { old_path: oldPath } : {}), status: ch });
    } else {
      const path = tokens[i++] ?? "";
      if (path) out.push({ path, status: mapStatusChar(ch) });
    }
  }
  return out;
}

function inspectUntrackedFile(root: string, relPath: string): { size: number; binary: boolean; too_large: boolean; lines: number } {
  const candidate = resolve(root, relPath);
  if (!isWithinDirectory(root, candidate)) return { size: 0, binary: false, too_large: false, lines: 0 };
  try {
    const st = lstatSync(candidate);
    if (st.isSymbolicLink() || !st.isFile()) return { size: 0, binary: false, too_large: false, lines: 0 };
    const size = st.size;
    if (size === 0) return { size: 0, binary: false, too_large: false, lines: 0 };
    const sniffLen = Math.min(size, NUL_SNIFF_BYTES);
    const buf = Buffer.allocUnsafe(sniffLen);
    const fd = openSync(candidate, "r");
    let bytesRead = 0;
    try {
      bytesRead = readSync(fd, buf, 0, sniffLen, 0);
    } finally {
      closeSync(fd);
    }
    const binary = buf.subarray(0, bytesRead).includes(0);
    if (binary) return { size, binary: true, too_large: false, lines: 0 };
    if (size > MAX_UNTRACKED_DIFF_BYTES) return { size, binary: false, too_large: true, lines: 0 };
    const text = readFileSync(candidate, "utf8");
    const lines = text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
    return { size, binary: false, too_large: false, lines: Math.max(0, lines) };
  } catch {
    return { size: 0, binary: false, too_large: false, lines: 0 };
  }
}

async function detectInProgressOperations(cwd: string): Promise<string[]> {
  const gitDir = await resolveGitDir(cwd);
  if (!gitDir) return [];
  const ops: string[] = [];
  if (existsSync(resolve(gitDir, "MERGE_HEAD"))) ops.push("merge");
  if (existsSync(resolve(gitDir, "rebase-merge")) || existsSync(resolve(gitDir, "rebase-apply"))) ops.push("rebase");
  if (existsSync(resolve(gitDir, "CHERRY_PICK_HEAD"))) ops.push("cherry-pick");
  if (existsSync(resolve(gitDir, "REVERT_HEAD"))) ops.push("revert");
  return ops;
}

export async function getWorkspaceGitStatus(cwd: string, baseCommit = "", mode: WorkspaceMode = "project"): Promise<WorkspaceGitStatus> {
  const empty: WorkspaceGitStatus = {
    branch: "", ahead: 0, behind: 0, detached: false, unborn: false, in_progress: [],
    staged: [], unstaged: [], untracked: [], conflicted: [], files: [],
  };
  if (mode === "none" || !existsSync(cwd) || !await isGitRepository(cwd)) return empty;
  const root = realpathSync(cwd);
  const [statusRes, stagedNumRes, unstagedNumRes, inProgress] = await Promise.all([
    runGit(root, ["status", "--porcelain=v2", "-z", "--branch", "--renames", "--untracked-files=all"], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    runGit(root, ["diff", "--cached", "--numstat", "-z", "-M"], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    runGit(root, ["diff", "--numstat", "-z", "-M"], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    detectInProgressOperations(root),
  ]);
  if (statusRes.code !== 0) return empty;

  const stagedNums = stagedNumRes.code === 0 ? parseNumstatZ(stagedNumRes.stdout) : new Map<string, ParsedNumstatEntry>();
  const unstagedNums = unstagedNumRes.code === 0 ? parseNumstatZ(unstagedNumRes.stdout) : new Map<string, ParsedNumstatEntry>();

  let branch = "";
  let upstream: string | undefined;
  let ahead = 0;
  let behind = 0;
  let detached = false;
  let unborn = false;

  const staged: WorkspaceFileChange[] = [];
  const unstaged: WorkspaceFileChange[] = [];
  const untracked: WorkspaceFileChange[] = [];
  const conflicted: WorkspaceFileChange[] = [];

  const tokens = statusRes.stdout.split("\0");
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i++];
    if (!token) continue;
    if (token.startsWith("# branch.oid ")) {
      if (token.slice(13) === "(initial)") unborn = true;
      continue;
    }
    if (token.startsWith("# branch.head ")) {
      const head = token.slice(14);
      if (head === "(detached)") { detached = true; branch = "HEAD"; }
      else branch = head;
      continue;
    }
    if (token.startsWith("# branch.upstream ")) {
      upstream = token.slice(18);
      continue;
    }
    if (token.startsWith("# branch.ab ")) {
      const m = /^\+(\d+) -(\d+)$/.exec(token.slice(12));
      if (m) { ahead = Number(m[1]) || 0; behind = Number(m[2]) || 0; }
      continue;
    }
    if (token.startsWith("? ")) {
      const path = token.slice(2);
      if (isInternalIgnoredPath(path)) continue;
      const meta = inspectUntrackedFile(root, path);
      untracked.push({
        path, status: "U", source: "untracked", additions: meta.lines, deletions: 0,
        ...(meta.binary ? { binary: true } : {}),
        ...(meta.too_large ? { too_large: true } : {}),
        ...(meta.size > 0 ? { size: meta.size } : {}),
      });
      continue;
    }
    if (token.startsWith("1 ")) {
      const { fields, rest: path } = splitFields(token, 8);
      if (isInternalIgnoredPath(path)) continue;
      const xy = fields[1] ?? "..";
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        const stat = stagedNums.get(path);
        staged.push({
          path, status: mapStatusChar(x), source: "staged",
          additions: stat?.additions ?? 0, deletions: stat?.deletions ?? 0,
          ...(stat?.binary ? { binary: true } : {}),
        });
      }
      if (y !== ".") {
        const stat = unstagedNums.get(path);
        unstaged.push({
          path, status: mapStatusChar(y), source: "unstaged",
          additions: stat?.additions ?? 0, deletions: stat?.deletions ?? 0,
          ...(stat?.binary ? { binary: true } : {}),
        });
      }
      continue;
    }
    if (token.startsWith("2 ")) {
      const { fields, rest: path } = splitFields(token, 9);
      const oldPath = tokens[i++] ?? "";
      if (isInternalIgnoredPath(path)) continue;
      const xy = fields[1] ?? "..";
      const x = xy[0] ?? ".";
      const y = xy[1] ?? ".";
      if (x !== ".") {
        const stat = stagedNums.get(path);
        staged.push({
          path, ...(oldPath ? { old_path: oldPath } : {}), status: mapStatusChar(x), source: "staged",
          additions: stat?.additions ?? 0, deletions: stat?.deletions ?? 0,
          ...(stat?.binary ? { binary: true } : {}),
        });
      }
      if (y !== ".") {
        const stat = unstagedNums.get(path);
        unstaged.push({
          path, ...(oldPath ? { old_path: oldPath } : {}), status: mapStatusChar(y), source: "unstaged",
          additions: stat?.additions ?? 0, deletions: stat?.deletions ?? 0,
          ...(stat?.binary ? { binary: true } : {}),
        });
      }
      continue;
    }
    if (token.startsWith("u ")) {
      const { rest: path } = splitFields(token, 10);
      if (isInternalIgnoredPath(path)) continue;
      conflicted.push({ path, status: "!", source: "conflicted", additions: 0, deletions: 0 });
    }
  }

  const sortByPath = (list: WorkspaceFileChange[]) => list.sort((a, b) => a.path.localeCompare(b.path));
  sortByPath(staged);
  sortByPath(unstaged);
  sortByPath(untracked);
  sortByPath(conflicted);

  const merged = new Map<string, WorkspaceFileChange>();
  for (const item of [...staged, ...unstaged, ...untracked, ...conflicted]) {
    const prev = merged.get(item.path);
    if (!prev) {
      merged.set(item.path, { ...item });
    } else {
      merged.set(item.path, {
        ...prev,
        status: item.status === "!" ? "!" : prev.status,
        additions: prev.additions + item.additions,
        deletions: prev.deletions + item.deletions,
        ...(item.old_path && !prev.old_path ? { old_path: item.old_path } : {}),
        ...(item.binary || prev.binary ? { binary: true } : {}),
        ...(item.too_large || prev.too_large ? { too_large: true } : {}),
      });
    }
  }

  if (mode === "worktree" && baseCommit) {
    const [wtStatusRes, wtNumRes] = await Promise.all([
      runGit(root, ["diff", "--name-status", "-z", "-M", baseCommit], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
      runGit(root, ["diff", "--numstat", "-z", "-M", baseCommit], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    ]);
    if (wtStatusRes.code === 0) {
      const wtNums = wtNumRes.code === 0 ? parseNumstatZ(wtNumRes.stdout) : new Map<string, ParsedNumstatEntry>();
      for (const entry of parseNameStatusZ(wtStatusRes.stdout)) {
        if (isInternalIgnoredPath(entry.path) || merged.has(entry.path)) continue;
        const stat = wtNums.get(entry.path);
        merged.set(entry.path, {
          path: entry.path,
          ...(entry.old_path ? { old_path: entry.old_path } : {}),
          status: entry.status,
          source: "branch",
          additions: stat?.additions ?? 0,
          deletions: stat?.deletions ?? 0,
          ...(stat?.binary ? { binary: true } : {}),
        });
      }
    }
  }

  const files = [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
  return {
    branch, ...(upstream ? { upstream } : {}), ahead, behind, detached, unborn,
    in_progress: inProgress, staged, unstaged, untracked, conflicted, files,
  };
}

function buildUntrackedDiff(root: string, file: string): WorkspaceDiffResult {
  const safePath = resolve(root, file);
  if (!isWithinDirectory(root, safePath)) return { diff: "", diff_hash: hashDiff("") };
  const meta = inspectUntrackedFile(root, file);
  if (meta.binary) {
    const diff = `diff --git a/${file} b/${file}\nnew file mode 100644\nBinary files /dev/null and b/${file} differ\n`;
    return { diff, diff_hash: hashDiff(diff), binary: true, size: meta.size };
  }
  if (meta.too_large) {
    return { diff: "", diff_hash: hashDiff(""), too_large: true, size: meta.size };
  }
  try {
    const content = readFileSync(safePath, "utf8");
    const rawLines = content.endsWith("\n") ? content.slice(0, -1).split("\n") : content.split("\n");
    const body = rawLines.length === 1 && rawLines[0] === "" && content === ""
      ? ""
      : `@@ -0,0 +1,${rawLines.length} @@\n${rawLines.map((line) => `+${line}`).join("\n")}\n`;
    const full = `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n${body}`;
    const diffHash = hashDiff(full);
    const truncated = full.length > MAX_DIFF_CHARS;
    return {
      diff: truncated ? `${full.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated at 512KB)` : full,
      diff_hash: diffHash,
      truncated,
      size: meta.size,
    };
  } catch {
    return { diff: "", diff_hash: hashDiff("") };
  }
}

function finalizeDiff(raw: string): WorkspaceDiffResult {
  const diff_hash = hashDiff(raw);
  const binary = /^Binary files .+ differ$/m.test(raw) || /^GIT binary patch$/m.test(raw);
  const truncated = raw.length > MAX_DIFF_CHARS;
  return {
    diff: truncated ? `${raw.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated at 512KB)` : raw,
    diff_hash,
    ...(binary ? { binary: true } : {}),
    ...(truncated ? { truncated: true } : {}),
  };
}

export async function getWorkspaceFileDiff(
  cwd: string,
  baseCommit: string,
  mode: WorkspaceMode,
  options: {
    file?: string;
    source?: "staged" | "unstaged" | "branch" | "auto";
    base_ref?: string;
    ignore_whitespace?: boolean;
  } = {},
): Promise<WorkspaceDiffResult> {
  if (mode === "none" || !existsSync(cwd) || !await isGitRepository(cwd)) {
    return { diff: "", diff_hash: hashDiff("") };
  }
  const root = realpathSync(cwd);
  const source = options.source ?? "auto";
  const file = options.file?.trim() || undefined;
  const wsFlag = options.ignore_whitespace ? ["-w"] : [];
  const pathArgs = file ? ["--", literalPathspec(file)] : [];

  if (source === "staged") {
    const res = await runGit(root, ["diff", "--no-ext-diff", "--unified=3", "-M", "--cached", ...wsFlag, ...pathArgs], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } });
    return finalizeDiff(res.stdout);
  }

  if (source === "unstaged") {
    const res = await runGit(root, ["diff", "--no-ext-diff", "--unified=3", "-M", ...wsFlag, ...pathArgs], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } });
    if (res.stdout || !file) return finalizeDiff(res.stdout);
    return buildUntrackedDiff(root, file);
  }

  if (source === "branch") {
    const bd = await getBranchDiff(root, {
      ...(options.base_ref ? { base_ref: options.base_ref } : baseCommit ? { base_ref: baseCommit } : {}),
      ...(file ? { file } : {}),
      ...(options.ignore_whitespace ? { ignore_whitespace: true } : {}),
    });
    return { diff: bd.diff, diff_hash: bd.diff_hash, ...(bd.truncated ? { truncated: true } : {}) };
  }

  const hasHead = (await runGit(root, ["rev-parse", "--verify", "HEAD"], { timeoutMs: 5_000 })).code === 0;
  const baseRef = mode === "worktree" && baseCommit ? baseCommit : hasHead ? "HEAD" : undefined;
  const args = baseRef
    ? ["diff", "--no-ext-diff", "--unified=3", "-M", ...wsFlag, baseRef, ...pathArgs]
    : ["diff", "--no-ext-diff", "--unified=3", "-M", "--cached", ...wsFlag, ...pathArgs];
  const res = await runGit(root, args, { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } });
  if (res.stdout || !file) return finalizeDiff(res.stdout);
  return buildUntrackedDiff(root, file);
}

export function isSafeGitRef(ref: string): boolean {
  if (!ref || ref.length > 300 || ref.startsWith("-")) return false;
  if (/[\0-\x20\x7f\\]/.test(ref)) return false;
  if (ref.includes("..") || ref.includes("@{") || /[~^:?*[]/.test(ref) || ref.includes("//")) return false;
  if (ref.endsWith("/") || ref.endsWith(".")) return false;
  return true;
}

async function resolveCommitOid(cwd: string, ref: string): Promise<string | undefined> {
  if (!isSafeGitRef(ref) && !/^[0-9a-fA-F]{4,64}$/.test(ref)) return undefined;
  const res = await runGit(cwd, ["rev-parse", "--verify", `${ref}^{commit}`], { timeoutMs: 5_000 });
  if (res.code !== 0) return undefined;
  const oid = res.stdout.trim();
  return /^[0-9a-fA-F]{40,64}$/.test(oid) ? oid : undefined;
}

function candidatePriority(candidate: WorkspaceBranchCandidate): number {
  if (candidate.kind === "remote-default") return 0;
  if (candidate.ref === "origin/main") return 1;
  if (candidate.ref === "origin/master") return 2;
  if (candidate.ref === "main") return 3;
  if (candidate.ref === "master") return 4;
  if (candidate.kind === "upstream") return 5;
  if (candidate.kind === "local") return 6;
  return 7;
}

export async function listBranchBaseCandidates(cwd: string): Promise<WorkspaceBranchCandidate[]> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) return [];
  const root = realpathSync(cwd);
  const [headBranchRes, upstreamRes, originHeadRes, refsRes] = await Promise.all([
    runGit(root, ["rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: 5_000 }),
    runGit(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], { timeoutMs: 5_000 }),
    runGit(root, ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], { timeoutMs: 5_000 }),
    runGit(root, ["for-each-ref", "--format=%(refname)%1f%(refname:short)%1f%(objectname)", "refs/heads", "refs/remotes"], { timeoutMs: 10_000 }),
  ]);
  const currentHead = headBranchRes.code === 0 ? headBranchRes.stdout.trim() : "";
  const upstream = upstreamRes.code === 0 ? upstreamRes.stdout.trim() : "";
  const originHead = originHeadRes.code === 0 ? originHeadRes.stdout.trim().replace(/^refs\/remotes\//, "") : "";
  const map = new Map<string, WorkspaceBranchCandidate>();

  if (originHead) {
    const oid = await resolveCommitOid(root, `refs/remotes/${originHead}`);
    if (oid) map.set(originHead, { ref: originHead, kind: "remote-default", oid, is_default: true });
  }
  if (refsRes.code === 0) {
    for (const line of refsRes.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [full = "", short = "", oid = ""] = line.split("\x1f");
      if (!full || !short || !oid || full.endsWith("/HEAD") || short.endsWith("/HEAD")) continue;
      const isLocal = full.startsWith("refs/heads/");
      if (isLocal && short === currentHead) continue;
      if (map.has(short)) continue;
      const isDefault = short === originHead || short === "origin/main" || short === "origin/master" || short === "main" || short === "master";
      map.set(short, {
        ref: short,
        kind: isLocal ? "local" : "remote",
        oid,
        ...(isDefault ? { is_default: true } : {}),
      });
    }
  }
  if (upstream && !map.has(upstream)) {
    const oid = await resolveCommitOid(root, `refs/remotes/${upstream}`) ?? await resolveCommitOid(root, upstream);
    if (oid) map.set(upstream, { ref: upstream, kind: "upstream", oid });
  }
  return [...map.values()].sort((a, b) => candidatePriority(a) - candidatePriority(b) || a.ref.localeCompare(b.ref));
}

export async function getBranchDiff(
  cwd: string,
  options: { base_ref?: string; file?: string; ignore_whitespace?: boolean } = {},
): Promise<WorkspaceBranchDiffResult> {
  const empty: WorkspaceBranchDiffResult = {
    base_ref: null, merge_base: null, head: null, candidates: [], files: [], diff: "", diff_hash: hashDiff(""),
  };
  if (!existsSync(cwd) || !await isGitRepository(cwd)) return empty;
  const root = realpathSync(cwd);
  const candidates = await listBranchBaseCandidates(root);
  const head = await resolveCommitOid(root, "HEAD");
  if (!head) return { ...empty, candidates, warning: "当前分支尚无提交记录" };

  let baseRef: string | null = null;
  let baseOid: string | undefined;
  let warning: string | undefined;

  if (options.base_ref?.trim()) {
    const requested = options.base_ref.trim();
    baseOid = await resolveCommitOid(root, requested)
      ?? await resolveCommitOid(root, `refs/remotes/${requested}`)
      ?? await resolveCommitOid(root, `refs/heads/${requested}`);
    if (baseOid) {
      baseRef = requested;
    } else {
      warning = `基准分支 ${requested} 不存在，已回退默认基准`;
    }
  }
  if (!baseOid) {
    const picked = candidates.find((c) => c.kind !== "upstream") ?? candidates[0];
    if (!picked) return { ...empty, head, candidates, warning: "未找到可对比的基准分支" };
    baseRef = picked.ref;
    baseOid = picked.oid;
  }

  const mbRes = await runGit(root, ["merge-base", baseOid, head], { timeoutMs: 10_000 });
  if (mbRes.code !== 0 || !mbRes.stdout.trim()) {
    return { ...empty, base_ref: baseRef, head, candidates, warning: `无法找到 ${baseRef} 与 HEAD 的共同祖先` };
  }
  const mergeBase = mbRes.stdout.trim();
  const wsFlag = options.ignore_whitespace ? ["-w"] : [];
  const file = options.file?.trim() || undefined;
  const pathArgs = file ? ["--", literalPathspec(file)] : [];

  const [statusRes, numstatRes, diffRes] = await Promise.all([
    runGit(root, ["diff", "--name-status", "-z", "-M", mergeBase, head], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    runGit(root, ["diff", "--numstat", "-z", "-M", ...wsFlag, mergeBase, head], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    runGit(root, ["diff", "--no-ext-diff", "--unified=3", "-M", ...wsFlag, mergeBase, head, ...pathArgs], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
  ]);

  const numMap = numstatRes.code === 0 ? parseNumstatZ(numstatRes.stdout) : new Map<string, ParsedNumstatEntry>();
  const files: WorkspaceFileChange[] = [];
  if (statusRes.code === 0) {
    for (const entry of parseNameStatusZ(statusRes.stdout)) {
      if (isInternalIgnoredPath(entry.path)) continue;
      const stat = numMap.get(entry.path);
      files.push({
        path: entry.path,
        ...(entry.old_path ? { old_path: entry.old_path } : {}),
        status: entry.status,
        source: "branch",
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        ...(stat?.binary ? { binary: true } : {}),
      });
    }
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  const finalized = finalizeDiff(diffRes.stdout);
  return {
    base_ref: baseRef,
    merge_base: mergeBase,
    head,
    candidates,
    files,
    diff: finalized.diff,
    diff_hash: finalized.diff_hash,
    ...(finalized.truncated ? { truncated: true } : {}),
    ...(warning ? { warning } : {}),
  };
}

export async function getCommitDetail(cwd: string, hash: string, file?: string): Promise<WorkspaceCommitDetail> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const ref = hash.trim();
  if (!/^[0-9a-fA-F]{4,64}$/.test(ref)) throw new Error(`无效的提交哈希: ${hash}`);
  const root = realpathSync(cwd);
  const safeFile = file?.trim() ? file.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") : undefined;
  if (safeFile && (safeFile.startsWith("/") || /^[A-Za-z]:/.test(safeFile) || safeFile.split("/").includes(".."))) {
    throw new Error("无效的工作区相对路径");
  }
  const metaRaw = await git(root, ["show", "-s", "--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s", ref]);
  const [fullHash, short_hash, author, date, ...subjectParts] = metaRaw.split("\x1f");
  const [statusRes, numstatRes, diffRes] = await Promise.all([
    runGit(root, ["show", "--name-status", "-z", "-M", "--format=", ref], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    runGit(root, ["show", "--numstat", "-z", "-M", "--format=", ref], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
    runGit(root, ["show", "--no-ext-diff", "--unified=3", "-M", "--format=", ref, ...(safeFile ? ["--", literalPathspec(safeFile)] : [])], { limits: { maxStdoutBytes: DIFF_MAX_STDOUT_BYTES } }),
  ]);
  const numMap = numstatRes.code === 0 ? parseNumstatZ(numstatRes.stdout) : new Map<string, ParsedNumstatEntry>();
  const files: WorkspaceFileChange[] = [];
  if (statusRes.code === 0) {
    for (const entry of parseNameStatusZ(statusRes.stdout)) {
      const stat = numMap.get(entry.path);
      files.push({
        path: entry.path,
        ...(entry.old_path ? { old_path: entry.old_path } : {}),
        status: entry.status,
        source: "commit",
        additions: stat?.additions ?? 0,
        deletions: stat?.deletions ?? 0,
        ...(stat?.binary ? { binary: true } : {}),
      });
    }
  }
  const finalized = finalizeDiff(diffRes.stdout);
  return {
    hash: fullHash || ref,
    short_hash: short_hash || ref.slice(0, 7),
    author: author ?? "",
    date: date ?? "",
    subject: subjectParts.join("\x1f").trim(),
    files,
    diff: finalized.diff,
  };
}

function encodeImageSide(bytes: Buffer, path: string): WorkspaceImageDiffSide | undefined {
  if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return undefined;
  const raster = detectImageMime(bytes);
  let mime: string | undefined = raster;
  if (!mime && path.toLowerCase().endsWith(".svg") && bytes.subarray(0, 1024).toString("utf8").includes("<svg")) {
    mime = "image/svg+xml";
  }
  if (!mime) return undefined;
  return { data_url: `data:${mime};base64,${bytes.toString("base64")}`, mime, size: bytes.length };
}

async function readGitBlobImage(root: string, spec: string, path: string): Promise<WorkspaceImageDiffSide | undefined> {
  const res = await runGitBuffer(root, ["show", spec], { timeoutMs: 10_000, limits: { maxStdoutBytes: MAX_IMAGE_BYTES + 1024 } });
  if (res.code !== 0) return undefined;
  return encodeImageSide(res.stdout, path);
}

function readWorktreeImageSide(root: string, relPath: string): WorkspaceImageDiffSide | undefined {
  const candidate = resolve(root, relPath);
  if (!existsSync(candidate)) return undefined;
  const absolute = realpathSync(candidate);
  if (!isWithinDirectory(root, absolute)) return undefined;
  try {
    const raw = readFileSync(absolute);
    return encodeImageSide(raw, relPath);
  } catch {
    return undefined;
  }
}

export async function readWorkspaceImageDiff(
  cwd: string,
  relPath: string,
  options: { source?: "staged" | "unstaged" | "branch" | "commit"; base_ref?: string; commit?: string; old_path?: string } = {},
): Promise<WorkspaceImageDiffResult> {
  if (!existsSync(cwd) || !await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const clean = relPath.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean.startsWith("/") || /^[A-Za-z]:/.test(clean) || clean.split("/").includes("..")) {
    throw new Error("无效的工作区相对路径");
  }
  const root = realpathSync(cwd);
  const oldRel = options.old_path?.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "") || clean;
  const source = options.source ?? "unstaged";

  let oldSide: WorkspaceImageDiffSide | undefined;
  let newSide: WorkspaceImageDiffSide | undefined;

  if (source === "staged") {
    oldSide = await readGitBlobImage(root, `HEAD:${oldRel}`, oldRel);
    newSide = await readGitBlobImage(root, `:${clean}`, clean);
  } else if (source === "commit" && options.commit && /^[0-9a-fA-F]{4,64}$/.test(options.commit)) {
    oldSide = await readGitBlobImage(root, `${options.commit}^:${oldRel}`, oldRel);
    newSide = await readGitBlobImage(root, `${options.commit}:${clean}`, clean);
  } else if (source === "branch") {
    const baseRef = options.base_ref?.trim();
    const head = await resolveCommitOid(root, "HEAD");
    const baseOid = baseRef ? await resolveCommitOid(root, baseRef) : undefined;
    if (baseOid && head) {
      const mbRes = await runGit(root, ["merge-base", baseOid, head], { timeoutMs: 5_000 });
      const mb = mbRes.code === 0 ? mbRes.stdout.trim() : baseOid;
      oldSide = await readGitBlobImage(root, `${mb}:${oldRel}`, oldRel);
    }
    newSide = await readGitBlobImage(root, `HEAD:${clean}`, clean);
  } else {
    oldSide = await readGitBlobImage(root, `:${oldRel}`, oldRel) ?? await readGitBlobImage(root, `HEAD:${oldRel}`, oldRel);
    newSide = readWorktreeImageSide(root, clean);
  }

  return { path: clean, ...(oldSide ? { old: oldSide } : {}), ...(newSide ? { new: newSide } : {}) };
}
