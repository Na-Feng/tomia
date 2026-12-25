import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { git, isGitRepository } from "./git.js";

export interface SnapshotDiff {
  changedFiles: Array<{ path: string; status: "A" | "M" | "D" }>;
  diffText: string;
  summary: string;
}

interface FileEntry {
  sha256: string;
  size: number;
  text?: string;
}

interface FsSnapshot {
  version: 1;
  files: Record<string, FileEntry>;
}

export async function captureWorkspaceSnapshot(cwd: string, runtime: string): Promise<string> {
  if (await isGitRepository(cwd)) {
    const dir = resolve(runtime, "collab-index");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const indexPath = resolve(dir, `idx-${randomUUID()}`);
    const env = { GIT_INDEX_FILE: indexPath };
    try {
      await git(cwd, ["add", "-A", "--", "."], env);
      await git(cwd, ["rm", "-rf", "--cached", "--ignore-unmatch", "--", ".tomia/runtime"], env);
      const tree = await git(cwd, ["write-tree"], env);
      return `git:${tree}`;
    } finally {
      rmSync(indexPath, { force: true });
    }
  }
  const files = walkFiles(cwd);
  const digest = createHash("sha256").update(JSON.stringify(Object.keys(files).sort().map((path) => [path, files[path]!.sha256, files[path]!.size]))).digest("hex");
  const dir = resolve(runtime, "collab-snapshots");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const filename = `${digest.slice(0, 16)}-${randomUUID().slice(0, 6)}.json`;
  writeFileSync(resolve(dir, filename), JSON.stringify({ version: 1, files } satisfies FsSnapshot), { mode: 0o600 });
  return `fs:${filename}:${digest}`;
}

export async function diffWorkspaceSnapshots(cwd: string, runtime: string, before: string, after: string, maxChars = 120_000): Promise<SnapshotDiff> {
  if (before === after) return { changedFiles: [], diffText: "", summary: "无文件变更" };
  if (before.startsWith("git:") && after.startsWith("git:")) {
    const beforeTree = before.slice(4);
    const afterTree = after.slice(4);
    const names = await git(cwd, ["diff", "--name-status", "--no-renames", beforeTree, afterTree]);
    const changedFiles = names.split("\n").map((line) => {
      const match = /^([AMDT])\t(.+)$/.exec(line);
      if (!match) return undefined;
      const path = match[2]!;
      if (path === ".tomia/runtime" || path.startsWith(".tomia/runtime/")) return undefined;
      return { path, status: (match[1] === "T" ? "M" : match[1]) as "A" | "M" | "D" };
    }).filter((item): item is { path: string; status: "A" | "M" | "D" } => Boolean(item));
    const rawDiff = await git(cwd, ["diff", "--no-ext-diff", "--no-renames", "--unified=3", beforeTree, afterTree]);
    const diffText = truncate(rawDiff, maxChars);
    return { changedFiles, diffText, summary: diffSummary(changedFiles) };
  }
  if (before.startsWith("fs:") && after.startsWith("fs:")) {
    const a = readFsSnapshot(runtime, before);
    const b = readFsSnapshot(runtime, after);
    const paths = [...new Set([...Object.keys(a.files), ...Object.keys(b.files)])].sort();
    const changedFiles: SnapshotDiff["changedFiles"] = [];
    const chunks: string[] = [];
    for (const path of paths) {
      const x = a.files[path];
      const y = b.files[path];
      if (x && y && x.sha256 === y.sha256 && x.size === y.size) continue;
      const status = !x ? "A" : !y ? "D" : "M";
      changedFiles.push({ path, status });
      chunks.push(fileDiff(path, x, y));
    }
    return { changedFiles, diffText: truncate(chunks.filter(Boolean).join("\n"), maxChars), summary: diffSummary(changedFiles) };
  }
  throw new Error("快照格式不一致，无法计算差异");
}

function walkFiles(cwd: string): Record<string, FileEntry> {
  const root = resolve(cwd);
  const runtimeRoot = resolve(root, ".tomia/runtime");
  const files: Record<string, FileEntry> = {};
  const visit = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (full === runtimeRoot || full.startsWith(`${runtimeRoot}${sep}`)) continue;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isSymbolicLink()) {
        try {
          const real = realpathSync(full);
          if (real !== root && !real.startsWith(`${root}${sep}`)) continue;
          if (!statSync(real).isFile()) continue;
          addFile(files, root, full);
        } catch { /* broken symlink */ }
      } else if (entry.isDirectory()) visit(full);
      else if (entry.isFile()) addFile(files, root, full);
    }
  };
  visit(root);
  return files;
}

function addFile(files: Record<string, FileEntry>, root: string, full: string): void {
  const bytes = readFileSync(full);
  const stat = lstatSync(full);
  const path = relative(root, full).split(sep).join("/");
  const entry: FileEntry = { sha256: createHash("sha256").update(bytes).digest("hex"), size: stat.size };
  if (bytes.length <= 131_072 && !bytes.includes(0)) entry.text = bytes.toString("utf8");
  files[path] = entry;
}

function readFsSnapshot(runtime: string, ref: string): FsSnapshot {
  const filename = ref.split(":")[1];
  if (!filename || basename(filename) !== filename) throw new Error("非法文件快照引用");
  return JSON.parse(readFileSync(resolve(runtime, "collab-snapshots", filename), "utf8")) as FsSnapshot;
}

function fileDiff(path: string, before?: FileEntry, after?: FileEntry): string {
  if (before?.text === undefined && after?.text === undefined) return `diff -- ${path}\n二进制文件已变更`;
  const a = before?.text?.split("\n") ?? [];
  const b = after?.text?.split("\n") ?? [];
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const removed = a.slice(prefix, a.length - suffix);
  const added = b.slice(prefix, b.length - suffix);
  if (!removed.length && !added.length) return "";
  const contextBefore = a.slice(Math.max(0, prefix - 3), prefix);
  const contextAfter = a.slice(a.length - suffix, Math.min(a.length, a.length - suffix + 3));
  return [
    `diff -- ${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -${prefix + 1},${removed.length + contextBefore.length + contextAfter.length} +${prefix + 1},${added.length + contextBefore.length + contextAfter.length} @@`,
    ...contextBefore.map((line) => ` ${line}`),
    ...removed.map((line) => `-${line}`),
    ...added.map((line) => `+${line}`),
    ...contextAfter.map((line) => ` ${line}`),
  ].join("\n");
}

function diffSummary(files: SnapshotDiff["changedFiles"]): string {
  if (!files.length) return "无文件变更";
  const detail = files.slice(0, 8).map((item) => `${item.status} ${item.path}`).join(", ");
  return `变更 ${files.length} 个文件：${detail}${files.length > 8 ? ` 等 ${files.length} 项` : ""}`;
}

function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[Diff 已截断：原始长度 ${text.length} 字符]`;
}
