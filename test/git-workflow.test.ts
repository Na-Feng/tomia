import test, { after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import { runCommand, runGit } from "../src/git.js";
import { captureWorkingTreeOid, finalizeTurnSnapshot, rewindTurnSnapshot } from "../src/git-turn-snapshot.js";
import { GitWorkspaceWatcher } from "../src/git-watch.js";
import { buildSplitDiffRows, computeWordDiff, parseUnifiedDiff } from "../src/ui/diffParse.js";
import type {
  ThreadRecord,
  TurnSnapshotRecord,
  WorkspaceBranchDiffResult,
  WorkspaceDiffResult,
  WorkspaceGitStatus,
  WorkspaceImageDiffResult,
  WorkspaceStashEntry,
  WorkspaceWorktreeEntry,
} from "../src/types.js";
import { cleanup, makeRepo, testRoot } from "./helpers.js";
import { TomiaClient } from "../src/rpc-client.js";

after(cleanup);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_PNG_2 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

async function mustGit(cwd: string, args: string[]) {
  const result = await runGit(cwd, args);
  assert.equal(result.code, 0, `git ${args.join(" ")} failed in ${cwd}: ${result.stderr || result.stdout}`);
  return result;
}

test("diffParse handles UTF-8/quoted/spaced paths, linear tokenIndex, hunkIndex and wordDiff", () => {
  const raw = [
    'diff --git "a/src/\\344\\270\\255\\346\\226\\207 file.ts" "b/src/\\344\\270\\255\\346\\226\\207 file.ts"',
    "index 1111111..2222222 100644",
    '--- "a/src/\\344\\270\\255\\346\\226\\207 file.ts"',
    '+++ "b/src/\\344\\270\\255\\346\\226\\207 file.ts"',
    "@@ -1,2 +1,2 @@",
    "-const value = oldName + 1;",
    "+const value = newName + 1;",
    " export default value;",
    "@@ -10,1 +10,2 @@",
    " const tail = true;",
    "+const extra = 2;",
  ].join("\n");

  const files = parseUnifiedDiff(raw);
  assert.equal(files.length, 1);
  assert.equal(files[0]!.file, "src/中文 file.ts");
  assert.equal(files[0]!.codeLines.length, 5);

  const hunks = files[0]!.rows.filter((r) => r.kind === "hunk");
  assert.deepEqual(hunks.map((h) => h.hunkIndex), [0, 1]);

  const delRow = files[0]!.rows.find((r) => r.kind === "del")!;
  const addRow = files[0]!.rows.find((r) => r.kind === "add")!;
  assert.equal(delRow.tokenIndex, 0);
  assert.equal(addRow.tokenIndex, 1);
  assert.ok(delRow.highlights && delRow.highlights.length > 0);
  assert.equal(delRow.content.slice(delRow.highlights[0]!.start, delRow.highlights[0]!.end), "oldName");
  assert.equal(addRow.content.slice(addRow.highlights![0]!.start, addRow.highlights![0]!.end), "newName");

  const split = buildSplitDiffRows(files[0]!.rows);
  const firstPair = split.find((r) => r.kind === "pair");
  assert.ok(firstPair && firstPair.kind === "pair");
  assert.equal(firstPair.left.tokenIndex, 0);
  assert.equal(firstPair.right.tokenIndex, 1);

  const wd = computeWordDiff("hello world foo", "hello tomia foo");
  assert.equal("hello world foo".slice(wd.oldSpans[0]!.start, wd.oldSpans[0]!.end), "world");
  assert.equal("hello tomia foo".slice(wd.newSpans[0]!.start, wd.newSpans[0]!.end), "tomia");
});

test("Phase 1 & 2: porcelain=v2 status, UTF-8/spaces/renames, binary & >4MB guards, hunk stage/unstage/discard, STALE_DIFF, locks, branch diff and image diff", async () => {
  const repo = await makeRepo("git-review-p12");
  mkdirSync(resolve(repo, "src"), { recursive: true });
  writeFileSync(resolve(repo, "src/中文 文件.ts"), "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10\n");
  writeFileSync(resolve(repo, "src/old name.ts"), "export const old = 1;\n");
  writeFileSync(resolve(repo, "logo.png"), TINY_PNG);
  await runCommand("git", ["add", "-A"], repo);
  await runCommand("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feat: initial seed"], repo);

  const daemon = new TomiaDaemon(repo);
  await daemon.start();
  const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;

  try {
    const thread = await rpc<ThreadRecord>("thread.create", { engine: "codex", project_root: repo, workspace_mode: "project" });

    // Create two-hunk change in UTF-8 spaced filename, rename another, add binary + oversized untracked files, modify image
    writeFileSync(
      resolve(repo, "src/中文 文件.ts"),
      "line1-edited\nline2\nline3\nline4\nline5\nline6\nline7\nline8\nline9\nline10-edited\n",
    );
    await runGit(repo, ["mv", "src/old name.ts", "src/new name.ts"]);
    writeFileSync(resolve(repo, "bin.dat"), Buffer.from([0x89, 0x00, 0x01, 0x02]));
    writeFileSync(resolve(repo, "huge.log"), Buffer.alloc(4 * 1024 * 1024 + 128, 0x61));
    writeFileSync(resolve(repo, "logo.png"), TINY_PNG_2);

    const status = await rpc<WorkspaceGitStatus>("workspace.changes", { thread_id: thread.id });
    assert.ok(status.staged.some((f) => f.path === "src/new name.ts" && f.old_path === "src/old name.ts" && f.status === "R"));
    assert.ok(status.unstaged.some((f) => f.path === "src/中文 文件.ts" && f.additions === 2 && f.deletions === 2));
    const binEntry = status.untracked.find((f) => f.path === "bin.dat");
    assert.equal(binEntry?.binary, true);
    const hugeEntry = status.untracked.find((f) => f.path === "huge.log");
    assert.equal(hugeEntry?.too_large, true);

    // Oversized untracked diff should report too_large instead of reading full file
    const hugeDiff = await rpc<WorkspaceDiffResult>("workspace.diff", { thread_id: thread.id, file: "huge.log", source: "unstaged" });
    assert.equal(hugeDiff.too_large, true);
    assert.equal(hugeDiff.diff, "");
    rmSync(resolve(repo, "huge.log"));
    rmSync(resolve(repo, "bin.dat"));

    // Image diff returns both old and new PNG data URLs
    const imgDiff = await rpc<WorkspaceImageDiffResult>("workspace.image_diff", { thread_id: thread.id, path: "logo.png", source: "unstaged" });
    assert.ok(imgDiff.old?.data_url.startsWith("data:image/png;base64,"));
    assert.ok(imgDiff.new?.data_url.startsWith("data:image/png;base64,"));
    assert.notEqual(imgDiff.old?.data_url, imgDiff.new?.data_url);

    // Hunk-level stage hunk 0 of "src/中文 文件.ts"
    const unstagedDiff = await rpc<WorkspaceDiffResult>("workspace.diff", { thread_id: thread.id, file: "src/中文 文件.ts", source: "unstaged" });
    assert.ok(unstagedDiff.diff_hash.length === 64);
    await rpc("workspace.stage", {
      thread_id: thread.id,
      hunk: { path: "src/中文 文件.ts", hunk_index: 0, diff_hash: unstagedDiff.diff_hash },
    });

    // Verify dual staged + unstaged state
    const afterHunk = await rpc<WorkspaceGitStatus>("workspace.changes", { thread_id: thread.id });
    assert.ok(afterHunk.staged.some((f) => f.path === "src/中文 文件.ts" && f.additions === 1));
    assert.ok(afterHunk.unstaged.some((f) => f.path === "src/中文 文件.ts" && f.additions === 1));

    // STALE_DIFF check: reusing old diff_hash must fail with STALE_DIFF
    await assert.rejects(
      () => rpc("workspace.stage", {
        thread_id: thread.id,
        hunk: { path: "src/中文 文件.ts", hunk_index: 0, diff_hash: unstagedDiff.diff_hash },
      }),
      (err: unknown) => {
        const data = (err as { data?: { error_code?: string } })?.data;
        return data?.error_code === "STALE_DIFF";
      },
    );

    // Unstage hunk 0 back cleanly
    const stagedDiff = await rpc<WorkspaceDiffResult>("workspace.diff", { thread_id: thread.id, file: "src/中文 文件.ts", source: "staged" });
    await rpc("workspace.unstage", {
      thread_id: thread.id,
      hunk: { path: "src/中文 文件.ts", hunk_index: 0, diff_hash: stagedDiff.diff_hash },
    });

    // Discard hunk 1 (line10-edited) only, preserving line1-edited!
    const freshUnstaged = await rpc<WorkspaceDiffResult>("workspace.diff", { thread_id: thread.id, file: "src/中文 文件.ts", source: "unstaged" });
    await rpc("workspace.discard", {
      thread_id: thread.id,
      hunk: { path: "src/中文 文件.ts", hunk_index: 1, diff_hash: freshUnstaged.diff_hash },
    });
    const contentAfterDiscard = readFileSync(resolve(repo, "src/中文 文件.ts"), "utf8");
    assert.equal(contentAfterDiscard.includes("line1-edited"), true);
    assert.equal(contentAfterDiscard.includes("line10-edited"), false);

    // Concurrent write lock stress: parallel stage/unstage must never hit index.lock
    await Promise.all([
      rpc("workspace.stage", { thread_id: thread.id, paths: ["src/中文 文件.ts"] }),
      rpc("workspace.unstage", { thread_id: thread.id, paths: ["src/中文 文件.ts"] }),
      rpc("workspace.stage", { thread_id: thread.id, paths: ["logo.png"] }),
      rpc("workspace.unstage", { thread_id: thread.id, paths: ["logo.png"] }),
      rpc("workspace.stage", { thread_id: thread.id, paths: ["src/中文 文件.ts"] }),
    ]);

    await rpc("workspace.unstage", { thread_id: thread.id, paths: ["logo.png"] });
    await rpc("workspace.stage", { thread_id: thread.id, paths: ["src/中文 文件.ts"] });

    // Commit staged only (include_unstaged: false) & verify logo.png remains unstaged
    const generated = await rpc<{ message: string; source: string }>("workspace.generate_commit_message", { thread_id: thread.id });
    assert.equal(generated.source, "staged");
    assert.ok(generated.message.length > 0);
    await rpc("workspace.commit", { thread_id: thread.id, message: generated.message, include_unstaged: false });
    const postCommit = await rpc<WorkspaceGitStatus>("workspace.changes", { thread_id: thread.id });
    assert.equal(postCommit.staged.length, 0);
    assert.ok(postCommit.unstaged.some((f) => f.path === "logo.png"));

    // Branch diff against new feature branch
    await rpc("workspace.discard", { thread_id: thread.id, path: "logo.png" });
    const mainBranch = postCommit.branch;
    await rpc("workspace.branch_create", { thread_id: thread.id, name: "feat/review-test" });
    writeFileSync(resolve(repo, "src/feature.ts"), "export const feature = true;\n");
    await rpc("workspace.commit", { thread_id: thread.id, message: "feat: add feature module", include_unstaged: true });

    const bdiff = await rpc<WorkspaceBranchDiffResult>("workspace.branch_diff", { thread_id: thread.id, base_ref: mainBranch });
    assert.equal(bdiff.base_ref, mainBranch);
    assert.ok(bdiff.merge_base);
    assert.ok(bdiff.files.some((f) => f.path === "src/feature.ts"));
    assert.ok(bdiff.diff.includes("+export const feature = true;"));

    // Unix socket RPC channel check
    const client = new TomiaClient(daemon.paths.socket);
    await client.connect();
    try {
      const socketStatus = await client.request<WorkspaceGitStatus>("workspace.changes", { thread_id: thread.id });
      assert.equal(socketStatus.branch, "feat/review-test");
    } finally {
      client.close();
    }
  } finally {
    await daemon.stop();
  }
});

test("Phase 3: branch safety, stash lifecycle, safe push with --force-with-lease, worktree branch cleanup & merge conflict", async () => {
  const bareDir = resolve(testRoot, `bare-${randomUUID().slice(0, 8)}.git`);
  const repo = await makeRepo("git-branch-p3");
  const clone2 = resolve(testRoot, `clone2-${randomUUID().slice(0, 8)}`);
  mkdirSync(bareDir, { recursive: true });
  const defaultBranch = (await mustGit(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
  await mustGit(bareDir, ["init", "--bare", "-b", defaultBranch]);
  writeFileSync(resolve(repo, "app.txt"), "v1\n");
  await mustGit(repo, ["add", "-A"]);
  await mustGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "chore: v1"]);
  await mustGit(repo, ["remote", "add", "origin", bareDir]);
  await mustGit(repo, ["push", "-u", "origin", defaultBranch]);

  const daemon = new TomiaDaemon(repo);
  await daemon.start();
  const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;

  try {
    const thread = await rpc<ThreadRecord>("thread.create", { engine: "codex", project_root: repo, workspace_mode: "project" });

    // Security: invalid branch names rejected
    await assert.rejects(() => rpc("workspace.branch_create", { thread_id: thread.id, name: "--evil" }), /无效的分支名称/);
    await assert.rejects(() => rpc("workspace.branch_create", { thread_id: thread.id, name: "a..b" }), /无效的分支名称/);

    // Stash push/list/pop + dirty checkout protection
    writeFileSync(resolve(repo, "app.txt"), "dirty-change\n");
    await rpc("workspace.branch_create", { thread_id: thread.id, name: "other-branch", checkout: false });
    await assert.rejects(() => rpc("workspace.branch_checkout", { thread_id: thread.id, name: "other-branch" }), /未提交改动/);

    const stashed = await rpc<{ stashed: boolean }>("workspace.stash_push", { thread_id: thread.id, message: "wip app" });
    assert.equal(stashed.stashed, true);
    const stashList = await rpc<{ stashes: WorkspaceStashEntry[] }>("workspace.stash_list", { thread_id: thread.id });
    assert.equal(stashList.stashes.length, 1);
    assert.ok(stashList.stashes[0]!.message.includes("wip app"));

    // Now checkout succeeds and switching back + pop restores dirty change
    await rpc("workspace.branch_checkout", { thread_id: thread.id, name: "other-branch" });
    await rpc("workspace.branch_checkout", { thread_id: thread.id, name: defaultBranch });
    await rpc("workspace.branch_delete", { thread_id: thread.id, name: "other-branch" });
    await rpc("workspace.stash_pop", { thread_id: thread.id, ref: "stash@{0}" });
    assert.equal(readFileSync(resolve(repo, "app.txt"), "utf8"), "dirty-change\n");
    await rpc("workspace.discard", { thread_id: thread.id, path: "app.txt" });

    // Diverge remote via second clone, then test safe push & --force-with-lease
    await mustGit(testRoot, ["clone", bareDir, clone2]);
    writeFileSync(resolve(clone2, "remote.txt"), "from remote\n");
    await mustGit(clone2, ["add", "-A"]);
    await mustGit(clone2, ["-c", "user.name=Other", "-c", "user.email=other@example.com", "commit", "-m", "chore: remote commit"]);
    await mustGit(clone2, ["push", "origin", defaultBranch]);

    await rpc("workspace.fetch", { thread_id: thread.id });
    // Local has 0 ahead, 1 behind -> must block force/push
    await assert.rejects(
      () => rpc("workspace.push", { thread_id: thread.id }),
      (err: unknown) => (err as { data?: { error_code?: string } })?.data?.error_code === "PUSH_DIVERGED",
    );

    // Add local commit -> now 1 ahead, 1 behind -> push requires explicit lease confirmation
    writeFileSync(resolve(repo, "local.txt"), "from local\n");
    await rpc("workspace.commit", { thread_id: thread.id, message: "feat: local diverged" });
    let divergedData: { remote_ref?: string; remote_oid?: string } = {};
    await assert.rejects(
      () => rpc("workspace.push", { thread_id: thread.id }),
      (err: unknown) => {
        const d = (err as { data?: { error_code?: string; remote_ref?: string; remote_oid?: string } })?.data;
        divergedData = d ?? {};
        return d?.error_code === "PUSH_DIVERGED" && Boolean(d?.remote_oid);
      },
    );

    // Stale lease OID must be rejected with PUSH_LEASE_EXPIRED
    await assert.rejects(
      () => rpc("workspace.push", {
        thread_id: thread.id,
        confirm_force: { remote_ref: divergedData.remote_ref!, expected_oid: "0000000000000000000000000000000000000000" },
      }),
      (err: unknown) => (err as { data?: { error_code?: string } })?.data?.error_code === "PUSH_LEASE_EXPIRED",
    );

    // Valid lease OID succeeds
    const forced = await rpc<{ ok: true; forced: boolean }>("workspace.push", {
      thread_id: thread.id,
      confirm_force: { remote_ref: divergedData.remote_ref!, expected_oid: divergedData.remote_oid! },
    });
    assert.equal(forced.forced, true);

    // Worktree conflict reporting & branch cleanup on thread delete
    const wtThread = await rpc<ThreadRecord>("thread.create", { engine: "codex", project_root: repo, workspace_mode: "worktree" });
    assert.ok(wtThread.branch?.startsWith("tomia/thread/"));
    const wts = await rpc<{ worktrees: WorkspaceWorktreeEntry[] }>("workspace.worktrees", { thread_id: thread.id });
    assert.ok(wts.worktrees.some((w) => w.thread_id === wtThread.id));

    writeFileSync(resolve(repo, "app.txt"), "main-side\n");
    await rpc("workspace.commit", { thread_id: thread.id, message: "feat: main edit" });
    writeFileSync(resolve(wtThread.cwd, "app.txt"), "wt-side\n");
    const mergeRes = await rpc<{ status: string; conflicts?: string[]; target_branch?: string }>("workspace.merge", { thread_id: wtThread.id });
    assert.equal(mergeRes.status, "conflict");
    assert.deepEqual(mergeRes.conflicts, ["app.txt"]);
    assert.equal(mergeRes.target_branch, defaultBranch);

    // Delete worktree thread must remove both worktree dir AND its tomia/thread/* branch
    await rpc("thread.delete", { thread_id: wtThread.id });
    assert.equal(existsSync(wtThread.cwd), false);
    const branchCheck = await runGit(repo, ["show-ref", "--verify", "--quiet", `refs/heads/${wtThread.branch}`]);
    assert.notEqual(branchCheck.code, 0);
  } finally {
    await daemon.stop();
    rmSync(bareDir, { recursive: true, force: true });
    rmSync(clone2, { recursive: true, force: true });
  }
});

test("Phase 4: Per-Turn zero-pollution snapshot, undo/redo rewind, conflict guard and GitWorkspaceWatcher", async () => {
  const repo = await makeRepo("git-turn-snapshot-p4");
  writeFileSync(resolve(repo, "main.ts"), "export const count = 1;\n");
  await runGit(repo, ["add", "-A"]);
  await runGit(repo, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "chore: seed"]);

  const daemon = new TomiaDaemon(repo);
  await daemon.start();
  const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;

  try {
    const thread = await rpc<ThreadRecord>("thread.create", { engine: "codex", project_root: repo, workspace_mode: "project" });

    // Pre-existing staged change by user must remain untouched by turn snapshot capture
    writeFileSync(resolve(repo, "user-staged.txt"), "keep staged\n");
    await runGit(repo, ["add", "user-staged.txt"]);
    const indexBefore = (await runGit(repo, ["diff", "--cached", "--name-only"])).stdout.trim();
    assert.equal(indexBefore, "user-staged.txt");

    const beforeTree = await captureWorkingTreeOid(repo, daemon.paths.runtime);
    assert.ok(beforeTree);

    // Simulate agent turn modifying tracked file & creating a new file
    writeFileSync(resolve(repo, "main.ts"), "export const count = 2;\nexport const added = true;\n");
    writeFileSync(resolve(repo, "agent-created.ts"), "export const created = 42;\n");

    const snap = await finalizeTurnSnapshot({
      db: daemon.db,
      artifacts: daemon.orchestrator.artifacts,
      log: daemon.log,
      runtimeDir: daemon.paths.runtime,
      threadId: thread.id,
      turnKey: "assistant:turn-1",
      cwd: repo,
      beforeTree: beforeTree!,
      workerId: thread.worker_id,
    });
    assert.ok(snap);
    assert.equal(snap.reversible, true);
    assert.equal(snap.files.length, 2);

    // Verify zero pollution: user's staged index is unchanged!
    const indexAfter = (await runGit(repo, ["diff", "--cached", "--name-only"])).stdout.trim();
    assert.equal(indexAfter, "user-staged.txt");

    // List snapshots via RPC
    const listed = await rpc<{ snapshots: TurnSnapshotRecord[] }>("thread.turn_snapshots", { thread_id: thread.id });
    assert.equal(listed.snapshots.length, 1);

    // Undo via RPC
    const undone = await rpc<TurnSnapshotRecord>("thread.rewind_turn_changes", { snapshot_id: snap.id, action: "undo" });
    assert.equal(undone.status, "undone");
    assert.equal(readFileSync(resolve(repo, "main.ts"), "utf8"), "export const count = 1;\n");
    assert.equal(existsSync(resolve(repo, "agent-created.ts")), false);

    // Redo via RPC
    const redone = await rpc<TurnSnapshotRecord>("thread.rewind_turn_changes", { snapshot_id: snap.id, action: "redo" });
    assert.equal(redone.status, "applied");
    assert.equal(readFileSync(resolve(repo, "main.ts"), "utf8"), "export const count = 2;\nexport const added = true;\n");
    assert.equal(existsSync(resolve(repo, "agent-created.ts")), true);

    // Conflict protection: user edits same line manually -> undo rejects with REWIND_CONFLICT & preserves user edit
    writeFileSync(resolve(repo, "main.ts"), "export const count = 999;\nexport const manual = true;\n");
    await assert.rejects(
      () => rewindTurnSnapshot({ db: daemon.db, artifacts: daemon.orchestrator.artifacts, snapshotId: snap.id, action: "undo" }),
      (err: unknown) => (err as { data?: { error_code?: string } })?.data?.error_code === "REWIND_CONFLICT",
    );
    assert.equal(readFileSync(resolve(repo, "main.ts"), "utf8"), "export const count = 999;\nexport const manual = true;\n");

    // GitWorkspaceWatcher fires debounced notification on workdir edit
    let notified = 0;
    const watcher = new GitWorkspaceWatcher(() => { notified += 1; });
    try {
      await watcher.watchThread(thread.id, repo);
      await new Promise((r) => setTimeout(r, 150));
      writeFileSync(resolve(repo, "watch-probe.txt"), "hello\n");
      const deadline = Date.now() + 2500;
      while (notified < 1 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
      assert.ok(notified >= 1);
    } finally {
      watcher.close();
    }
  } finally {
    await daemon.stop();
  }
});
