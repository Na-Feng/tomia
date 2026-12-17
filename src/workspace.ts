import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, resolve, win32 } from "node:path";
import { commitAll, currentBranch, currentCommit, git, isGitRepository, runCommand } from "./git.js";
import { detectImageMime, MAX_IMAGE_BYTES } from "./artifacts.js";
import { isWithinDirectory, relativeWithinDirectory } from "./platform.js";
import type { ImageMimeType, ThreadRecord, WorkspaceFileChange, WorkspaceMode } from "./types.js";

const MAX_DIFF_CHARS = 512_000;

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

export function readWorkspaceFile(cwd: string, relPath: string): { path: string; content: string; truncated: boolean; line_count: number } {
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
  if (raw.subarray(0, 8192).includes(0)) throw new Error("不支持预览二进制文件");
  const full = raw.toString("utf8");
  const truncated = full.length > 256_000;
  const content = truncated ? full.slice(0, 256_000) : full;
  return { path: relativeWithinDirectory(root, absolute), content, truncated, line_count: full ? full.split("\n").length : 0 };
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

export async function listWorkspaceFiles(cwd: string, query = ""): Promise<string[]> {
  const needle = query.trim().toLowerCase();
  if (await isGitRepository(cwd)) {
    const raw = await git(cwd, ["ls-files", "--cached", "--others", "--exclude-standard"]);
    return raw.split("\n")
      .filter((line) => line && !line.startsWith(".tomia/runtime/"))
      .filter((line) => !needle || line.toLowerCase().includes(needle))
      .slice(0, 50);
  }
  return walkWorkspaceFiles(cwd, needle);
}

const WALK_SKIP_DIRS = new Set(["node_modules", "dist", "target", "__pycache__", ".next", ".turbo", "build"]);

function walkWorkspaceFiles(cwd: string, needle: string): string[] {
  const root = realpathSync(cwd);
  const out: string[] = [];
  let scanned = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > 6 || out.length >= 50) return;
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (out.length >= 50 || scanned > 5000) return;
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

export async function listWorkspaceChanges(cwd: string, baseCommit: string, mode: WorkspaceMode): Promise<{ branch: string; files: WorkspaceFileChange[] }> {
  if (mode === "none" || !await isGitRepository(cwd)) return { branch: "", files: [] };
  const branch = await currentBranch(cwd);
  const baseRef = mode === "worktree" && baseCommit ? baseCommit : "HEAD";
  const statusMap = new Map<string, WorkspaceFileChange["status"]>();
  const numstat = new Map<string, { additions: number; deletions: number }>();

  const diffStatus = await runCommand("git", ["diff", "--name-status", baseRef], cwd);
  if (diffStatus.code === 0) {
    for (const line of diffStatus.stdout.split("\n")) {
      if (!line.trim()) continue;
      const parts = line.split("\t");
      const code = parts[0]?.[0] ?? "M";
      const file = parts.at(-1);
      if (!file || file.startsWith(".tomia/runtime/")) continue;
      statusMap.set(file, code === "A" ? "A" : code === "D" ? "D" : "M");
    }
  }

  const diffNums = await runCommand("git", ["diff", "--numstat", baseRef], cwd);
  if (diffNums.code === 0) {
    for (const line of diffNums.stdout.split("\n")) {
      if (!line.trim()) continue;
      const [add, del, ...rest] = line.split("\t");
      const file = rest.join("\t");
      if (!file || file.startsWith(".tomia/runtime/")) continue;
      numstat.set(file, { additions: add === "-" ? 0 : Number(add) || 0, deletions: del === "-" ? 0 : Number(del) || 0 });
    }
  }

  const porcelain = await runCommand("git", ["status", "--porcelain=v1", "-uall"], cwd);
  if (porcelain.code === 0) {
    for (const line of porcelain.stdout.split("\n")) {
      if (line.length < 4) continue;
      const code = line.slice(0, 2);
      const file = line.slice(3).trim();
      if (!file || file.startsWith(".tomia/runtime/")) continue;
      if (code === "??") {
        statusMap.set(file, "U");
        numstat.set(file, { additions: countLines(cwd, file), deletions: 0 });
      } else if (!statusMap.has(file)) {
        statusMap.set(file, code.includes("D") ? "D" : code.includes("A") ? "A" : "M");
      }
    }
  }

  const files: WorkspaceFileChange[] = [...statusMap.entries()]
    .map(([path, status]) => ({ path, status, additions: numstat.get(path)?.additions ?? 0, deletions: numstat.get(path)?.deletions ?? 0 }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return { branch, files };
}

export async function getWorkspaceDiff(cwd: string, baseCommit: string, mode: WorkspaceMode, file?: string): Promise<string> {
  if (mode === "none" || !await isGitRepository(cwd)) return "";
  const baseRef = mode === "worktree" && baseCommit ? baseCommit : "HEAD";
  const args = ["diff", "--no-ext-diff", "--unified=3", baseRef, ...(file ? ["--", file] : [])];
  const result = await runCommand("git", args, cwd);
  let text = result.stdout;
  if (!text && file) {
    const safePath = resolve(cwd, file);
    if (isWithinDirectory(cwd, safePath)) {
      try {
        const content = readFileSync(safePath, "utf8");
        const lines = content.split("\n");
        text = `diff --git a/${file} b/${file}\nnew file mode 100644\n--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n`;
      } catch { /* deleted or unreadable */ }
    }
  }
  return text.length > MAX_DIFF_CHARS ? `${text.slice(0, MAX_DIFF_CHARS)}\n\n... (diff truncated at 512KB)` : text;
}

export async function mergeThreadWorktree(defaultRoot: string, thread: ThreadRecord): Promise<{ status: "merged" | "conflict"; commit?: string; message?: string }> {
  const targetRoot = thread.project_root || defaultRoot;
  if (thread.workspace_mode !== "worktree" || !thread.branch) throw new Error("Only worktree threads can be merged");
  const dirty = await git(targetRoot, ["status", "--porcelain"]);
  if (dirty) throw new Error("目标主工作区存在未提交改动，请先提交或暂存后再合入");
  await commitAll(thread.cwd, `tomia: ${thread.title}`);
  const merged = await runCommand("git", ["merge", "--no-edit", thread.branch], targetRoot);
  if (merged.code !== 0) {
    const conflicts = await runCommand("git", ["status", "--porcelain"], targetRoot);
    await runCommand("git", ["merge", "--abort"], targetRoot);
    return { status: "conflict", message: `${merged.stderr || merged.stdout}\n${conflicts.stdout}`.trim() };
  }
  return { status: "merged", commit: await currentCommit(targetRoot) };
}

function countLines(cwd: string, file: string): number {
  const safePath = resolve(cwd, file);
  if (!isWithinDirectory(cwd, safePath)) return 0;
  try {
    const bytes = readFileSync(safePath);
    if (bytes.includes(0)) return 0;
    return bytes.toString("utf8").split("\n").length;
  } catch {
    return 0;
  }
}
