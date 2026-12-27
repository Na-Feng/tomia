import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import type { ArtifactStore } from "./artifacts.js";
import type { Database } from "./db.js";
import { isGitRepository, resolveGitDir, runGit, withRepoGitLock } from "./git.js";
import { GitReviewError } from "./git-patch.js";
import { parseNameStatusZ, parseNumstatZ } from "./git-review.js";
import type { Logger } from "./log.js";
import type { TurnSnapshotFile, TurnSnapshotRecord } from "./types.js";

const MAX_SNAPSHOT_PATCH_BYTES = 10 * 1024 * 1024;

export async function captureWorkingTreeOid(cwd: string, runtimeDir: string): Promise<string | undefined> {
  if (!cwd || !existsSync(cwd)) return undefined;
  const root = realpathSync(cwd);
  const gitDir = await resolveGitDir(root);
  if (!gitDir) return undefined;
  const tmpDir = resolve(runtimeDir, "tmp");
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  const tmpIndex = resolve(tmpDir, `tomia-idx-${randomUUID().slice(0, 12)}`);
  const env = { GIT_INDEX_FILE: tmpIndex };
  const realIndex = resolve(gitDir, "index");
  const seeded = existsSync(realIndex);
  // runtime 被忽略时不能在路径参数里排除它，否则 git add 以退出码 1 结束（被忽略的文件本来就不会被加入）
  const runtimeIgnored = (await runGit(root, ["check-ignore", "-q", "--", ".tomia/runtime"], { timeoutMs: 15_000 })).code === 0;
  try {
    if (seeded) copyFileSync(realIndex, tmpIndex);
    if (seeded) {
      const removeRes = await runGit(root, ["rm", "-r", "--cached", "--ignore-unmatch", "--", ".tomia/runtime"], { env, timeoutMs: 15_000 });
      if (removeRes.code !== 0) throw new Error(`Cannot exclude runtime from snapshot index: ${removeRes.stderr}`);
    }
    const addRes = await runGit(root, ["add", "-A", "--", ".", ...(runtimeIgnored ? [] : [":!.tomia/runtime"])], { env, timeoutMs: 30_000 });
    if (addRes.code !== 0) throw new Error(`Cannot stage working tree for snapshot index: ${addRes.stderr}`);
    const treeRes = await runGit(root, ["write-tree"], { env, timeoutMs: 15_000 });
    if (treeRes.code !== 0) throw new Error(`Cannot write snapshot tree: ${treeRes.stderr}`);
    const oid = treeRes.stdout.trim();
    return /^[0-9a-fA-F]{40,64}$/.test(oid) ? oid : undefined;
  } finally {
    rmSync(tmpIndex, { force: true });
    rmSync(`${tmpIndex}.lock`, { force: true });
  }
}

export async function finalizeTurnSnapshot(options: {
  db: Database;
  artifacts: ArtifactStore;
  log?: Logger;
  runtimeDir: string;
  threadId: string;
  turnKey: string;
  cwd: string;
  beforeTree: string;
  workerId?: string;
}): Promise<TurnSnapshotRecord | undefined> {
  const { db, artifacts, log, runtimeDir, threadId, turnKey, cwd, beforeTree, workerId } = options;
  const afterTree = await captureWorkingTreeOid(cwd, runtimeDir);
  if (!afterTree || afterTree === beforeTree) return undefined;
  const root = realpathSync(cwd);

  const [statusRes, numRes] = await Promise.all([
    runGit(root, ["diff-tree", "-r", "--name-status", "-z", "-M", beforeTree, afterTree], { timeoutMs: 15_000 }),
    runGit(root, ["diff-tree", "-r", "--numstat", "-z", "-M", beforeTree, afterTree], { timeoutMs: 15_000 }),
  ]);
  if (statusRes.code !== 0) return undefined;
  const numMap = numRes.code === 0 ? parseNumstatZ(numRes.stdout) : new Map();
  const files: TurnSnapshotFile[] = [];
  for (const entry of parseNameStatusZ(statusRes.stdout)) {
    if (!entry.path || entry.path.startsWith(".tomia/runtime/")) continue;
    const stat = numMap.get(entry.path);
    const st = entry.status === "A" || entry.status === "D" || entry.status === "R" ? entry.status : "M";
    files.push({ path: entry.path, status: st, additions: stat?.additions ?? 0, deletions: stat?.deletions ?? 0 });
  }
  if (!files.length) return undefined;

  let diffUri: string | undefined;
  let reversible = false;
  try {
    const patchRes = await runGit(
      root,
      ["diff-tree", "-p", "--binary", "--no-ext-diff", beforeTree, afterTree],
      { timeoutMs: 30_000, limits: { maxStdoutBytes: MAX_SNAPSHOT_PATCH_BYTES } },
    );
    if (patchRes.code === 0 && patchRes.stdout.length > 0) {
      diffUri = artifacts.put("turn_snapshot", patchRes.stdout, threadId).uri;
      reversible = true;
    }
  } catch (error) {
    log?.warn("turn_snapshot.patch_oversized", { thread_id: threadId, turn_key: turnKey, error: error instanceof Error ? error.message : String(error) });
  }

  const now = new Date().toISOString();
  const record: TurnSnapshotRecord = {
    id: `tsnap_${randomUUID().slice(0, 10)}`,
    thread_id: threadId,
    turn_key: turnKey,
    cwd: root,
    before_tree: beforeTree,
    after_tree: afterTree,
    ...(diffUri ? { diff_uri: diffUri } : {}),
    files,
    reversible,
    status: "applied",
    created_at: now,
    updated_at: now,
  };
  db.transaction(() => {
    db.put("turn_snapshot", record.id, record);
    db.append("thread.turn_snapshot", { thread_id: threadId, snapshot: record }, workerId ? { worker_id: workerId } : {});
  });
  log?.info("turn_snapshot.recorded", { thread_id: threadId, snapshot_id: record.id, file_count: files.length, reversible });
  return record;
}

export function listThreadTurnSnapshots(db: Database, threadId: string): TurnSnapshotRecord[] {
  return db.list<TurnSnapshotRecord>("turn_snapshot")
    .filter((item) => item.thread_id === threadId)
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function deleteThreadTurnSnapshots(db: Database, threadId: string): void {
  for (const item of db.list<TurnSnapshotRecord>("turn_snapshot")) {
    if (item.thread_id === threadId) db.delete("turn_snapshot", item.id);
  }
}

export async function rewindTurnSnapshot(options: {
  db: Database;
  artifacts: ArtifactStore;
  log?: Logger;
  snapshotId: string;
  action: "undo" | "redo";
}): Promise<TurnSnapshotRecord> {
  const { db, artifacts, log, snapshotId, action } = options;
  const record = db.get<TurnSnapshotRecord>("turn_snapshot", snapshotId);
  if (!record) throw new Error(`未找到轮次快照: ${snapshotId}`);
  if (!record.reversible || !record.diff_uri) {
    throw new GitReviewError("UNSUPPORTED_PATCH", "该轮改动补丁过大或不可逆，不支持自动回退");
  }
  if (action === "undo" && record.status === "undone") return record;
  if (action === "redo" && record.status === "applied") return record;
  if (!existsSync(record.cwd) || !await isGitRepository(record.cwd)) {
    throw new Error("目标工作区不可用或已不是 Git 仓库");
  }

  const patch = artifacts.readBinary(record.diff_uri).bytes;
  const reverse = action === "undo";
  return withRepoGitLock(record.cwd, async () => {
    const checkArgs = ["apply", "--check", ...(reverse ? ["-R"] : []), "--whitespace=nowarn", "-"];
    const check = await runGit(record.cwd, checkArgs, { limits: { stdin: patch } });
    if (check.code !== 0) {
      throw new GitReviewError(
        "REWIND_CONFLICT",
        reverse
          ? "工作区已被后续改动修改，直接撤销会产生冲突，已保护现场未覆盖"
          : "工作区已被后续改动修改，无法无冲突恢复该轮改动",
        { snapshot_id: record.id, detail: (check.stderr || check.stdout).trim() },
      );
    }
    const applyArgs = ["apply", ...(reverse ? ["-R"] : []), "--whitespace=nowarn", "-"];
    const applied = await runGit(record.cwd, applyArgs, { limits: { stdin: patch } });
    if (applied.code !== 0) {
      throw new GitReviewError("REWIND_CONFLICT", `应用回退补丁失败：${(applied.stderr || applied.stdout).trim()}`, { snapshot_id: record.id });
    }
    const updated: TurnSnapshotRecord = {
      ...record,
      status: reverse ? "undone" : "applied",
      updated_at: new Date().toISOString(),
    };
    db.transaction(() => {
      db.put("turn_snapshot", updated.id, updated);
      db.append("thread.turn_snapshot", { thread_id: updated.thread_id, snapshot: updated });
    });
    log?.info("turn_snapshot.rewound", { thread_id: updated.thread_id, snapshot_id: updated.id, action, status: updated.status });
    return updated;
  });
}

export async function recordTurnSnapshotPayload(options: {
  db: Database; artifacts: ArtifactStore; log?: Logger; runtimeDir: string;
  threadId: string; turnKey: string; cwd: string; beforeTree?: string; workerId?: string;
}): Promise<Record<string, unknown>> {
  if (!options.beforeTree || !options.cwd) return {};
  const snapshot = await finalizeTurnSnapshot({ ...options, beforeTree: options.beforeTree }).catch(() => undefined);
  return snapshot ? { turn_snapshot: { id: snapshot.id, files: snapshot.files, reversible: snapshot.reversible, status: snapshot.status } } : {};
}
