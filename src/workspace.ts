import { createHash, randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve, win32 } from "node:path";
import { commitAll, currentBranch, currentCommit, git, isGitRepository, literalPathspec, resolveGitIdentityArgs, runGit, withRepoGitLock } from "./git.js";
import { getCommitDetail, getWorkspaceFileDiff, getWorkspaceGitStatus } from "./git-review.js";
import { detectImageMime, MAX_IMAGE_BYTES } from "./artifacts.js";
import { isWithinDirectory, relativeWithinDirectory } from "./platform.js";
import type { ImageMimeType, ThreadRecord, WorkspaceCommitDetail, WorkspaceCommitEntry, WorkspaceDiffResult, WorkspaceGitStatus, WorkspaceMode, WorkspaceTreeEntry } from "./types.js";

export const MAX_EDITABLE_FILE_BYTES = 1_024 * 1_024;
const MAX_PREVIEW_CHARS = 256_000;

export type FileLineEnding = "crlf" | "lf" | "none";

export interface WorkspaceFileReadResult {
  path: string;
  content: string;
  truncated: boolean;
  line_count: number;
  etag: string;
  mtime_ms: number;
  size: number;
  line_ending: FileLineEnding;
  editable: boolean;
  readonly: boolean;
}

export interface WorkspaceFileWriteResult {
  path: string;
  etag: string;
  mtime_ms: number;
  size: number;
  line_count: number;
  line_ending: FileLineEnding;
}

export interface WorkspaceFileConflictData {
  kind: "file_conflict";
  path: string;
  disk_etag: string;
  disk_mtime_ms: number;
  disk_content: string;
  disk_line_ending: FileLineEnding;
}

export class WorkspaceFileConflictError extends Error {
  readonly code = -32009;
  readonly data: WorkspaceFileConflictData;
  constructor(data: WorkspaceFileConflictData) {
    super("文件已被外部修改，请重新加载或选择覆盖保存");
    this.name = "WorkspaceFileConflictError";
    this.data = data;
  }
}

const SYSTEM_FORBIDDEN_PREFIXES = [
  "/System", "/Library", "/Applications", "/bin", "/sbin", "/usr", "/etc", "/private/etc",
  "/private/var", "/var", "/proc", "/sys", "/dev",
];

const HOME_SENSITIVE_DIRS = [
  ".ssh", ".gnupg", ".aws", ".kube", ".config/magpie", ".claude", ".codex", ".pi", ".tomia",
];

export function expandHomePath(rawPath: string, home = homedir()): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("工作目录路径不能为空");
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return resolve(home, trimmed.slice(2));
  return resolve(trimmed);
}

export function isForbiddenWorkspacePath(realPath: string, home = homedir(), platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform === "win32") {
    const normalizeWindows = (value: string) => value.replace(/\//g, "\\").replace(/\\+$/,"").toLowerCase();
    const normalized = normalizeWindows(realPath);
    if (/^[a-z]:$/.test(normalized)) return `禁止绑定系统顶层目录: ${realPath}`;
    for (const prefix of ["c:\\windows", "c:\\program files", "c:\\program files (x86)", "c:\\programdata"]) {
      if (normalized === prefix || normalized.startsWith(`${prefix}\\`)) return `禁止绑定系统敏感目录: ${realPath}`;
    }
    const realHome = existsSync(home) ? realpathSync(home) : home;
    for (const rel of [...HOME_SENSITIVE_DIRS, "AppData\\Roaming\\Microsoft\\Credentials", "AppData\\Local\\Microsoft\\Credentials"]) {
      const target = normalizeWindows(win32.resolve(realHome, rel));
      if (normalized === target || normalized.startsWith(`${target}\\`)) return `禁止绑定凭据或系统配置目录: ${realPath}`;
    }
    return undefined;
  }
  const normalized = realPath.replace(/\/+$/, "") || "/";
  if (normalized === "/" || normalized === "/Users" || normalized === "/home") {
    return `禁止绑定系统顶层目录: ${normalized}`;
  }
  for (const prefix of SYSTEM_FORBIDDEN_PREFIXES) {
    if (normalized === prefix || normalized.startsWith(`${prefix}/`)) {
      return `禁止绑定系统敏感目录: ${normalized}`;
    }
  }
  const realHome = existsSync(home) ? realpathSync(home) : home;
  for (const rel of HOME_SENSITIVE_DIRS) {
    const target = resolve(realHome, rel);
    if (normalized === target || normalized.startsWith(`${target}/`)) {
      return `禁止绑定凭据或系统配置目录: ${normalized}`;
    }
  }
  return undefined;
}

function computeFileEtag(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function detectLineEnding(text: string): FileLineEnding {
  if (text.includes("\r\n")) return "crlf";
  if (text.includes("\n")) return "lf";
  return "none";
}

function applyLineEnding(text: string, lineEnding: FileLineEnding): string {
  const lf = text.replace(/\r\n/g, "\n");
  return lineEnding === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
}

function isFileReadonly(absolute: string): boolean {
  try {
    accessSync(absolute, constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

function isGitInternalPath(relPath: string): boolean {
  return relPath.split("/").some((segment) => segment.toLowerCase() === ".git");
}

function resolveExistingWorkspaceFile(cwd: string, relPath: string, actionLabel: "预览" | "编辑"): { root: string; candidate: string; absolute: string; relCanonical: string } {
  const rel = relPath.trim().replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) throw new Error(`不支持${actionLabel}工作区外文件`);
  const root = realpathSync(cwd);
  const candidate = resolve(root, rel);
  if (!existsSync(candidate)) throw new Error("文件不存在");
  const absolute = realpathSync(candidate);
  if (!isWithinDirectory(root, absolute)) throw new Error(`不支持${actionLabel}工作区外文件`);
  const forbidden = isForbiddenWorkspacePath(absolute);
  if (forbidden) throw new Error(forbidden);
  return { root, candidate, absolute, relCanonical: relativeWithinDirectory(root, absolute) };
}

export function readWorkspaceFile(cwd: string, relPath: string): WorkspaceFileReadResult {
  const { absolute, relCanonical } = resolveExistingWorkspaceFile(cwd, relPath, "预览");
  const st = statSync(absolute);
  if (!st.isFile()) throw new Error("不支持预览目录");
  const raw = readFileSync(absolute);
  if (raw.subarray(0, 8192).includes(0)) throw new Error("不支持预览二进制文件");
  const etag = computeFileEtag(raw);
  const readonly = isFileReadonly(absolute) || isGitInternalPath(relCanonical);
  if (raw.byteLength > MAX_EDITABLE_FILE_BYTES) {
    const sample = raw.subarray(0, MAX_PREVIEW_CHARS * 4).toString("utf8");
    const content = sample.slice(0, MAX_PREVIEW_CHARS);
    return {
      path: relCanonical, content, truncated: true,
      line_count: content ? content.split("\n").length : 0,
      etag, mtime_ms: st.mtimeMs, size: raw.byteLength,
      line_ending: detectLineEnding(content), editable: false, readonly,
    };
  }
  const full = raw.toString("utf8");
  return {
    path: relCanonical, content: full, truncated: false,
    line_count: full ? full.split("\n").length : 0,
    etag, mtime_ms: st.mtimeMs, size: raw.byteLength,
    line_ending: detectLineEnding(full), editable: !readonly, readonly,
  };
}

export function writeWorkspaceFile(
  cwd: string,
  relPath: string,
  content: string,
  options: { expected_etag?: string; force?: boolean; line_ending?: FileLineEnding } = {},
): WorkspaceFileWriteResult {
  const { candidate, absolute, relCanonical } = resolveExistingWorkspaceFile(cwd, relPath, "编辑");
  if (isGitInternalPath(relCanonical)) throw new Error("不支持编辑 .git 内部文件");
  const st = statSync(absolute);
  if (!st.isFile()) throw new Error("不支持编辑目录");
  if (isFileReadonly(absolute)) throw new Error("文件为只读，无法保存");
  if (st.size > MAX_EDITABLE_FILE_BYTES) throw new Error("文件超过 1MB 编辑上限，仅支持只读预览");
  const currentRaw = readFileSync(absolute);
  if (currentRaw.subarray(0, 8192).includes(0)) throw new Error("不支持编辑二进制文件");
  const diskEtag = computeFileEtag(currentRaw);
  const diskText = currentRaw.toString("utf8");
  const diskLineEnding = detectLineEnding(diskText);
  if (!options.force && options.expected_etag && options.expected_etag !== diskEtag) {
    throw new WorkspaceFileConflictError({
      kind: "file_conflict",
      path: relCanonical,
      disk_etag: diskEtag,
      disk_mtime_ms: st.mtimeMs,
      disk_content: diskText,
      disk_line_ending: diskLineEnding,
    });
  }
  const targetLineEnding = options.line_ending ?? diskLineEnding;
  const normalized = applyLineEnding(content, targetLineEnding);
  const buf = Buffer.from(normalized, "utf8");
  if (buf.byteLength > MAX_EDITABLE_FILE_BYTES) throw new Error("保存内容超过 1MB 编辑上限");
  const tmpPath = resolve(dirname(absolute), `.tomia-edit-${randomBytes(6).toString("hex")}.tmp`);
  const mode = st.mode & 0o777;
  let fd: number | undefined;
  try {
    fd = openSync(tmpPath, "wx", mode || 0o644);
    writeFileSync(fd, buf);
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    if (!existsSync(candidate) || realpathSync(candidate) !== absolute) {
      throw new Error("目标文件路径已变化，请重新打开后再保存");
    }
    renameSync(tmpPath, absolute);
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch { /* ignore */ }
    throw error;
  }
  const after = statSync(absolute);
  return {
    path: relCanonical,
    etag: computeFileEtag(buf),
    mtime_ms: after.mtimeMs,
    size: buf.byteLength,
    line_count: normalized ? normalized.split("\n").length : 0,
    line_ending: targetLineEnding,
  };
}

export function readWorkspaceImage(cwd: string, relPath: string): { path: string; bytes: Buffer; mime: ImageMimeType | "image/svg+xml" } {
  const rel = relPath.trim().replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) throw new Error("不支持预览工作区外文件");
  const root = realpathSync(cwd);
  const candidate = resolve(root, rel);
  if (!existsSync(candidate)) throw new Error("文件不存在");
  const absolute = realpathSync(candidate);
  if (!isWithinDirectory(root, absolute)) throw new Error("不支持预览工作区外文件");
  const forbidden = isForbiddenWorkspacePath(absolute);
  if (forbidden) throw new Error(forbidden);
  if (!statSync(absolute).isFile()) throw new Error("不支持预览目录");
  const raw = readFileSync(absolute);
  if (raw.length === 0 || raw.length > MAX_IMAGE_BYTES) throw new Error("图片为空或超过大小限制");
  const raster = detectImageMime(raw);
  if (raster) return { path: relativeWithinDirectory(root, absolute), bytes: raw, mime: raster };
  if (absolute.toLowerCase().endsWith(".svg") && raw.subarray(0, 1024).toString("utf8").includes("<svg")) {
    return { path: relativeWithinDirectory(root, absolute), bytes: raw, mime: "image/svg+xml" };
  }
  throw new Error("不支持的图片格式或非图片文件");
}

export function saveWorkspaceImage(cwd: string, relPath: string, bytes: Buffer): string {
  const rel = relPath.trim().replace(/\\/g, "/");
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) throw new Error("不支持写入工作区外文件");
  if (bytes.length === 0) throw new Error("图片内容为空");
  const root = realpathSync(cwd);
  const candidate = resolve(root, rel);
  if (!isWithinDirectory(root, candidate)) throw new Error("不支持写入工作区外文件");
  const forbidden = isForbiddenWorkspacePath(candidate);
  if (forbidden) throw new Error(forbidden);
  let ancestor = existsSync(candidate) ? candidate : dirname(candidate);
  while (!existsSync(ancestor) && ancestor !== root && isWithinDirectory(root, ancestor)) ancestor = dirname(ancestor);
  if (!existsSync(ancestor)) throw new Error("不支持写入工作区外文件");
  const realAncestor = realpathSync(ancestor);
  if (!isWithinDirectory(root, realAncestor)) throw new Error("不支持写入工作区外文件");
  const realForbidden = isForbiddenWorkspacePath(realAncestor);
  if (realForbidden) throw new Error(realForbidden);
  mkdirSync(dirname(candidate), { recursive: true });
  writeFileSync(candidate, bytes);
  return relativeWithinDirectory(root, candidate);
}

export function isRuntimeWorkspacePath(realPath: string, runtimeDir?: string): boolean {
  if (!runtimeDir?.trim()) return false;
  const target = existsSync(realPath) ? realpathSync(realPath) : resolve(realPath);
  const runtime = existsSync(runtimeDir) ? realpathSync(runtimeDir) : resolve(runtimeDir);
  return isWithinDirectory(runtime, target);
}

export function validateWorkspaceDirectory(rawPath: string, home = homedir(), runtimeDir?: string): string {
  const expanded = expandHomePath(rawPath, home);
  if (!existsSync(expanded)) throw new Error(`目录不存在: ${expanded}`);
  const real = realpathSync(expanded);
  if (!statSync(real).isDirectory()) throw new Error(`目标路径不是目录: ${real}`);
  const forbidden = isForbiddenWorkspacePath(real, home);
  if (forbidden) throw new Error(forbidden);
  if (isRuntimeWorkspacePath(real, runtimeDir)) throw new Error(`禁止绑定 Tomia 运行数据目录: ${real}`);
  return real;
}

export async function inspectWorkspaceDirectory(rawPath: string, home = homedir(), runtimeDir?: string): Promise<{
  valid: boolean;
  path: string;
  name: string;
  is_git: boolean;
  branch?: string;
  error?: string;
}> {
  try {
    const real = validateWorkspaceDirectory(rawPath, home, runtimeDir);
    const isGit = await isGitRepository(real);
    let branch: string | undefined;
    if (isGit) {
      try { branch = await git(real, ["rev-parse", "--abbrev-ref", "HEAD"]); } catch { branch = undefined; }
    }
    return { valid: true, path: real, name: basename(real) || real, is_git: isGit, ...(branch ? { branch } : {}) };
  } catch (error) {
    return {
      valid: false, path: rawPath, name: basename(rawPath) || rawPath, is_git: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const BROWSE_SKIP_DIRS = new Set(["node_modules", "dist", "build", "target", "__pycache__", "vendor", "coverage", "out", "venv"]);

export function isEphemeralWorkspacePath(rawPath: string, tmp = tmpdir()): boolean {
  const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const target = norm(rawPath);
  if (!target) return false;
  if (/(^|\/)\.tmp(\/|$)|(^|\/)\.tomia\/runtime(\/|$)/.test(target)) return true;
  const prefixes = new Set(["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", norm(tmp)]);
  try {
    if (existsSync(tmp)) prefixes.add(norm(realpathSync(tmp)));
  } catch { /* ignore */ }
  for (const prefix of prefixes) {
    if (!prefix) continue;
    if (target === prefix || target.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

export function browseLocalDirectories(rawPath?: string, showHidden = false, home = homedir(), runtimeDir?: string): {
  current: string;
  parent: string | null;
  home: string;
  entries: Array<{ name: string; path: string; is_git: boolean }>;
} {
  const expanded = rawPath?.trim() ? expandHomePath(rawPath, home) : home;
  if (!existsSync(expanded)) throw new Error(`目录不存在: ${expanded}`);
  const current = realpathSync(expanded);
  if (!statSync(current).isDirectory()) throw new Error(`路径不是目录: ${current}`);
  const realHome = existsSync(home) ? realpathSync(home) : home;
  const parentPath = dirname(current);
  const parent = parentPath !== current ? parentPath : null;
  const entries: Array<{ name: string; path: string; is_git: boolean }> = [];
  for (const dirent of readdirSync(current, { withFileTypes: true })) {
    if (!showHidden && (dirent.name.startsWith(".") || BROWSE_SKIP_DIRS.has(dirent.name))) continue;
    const full = resolve(current, dirent.name);
    let isDir = dirent.isDirectory();
    if (!isDir && dirent.isSymbolicLink()) {
      try { isDir = statSync(full).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    let realChild = full;
    try { realChild = realpathSync(full); } catch { continue; }
    if (isForbiddenWorkspacePath(realChild, home) || isRuntimeWorkspacePath(realChild, runtimeDir)) continue;
    entries.push({ name: dirent.name, path: realChild, is_git: existsSync(resolve(realChild, ".git")) });
    if (entries.length >= 200) break;
  }
  entries.sort((a, b) => Number(b.is_git) - Number(a.is_git) || a.name.localeCompare(b.name));
  return { current, parent, home: realHome, entries };
}

export async function listWorkspaceFiles(cwd: string, query = "", limit = 50): Promise<string[]> {
  const needle = query.trim().toLowerCase();
  if (await isGitRepository(cwd)) {
    const raw = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
    return raw.split("\n")
      .filter((line) => line && !line.startsWith(".tomia/runtime/"))
      .filter((line) => !needle || line.toLowerCase().includes(needle))
      .slice(0, limit);
  }
  return walkWorkspaceFiles(cwd, needle, limit);
}

const WALK_SKIP_DIRS = new Set(["node_modules", "dist", "target", "__pycache__", ".next", ".turbo", "build"]);

function walkWorkspaceFiles(cwd: string, needle: string, limit = 50): string[] {
  const root = realpathSync(cwd);
  const out: string[] = [];
  let scanned = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= limit) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= limit || scanned > 5000) return;
      if (entry.name.startsWith(".") || WALK_SKIP_DIRS.has(entry.name) || entry.isSymbolicLink()) continue;
      scanned += 1;
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) { walk(full, depth + 1); continue; }
      if (!entry.isFile()) continue;
      const rel = full.slice(root.length + 1).replace(/\\/g, "/");
      if (!needle || rel.toLowerCase().includes(needle)) out.push(rel);
    }
  };
  walk(root, 0);
  return out.sort();
}

export async function listWorkspaceChanges(cwd: string, baseCommit: string, mode: WorkspaceMode): Promise<WorkspaceGitStatus> {
  return getWorkspaceGitStatus(cwd, baseCommit, mode);
}

export async function getWorkspaceDiff(
  cwd: string,
  baseCommit: string,
  mode: WorkspaceMode,
  file?: string,
  options: { source?: "staged" | "unstaged" | "branch" | "auto"; base_ref?: string; ignore_whitespace?: boolean } = {},
): Promise<WorkspaceDiffResult> {
  return getWorkspaceFileDiff(cwd, baseCommit, mode, { ...(file ? { file } : {}), ...options });
}

export async function mergeThreadWorktree(
  defaultRoot: string,
  thread: ThreadRecord,
  options: { keep_conflict?: boolean } = {},
): Promise<{ status: "merged" | "conflict"; commit?: string; message?: string; conflicts?: string[]; target_branch?: string }> {
  const targetRoot = thread.project_root || defaultRoot;
  if (thread.workspace_mode !== "worktree" || !thread.branch) throw new Error("Only worktree threads can be merged");
  const branch = thread.branch;
  return withRepoGitLock(targetRoot, async () => {
    const dirty = await git(targetRoot, ["status", "--porcelain", "--", ".", ":!.tomia/runtime"]);
    if (dirty) throw new Error("目标主工作区存在未提交改动，请先提交或暂存后再合入");
    const targetBranch = await currentBranch(targetRoot);
    await commitAll(thread.cwd, `tomia: ${thread.title}`);
    const merged = await runGit(targetRoot, ["merge", "--no-edit", branch]);
    if (merged.code !== 0) {
      const conflictRes = await runGit(targetRoot, ["diff", "--name-only", "--diff-filter=U", "-z"]);
      const conflicts = conflictRes.code === 0 ? conflictRes.stdout.split("\0").filter(Boolean) : [];
      const statusOut = await runGit(targetRoot, ["status", "--porcelain"]);
      if (!options.keep_conflict) {
        await runGit(targetRoot, ["merge", "--abort"]);
      }
      return {
        status: "conflict",
        message: `${merged.stderr || merged.stdout}\n${statusOut.stdout}`.trim(),
        conflicts,
        target_branch: targetBranch,
      };
    }
    return { status: "merged", commit: await currentCommit(targetRoot), target_branch: targetBranch };
  });
}

export async function abortWorkspaceMerge(cwd: string): Promise<{ aborted: boolean }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  return withRepoGitLock(cwd, async () => {
    const res = await runGit(cwd, ["merge", "--abort"]);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || "当前没有进行中的合并操作");
    return { aborted: true };
  });
}

const TREE_SKIP_DIRS = new Set([".git", "node_modules", ".tomia", "__pycache__", ".next", ".turbo"]);

export function resolveSafeRelativePath(cwd: string, rawRel: string): { root: string; rel: string; candidate: string } {
  const rel = rawRel.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) {
    throw new Error("无效的工作区相对路径");
  }
  const root = realpathSync(cwd);
  const candidate = resolve(root, rel);
  if (!isWithinDirectory(root, candidate)) throw new Error("禁止访问工作区外路径");
  const forbidden = isForbiddenWorkspacePath(candidate);
  if (forbidden) throw new Error(forbidden);
  return { root, rel, candidate };
}

export async function listWorkspaceTree(cwd: string, dir = "", query = ""): Promise<{ root: string; dir: string; entries: WorkspaceTreeEntry[] }> {
  const root = realpathSync(cwd);
  const needle = query.trim();
  if (needle) {
    const files = await listWorkspaceFiles(root, needle, 120);
    return {
      root,
      dir: "",
      entries: files.map((filePath) => ({ name: basename(filePath), path: filePath, kind: "file" as const })),
    };
  }
  const cleanDir = dir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  let target = root;
  if (cleanDir) {
    const checked = resolveSafeRelativePath(root, cleanDir);
    if (!existsSync(checked.candidate)) throw new Error("目录不存在");
    target = realpathSync(checked.candidate);
    if (!isWithinDirectory(root, target)) throw new Error("禁止访问工作区外目录");
    if (!statSync(target).isDirectory()) throw new Error("目标路径不是目录");
  }
  const entries: WorkspaceTreeEntry[] = [];
  for (const dirent of readdirSync(target, { withFileTypes: true })) {
    if (TREE_SKIP_DIRS.has(dirent.name) || dirent.isSymbolicLink()) continue;
    const full = resolve(target, dirent.name);
    if (!isWithinDirectory(root, full)) continue;
    const rel = relativeWithinDirectory(root, full);
    if (rel === ".tomia" || rel.startsWith(".tomia/")) continue;
    if (dirent.isDirectory()) {
      entries.push({ name: dirent.name, path: rel, kind: "dir" });
    } else if (dirent.isFile()) {
      let size: number | undefined;
      try { size = statSync(full).size; } catch { size = undefined; }
      entries.push({ name: dirent.name, path: rel, kind: "file", ...(size !== undefined ? { size } : {}) });
    }
    if (entries.length >= 300) break;
  }
  entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
  return { root, dir: cleanDir, entries };
}

export async function discardWorkspaceFile(cwd: string, relPath: string): Promise<{ path: string; discarded: boolean }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const { root, rel, candidate } = resolveSafeRelativePath(cwd, relPath);
  return withRepoGitLock(root, async () => {
    const spec = literalPathspec(rel);
    const status = await runGit(root, ["status", "--porcelain=v2", "-z", "--", spec]);
    if (status.code !== 0) throw new Error(status.stderr || status.stdout || "无法读取 Git 文件状态");
    if (!status.stdout.trim()) return { path: rel, discarded: false };
    const hasHead = (await runGit(root, ["rev-parse", "--verify", "HEAD"])).code === 0;
    if (hasHead) {
      await runGit(root, ["reset", "HEAD", "--", spec]);
    } else {
      await runGit(root, ["rm", "--cached", "-f", "--", spec]);
    }
    const trackedInHead = hasHead && (await runGit(root, ["cat-file", "-e", `HEAD:${rel}`])).code === 0;
    if (trackedInHead) {
      await git(root, ["checkout", "HEAD", "--", spec]);
    } else if (existsSync(candidate)) {
      const realTarget = realpathSync(candidate);
      if (!isWithinDirectory(root, realTarget)) throw new Error("禁止删除工作区外文件");
      if (!statSync(realTarget).isFile()) throw new Error("不支持直接回滚目录");
      unlinkSync(realTarget);
    }
    return { path: rel, discarded: true };
  });
}

export async function commitWorkspaceChanges(
  cwd: string,
  message: string,
  files?: string[],
  options: { include_unstaged?: boolean } = {},
): Promise<{ commit: string; short_hash: string; message: string; branch: string }> {
  if (!await isGitRepository(cwd)) throw new Error("当前目录不是 Git 仓库");
  const trimmed = message.trim();
  if (!trimmed) throw new Error("提交说明不能为空");
  const root = realpathSync(cwd);
  return withRepoGitLock(root, async () => {
    const safeFiles = files?.length ? files.map((file) => resolveSafeRelativePath(root, file).rel) : undefined;
    const specs = safeFiles?.map(literalPathspec);
    if (specs?.length) {
      await git(root, ["add", "--", ...specs]);
    } else if (options.include_unstaged === true) {
      await git(root, ["add", "-A", "--", ".", ":!.tomia/runtime"]);
    } else if (options.include_unstaged === undefined) {
      const stagedCheck = await runGit(root, ["diff", "--cached", "--name-only", "-z"]);
      if (!stagedCheck.stdout.trim()) {
        await git(root, ["add", "-A", "--", ".", ":!.tomia/runtime"]);
      }
    }
    const stagedArgs = specs?.length ? ["diff", "--cached", "--name-only", "-z", "--", ...specs] : ["diff", "--cached", "--name-only", "-z"];
    const stagedList = await runGit(root, stagedArgs);
    if (!stagedList.stdout.trim()) {
      throw new Error(options.include_unstaged === false ? "暂存区没有可提交的改动" : "工作区没有可提交的改动");
    }
    const identityArgs = await resolveGitIdentityArgs(root);
    const commitArgs = [...identityArgs, "commit", "-F", "-", ...(specs?.length ? ["--", ...specs] : [])];
    await git(root, commitArgs, {}, { stdin: trimmed });
    const commit = await currentCommit(root);
    const branch = await currentBranch(root);
    return { commit, short_hash: commit.slice(0, 7), message: trimmed, branch };
  });
}

export async function listWorkspaceCommits(cwd: string, limit = 30, skip = 0): Promise<{ branch: string; commits: WorkspaceCommitEntry[]; has_more: boolean }> {
  if (!await isGitRepository(cwd)) return { branch: "", commits: [], has_more: false };
  const branch = await currentBranch(cwd);
  const safeLimit = Math.max(1, Math.min(100, Math.floor(limit)));
  const safeSkip = Math.max(0, Math.floor(skip));
  const res = await runGit(
    cwd,
    ["log", `-n${safeLimit + 1}`, `--skip=${safeSkip}`, "--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s"],
  );
  if (res.code !== 0 || !res.stdout.trim()) return { branch, commits: [], has_more: false };
  const rows: WorkspaceCommitEntry[] = [];
  for (const line of res.stdout.split("\n")) {
    if (!line.trim()) continue;
    const [hash, short_hash, author, date, ...subjectParts] = line.split("\x1f");
    if (!hash || !short_hash) continue;
    rows.push({ hash, short_hash, author: author ?? "", date: date ?? "", subject: subjectParts.join("\x1f").trim() });
  }
  const has_more = rows.length > safeLimit;
  return { branch, commits: has_more ? rows.slice(0, safeLimit) : rows, has_more };
}

export async function getWorkspaceCommitDetail(cwd: string, hash: string, file?: string): Promise<WorkspaceCommitDetail> {
  return getCommitDetail(cwd, hash, file);
}
