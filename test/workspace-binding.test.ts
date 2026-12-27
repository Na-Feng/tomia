import { after, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { browseLocalDirectories, inspectWorkspaceDirectory, isEphemeralWorkspacePath, isForbiddenWorkspacePath, listWorkspaceChanges, listWorkspaceFiles, MAX_EDITABLE_FILE_BYTES, readWorkspaceFile, validateWorkspaceDirectory, WorkspaceFileConflictError, writeWorkspaceFile } from "../src/workspace.js";
import { runCommand } from "../src/git.js";
import { TomiaDaemon } from "../src/daemon-runtime.js";
import type { BoundWorkspace, ThreadRecord } from "../src/types.js";
import { cleanup, makeRepo, testRoot } from "./helpers.js";

after(cleanup);

test("workspace validator rejects sensitive paths and directory browser detects git repos", async () => {
  const testHome = resolve(testRoot, `ws-home-${Date.now()}`);
  const sshDir = resolve(testHome, ".ssh");
  const tomiaDir = resolve(testHome, ".tomia");
  const runtimeDir = resolve(testHome, "app-runtime");
  const plainDir = resolve(testHome, "plain-app");
  const gitDir = await makeRepo("ws-browse-child");
  mkdirSync(sshDir, { recursive: true });
  mkdirSync(tomiaDir, { recursive: true });
  mkdirSync(runtimeDir, { recursive: true });
  mkdirSync(plainDir, { recursive: true });

  const systemDir = process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") : "/etc";
  assert.throws(() => validateWorkspaceDirectory("/", testHome), /禁止绑定/);
  assert.throws(() => validateWorkspaceDirectory(systemDir, testHome), /禁止绑定/);
  assert.throws(() => validateWorkspaceDirectory("~/.ssh", testHome), /禁止绑定/);
  assert.throws(() => validateWorkspaceDirectory("~/.tomia", testHome), /禁止绑定/);
  assert.throws(() => validateWorkspaceDirectory(runtimeDir, testHome, runtimeDir), /禁止绑定 Tomia 运行数据目录/);
  assert.match(isForbiddenWorkspacePath("C:\\Users\\alice\\.tomia", "C:\\Users\\alice", "win32") ?? "", /禁止绑定/);
  assert.match(isForbiddenWorkspacePath("C:\\Users\\alice\\.tomia\\runtime", "C:\\Users\\alice", "win32") ?? "", /禁止绑定/);

  const inspectedPlain = await inspectWorkspaceDirectory(plainDir, testHome, runtimeDir);
  assert.equal(inspectedPlain.valid, true);
  assert.equal(inspectedPlain.is_git, false);
  const inspectedTomia = await inspectWorkspaceDirectory(tomiaDir, testHome, runtimeDir);
  assert.equal(inspectedTomia.valid, false);
  const inspectedRuntime = await inspectWorkspaceDirectory(runtimeDir, testHome, runtimeDir);
  assert.equal(inspectedRuntime.valid, false);

  const inspectedGit = await inspectWorkspaceDirectory(gitDir, testHome);
  assert.equal(inspectedGit.valid, true);
  assert.equal(inspectedGit.is_git, true);
  assert.equal(inspectedGit.branch, "main");

  const browsed = browseLocalDirectories(testHome, true, testHome, runtimeDir);
  assert.ok(browsed.entries.some((e) => e.name === "plain-app" && e.is_git === false));
  assert.ok(!browsed.entries.some((e) => e.name === ".ssh"));
  assert.ok(!browsed.entries.some((e) => e.name === ".tomia"));
  assert.ok(!browsed.entries.some((e) => e.name === "app-runtime"));
});
test("zero-commit git repos can create threads and list workspace changes", async () => {
  const root = resolve(testRoot, `ws-unborn-${randomUUID().slice(0, 8)}`);
  mkdirSync(root, { recursive: true });
  await runCommand("git", ["init", "-q", "-b", "main"], root);
  writeFileSync(resolve(root, "README.md"), "# unborn\n");

  const daemon = new TomiaDaemon(root);
  await daemon.start();
  try {
    const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;
    const thread = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project" });
    assert.equal(thread.is_git, true);
    assert.equal(thread.base_commit, "", "unborn HEAD yields empty base commit instead of crashing");
    await assert.rejects(
      rpc("thread.create", { engine: "codex", workspace_mode: "worktree" }),
      /还没有任何提交/,
    );
    const changes = await listWorkspaceChanges(root, "", "project");
    assert.equal(changes.branch, "main");
    assert.ok(changes.files.some((file) => file.path === "README.md" && file.status === "U"), "untracked files still listed");
  } finally {
    await daemon.stop();
  }
});

test("readWorkspaceFile reads text and rejects traversal directories and binary files", async () => {
  const root = await makeRepo("workspace-read-file");
  mkdirSync(resolve(root, "src"), { recursive: true });
  writeFileSync(resolve(root, "src/a.ts"), "one\ntwo\n");
  writeFileSync(resolve(root, "bin.dat"), Buffer.from([65, 0, 66]));

  const read = readWorkspaceFile(root, "src/a.ts");
  assert.equal(read.path, "src/a.ts");
  assert.equal(read.content, "one\ntwo\n");
  assert.equal(read.truncated, false);
  assert.equal(read.line_count, 3);
  assert.throws(() => readWorkspaceFile(root, "does/not/exist.ts"), /文件不存在/);
  assert.throws(() => readWorkspaceFile(root, "../outside.ts"), /工作区外/);
  assert.throws(() => readWorkspaceFile(root, "src"), /目录/);
  assert.throws(() => readWorkspaceFile(root, "bin.dat"), /二进制/);
});

test("listWorkspaceFiles matches git ls-files in repos and falls back to walking non-git directories", async () => {
  const gitDir = await makeRepo("workspace-files-git");
  mkdirSync(resolve(gitDir, "src"), { recursive: true });
  writeFileSync(resolve(gitDir, "src/tracked.ts"), "export {};\n");
  const files = await listWorkspaceFiles(gitDir, "");
  assert.deepEqual(files, ["src/tracked.ts"]);
  const filtered = await listWorkspaceFiles(gitDir, "definitely-no-such-file-xyz");
  assert.equal(filtered.length, 0);

  const plainDir = resolve(testRoot, `ws-files-plain-${Date.now()}`);
  mkdirSync(resolve(plainDir, "src/nested"), { recursive: true });
  mkdirSync(resolve(plainDir, "node_modules/pkg"), { recursive: true });
  mkdirSync(resolve(plainDir, ".git"), { recursive: true });
  writeFileSync(resolve(plainDir, "src/app.ts"), "export {};\n");
  writeFileSync(resolve(plainDir, "src/nested/deep.ts"), "export {};\n");
  writeFileSync(resolve(plainDir, "README.md"), "# plain\n");
  writeFileSync(resolve(plainDir, "node_modules/pkg/index.js"), "x\n");
  writeFileSync(resolve(plainDir, ".git/ignored.ts"), "x\n");
  writeFileSync(resolve(plainDir, ".env"), "SECRET=1\n");

  const walked = await listWorkspaceFiles(plainDir, "");
  assert.deepEqual(walked, ["README.md", "src/app.ts", "src/nested/deep.ts"]);

  const matched = await listWorkspaceFiles(plainDir, "deep");
  assert.deepEqual(matched, ["src/nested/deep.ts"]);

  const unmatched = await listWorkspaceFiles(plainDir, "zzz-no-match");
  assert.equal(unmatched.length, 0);
});

test("browseLocalDirectories hides build/dependency noise by default and sorts git repos first", async () => {
  const dir = resolve(testRoot, `ws-browse-clean-${randomUUID().slice(0, 8)}`);
  mkdirSync(resolve(dir, "node_modules"), { recursive: true });
  mkdirSync(resolve(dir, "dist"), { recursive: true });
  mkdirSync(resolve(dir, ".hidden"), { recursive: true });
  mkdirSync(resolve(dir, "alpha-plain"), { recursive: true });
  mkdirSync(resolve(dir, "zeta-repo/.git"), { recursive: true });

  const clean = browseLocalDirectories(dir, false, dir);
  assert.deepEqual(clean.entries.map((e) => e.name), ["zeta-repo", "alpha-plain"]);
  assert.equal(clean.entries[0]?.is_git, true);
  assert.ok(clean.home.length > 0);

  const all = browseLocalDirectories(dir, true, dir);
  assert.ok(all.entries.some((e) => e.name === "node_modules"));
  assert.ok(all.entries.some((e) => e.name === "dist"));
  assert.ok(all.entries.some((e) => e.name === ".hidden"));

  assert.equal(isEphemeralWorkspacePath("/tmp/some-run"), true);
  assert.equal(isEphemeralWorkspacePath("/Users/alice/project/.tmp/test-123"), true);
  assert.equal(isEphemeralWorkspacePath("/Users/alice/project/.tomia/runtime/chats/th-1"), true);
  assert.equal(isEphemeralWorkspacePath("/Users/alice/dev/tomia"), false);
});

test("workspace.recent prunes missing or ephemeral entries and workspace.recent.remove deletes records", async () => {
  const root = await makeRepo("ws-recent-prune");
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  try {
    const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;
    daemon.db.put("workspace", "/definitely/missing/dir-1", {
      path: "/definitely/missing/dir-1", name: "dir-1", is_git: false, last_used_at: "2026-12-10T00:00:00Z",
    });
    const ephemeral = resolve(testRoot, `ws-ephemeral-${randomUUID().slice(0, 8)}`);
    mkdirSync(ephemeral, { recursive: true });
    daemon.db.put("workspace", ephemeral, {
      path: ephemeral, name: "ephemeral", is_git: false, last_used_at: "2026-12-11T00:00:00Z",
    });

    const recent = await rpc<BoundWorkspace[]>("workspace.recent");
    assert.deepEqual(recent.map((item) => item.path), [root]);
    assert.equal(daemon.db.get("workspace", "/definitely/missing/dir-1"), undefined);
    assert.equal(daemon.db.get("workspace", ephemeral), undefined);

    const afterRemove = await rpc<BoundWorkspace[]>("workspace.recent.remove", { path: "/nonexistent/path" });
    assert.deepEqual(afterRemove.map((item) => item.path), [root]);
  } finally {
    await daemon.stop();
  }
});

test("desktopMode daemon does not bind inherited cwd as default project and prunes persisted sensitive/runtime workspaces", async () => {
  const inheritedCwd = await makeRepo("ws-desktop-inherited");
  const validProject = await makeRepo("ws-desktop-explicit");
  const dataDir = resolve(testRoot, `ws-desktop-data-${randomUUID().slice(0, 8)}`);
  const daemon = new TomiaDaemon(inheritedCwd, { dataDir, desktopMode: true });
  await daemon.start();
  try {
    const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;
    const homeTomia = resolve(homedir(), ".tomia");
    daemon.db.put("workspace", homeTomia, {
      path: homeTomia, name: ".tomia", is_git: false, last_used_at: "2026-12-10T00:00:00Z",
    });
    daemon.db.put("workspace", dataDir, {
      path: dataDir, name: "runtime", is_git: false, last_used_at: "2026-12-11T00:00:00Z",
    });

    const boot = await rpc<{ project: string; recent_workspaces: BoundWorkspace[]; pipeline_initialized: boolean }>("bootstrap");
    assert.equal(boot.project, "");
    assert.equal(boot.pipeline_initialized, false);
    assert.deepEqual(boot.recent_workspaces, []);
    assert.equal(daemon.db.get("workspace", homeTomia), undefined);
    assert.equal(daemon.db.get("workspace", dataDir), undefined);

    await assert.rejects(
      rpc("thread.create", { engine: "codex", workspace_mode: "project" }),
      /请先选择工作目录/,
    );
    const standalone = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "none" });
    assert.equal(standalone.workspace_mode, "none");

    const explicit = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project", project_root: validProject });
    assert.equal(explicit.project_root, validProject);

    const draftChanges = await rpc<{ branch: string; files: unknown[]; staged: unknown[]; unstaged: unknown[] }>("workspace.changes");
    assert.equal(draftChanges.branch, "");
    assert.deepEqual(draftChanges.files, []);
    assert.deepEqual(draftChanges.staged, []);
    assert.deepEqual(draftChanges.unstaged, []);
    const draftFiles = await rpc<{ files: string[] }>("workspace.files");
    assert.deepEqual(draftFiles, { files: [] });
    const draftDiff = await rpc<{ diff: string; diff_hash: string }>("workspace.diff");
    assert.equal(draftDiff.diff, "");
    assert.equal(typeof draftDiff.diff_hash, "string");
    const draftGitSources = await rpc<{ sources: unknown[] }>("context.git_sources");
    assert.deepEqual(draftGitSources, { sources: [] });
    const draftSkills = await rpc<Array<{ source: string }>>("skills.list");
    assert.ok(draftSkills.every((skill) => skill.source === "global"));
    await assert.rejects(rpc("workspace.read_file", { path: "README.md" }), /请先选择工作目录/);
    await assert.rejects(rpc("context.git_attach", { kind: "unstaged" }), /请先选择工作目录/);

    const snapshot = await rpc<{ policy: Record<string, unknown> }>("policy.get");
    await rpc("policy.save", { policy: snapshot.policy });
    assert.equal(existsSync(resolve(dataDir, "policy.yaml")), true);
    assert.equal(existsSync(resolve(inheritedCwd, ".tomia", "policy.yaml")), false);
  } finally {
    await daemon.stop();
  }
});

test("CLI daemon still validates default project on thread.create and workspace.recent", async () => {
  const forbiddenRoot = process.platform === "win32" ? (process.env.SystemRoot ?? "C:\\Windows") : "/etc";
  const dataDir = resolve(testRoot, `ws-cli-forbidden-${randomUUID().slice(0, 8)}`);
  const daemon = new TomiaDaemon(forbiddenRoot, { dataDir });
  await daemon.start();
  try {
    const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;
    const recent = await rpc<BoundWorkspace[]>("workspace.recent");
    assert.deepEqual(recent, []);
    await assert.rejects(
      rpc("thread.create", { engine: "codex", workspace_mode: "project" }),
      /禁止绑定/,
    );
  } finally {
    await daemon.stop();
  }
});

test("batch thread lifecycle RPCs archive, restore, delete, purge archived, and respect busy/idempotency rules", async () => {
  const root = await makeRepo("thread-batch-lifecycle");
  const daemon = new TomiaDaemon(root);
  await daemon.start();
  try {
    const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;
    const t1 = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project", title: "会话一" });
    const t2 = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project", title: "会话二" });
    const t3 = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project", title: "会话三" });
    const tBusy = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project", title: "运行中会话" });

    const runningCopy = { ...tBusy, status: "RUNNING" as const };
    daemon.db.put("thread", tBusy.id, runningCopy);

    await assert.rejects(rpc("thread.archive_batch", { thread_ids: [] }), /Invalid/i);
    await assert.rejects(rpc("thread.archive", { thread_id: tBusy.id }), /请先停止会话后再归档/);
    await assert.rejects(rpc("thread.delete_batch", { thread_ids: [] }), /Invalid/i);
    await assert.rejects(rpc("thread.restore_batch", { thread_ids: [] }), /Invalid/i);

    const archived = await rpc<{ archived: string[]; skipped: Array<{ id: string; reason: string }> }>("thread.archive_batch", {
      thread_ids: [t1.id, t2.id, t3.id, tBusy.id, "missing-id"],
      idempotency_key: "archive-batch-1",
    });
    assert.deepEqual(archived.archived, [t1.id, t2.id, t3.id]);
    assert.equal(archived.skipped.length, 2);
    assert.ok(archived.skipped.some((item) => item.id === tBusy.id && /运行/.test(item.reason)));

    const replay = await rpc<{ archived: string[]; skipped: Array<{ id: string; reason: string }> }>("thread.archive_batch", {
      thread_ids: [t1.id, t2.id, t3.id, tBusy.id, "missing-id"],
      idempotency_key: "archive-batch-1",
    });
    assert.deepEqual(replay, archived);

    const boot1 = await rpc<{ threads: ThreadRecord[]; archived_count: number }>("bootstrap");
    assert.equal(boot1.archived_count, 3);
    assert.deepEqual(boot1.threads.map((item) => item.id), [tBusy.id]);

    const restored = await rpc<{ restored: ThreadRecord[]; skipped: Array<{ id: string; reason: string }> }>("thread.restore_batch", {
      thread_ids: [t1.id, tBusy.id],
    });
    assert.deepEqual(restored.restored.map((item) => item.id), [t1.id]);
    assert.equal(restored.skipped.length, 1);

    const deletedBatch = await rpc<{ deleted: string[]; skipped: Array<{ id: string; reason: string }> }>("thread.delete_batch", {
      thread_ids: [t2.id, tBusy.id],
    });
    assert.deepEqual(deletedBatch.deleted, [t2.id]);
    assert.equal(deletedBatch.skipped.length, 1);
    const deleteEvents = daemon.db.events(0, 5000).filter((event) => event.type === "thread.deleted" && event.payload.thread_id === t2.id);
    assert.equal(deleteEvents.at(-1)?.payload.was_archived, true);

    const purged = await rpc<{ deleted: string[]; skipped: Array<{ id: string; reason: string }> }>("thread.purge_archived");
    assert.deepEqual(purged.deleted, [t3.id]);
    assert.equal(purged.skipped.length, 0);

    const boot2 = await rpc<{ threads: ThreadRecord[]; archived_count: number }>("bootstrap");
    assert.equal(boot2.archived_count, 0);
    assert.deepEqual(boot2.threads.map((item) => item.id).sort(), [t1.id, tBusy.id].sort());

    const activeDelete = await rpc<{ ok: true; id: string }>("thread.delete", { thread_id: t1.id });
    assert.equal(activeDelete.ok, true);
    const activeDeleteEvent = daemon.db.events(0, 5000).filter((event) => event.type === "thread.deleted" && event.payload.thread_id === t1.id).at(-1);
    assert.equal(activeDeleteEvent?.payload.was_archived, false);
  } finally {
    await daemon.stop();
  }
});

test("workspace.tree, workspace.discard, workspace.commit, workspace.commits and workspace.commit_diff work end-to-end with security boundaries", async () => {
  const repo = await makeRepo("right-panel-workspace");
  mkdirSync(resolve(repo, "src"), { recursive: true });
  writeFileSync(resolve(repo, "README.md"), "# Demo\nline 2\n");
  writeFileSync(resolve(repo, "src/app.ts"), "export const v = 1;\n");
  await runCommand("git", ["add", "-A"], repo);
  await runCommand("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "chore: seed"], repo);

  const daemon = new TomiaDaemon(repo);
  await daemon.start();
  const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;

  try {
    const thread = await rpc<ThreadRecord>("thread.create", {
      engine: "codex",
      project_root: repo,
      workspace_mode: "project",
    });

    const rootTree = await rpc<{ entries: Array<{ name: string; path: string; kind: string }> }>("workspace.tree", { thread_id: thread.id });
    assert.ok(rootTree.entries.some((e) => e.kind === "dir" && e.name === "src"));
    assert.ok(rootTree.entries.some((e) => e.kind === "file" && e.name === "README.md"));

    const subTree = await rpc<{ entries: Array<{ name: string; path: string; kind: string }> }>("workspace.tree", { thread_id: thread.id, dir: "src" });
    assert.deepEqual(subTree.entries.map((e) => e.path), ["src/app.ts"]);

    const searchTree = await rpc<{ entries: Array<{ path: string }> }>("workspace.tree", { thread_id: thread.id, query: "app" });
    assert.deepEqual(searchTree.entries.map((e) => e.path), ["src/app.ts"]);

    await assert.rejects(() => rpc("workspace.tree", { thread_id: thread.id, dir: "../outside" }), /无效的工作区相对路径/);

    writeFileSync(resolve(repo, "README.md"), "# Modified\n");
    writeFileSync(resolve(repo, "temp.txt"), "untracked\n");
    const d1 = await rpc<{ path: string; discarded: boolean }>("workspace.discard", { thread_id: thread.id, path: "README.md" });
    assert.equal(d1.discarded, true);
    assert.equal(readFileSync(resolve(repo, "README.md"), "utf8"), "# Demo\nline 2\n");
    const d1Again = await rpc<{ path: string; discarded: boolean }>("workspace.discard", { thread_id: thread.id, path: "README.md" });
    assert.equal(d1Again.discarded, false);

    const d2 = await rpc<{ path: string; discarded: boolean }>("workspace.discard", { thread_id: thread.id, path: "temp.txt" });
    assert.equal(d2.discarded, true);
    assert.equal(existsSync(resolve(repo, "temp.txt")), false);

    await assert.rejects(() => rpc("workspace.discard", { thread_id: thread.id, path: "../secret.txt" }), /无效的工作区相对路径/);

    writeFileSync(resolve(repo, "src/app.ts"), "export const v = 2;\nexport const ok = true;\n");
    const committed = await rpc<{ commit: string; short_hash: string; message: string; branch: string }>("workspace.commit", {
      thread_id: thread.id,
      message: "feat: bump version to 2",
    });
    assert.equal(committed.message, "feat: bump version to 2");
    assert.equal(committed.short_hash.length >= 7, true);
    await assert.rejects(() => rpc("workspace.commit", { thread_id: thread.id, message: "empty" }), /没有可提交的改动/);

    const commitsPage = await rpc<{ commits: Array<{ hash: string; subject: string }>; has_more: boolean }>("workspace.commits", {
      thread_id: thread.id,
      limit: 1,
    });
    assert.equal(commitsPage.commits.length, 1);
    assert.equal(commitsPage.commits[0]!.subject, "feat: bump version to 2");
    assert.equal(commitsPage.has_more, true);

    const detail = await rpc<{ hash: string; files: Array<{ path: string; additions: number; deletions: number }>; diff: string }>("workspace.commit_diff", {
      thread_id: thread.id,
      hash: committed.commit,
    });
    assert.ok(detail.files.some((f) => f.path === "src/app.ts"));
    assert.equal(detail.diff.includes("+export const v = 2;"), true);

    await assert.rejects(() => rpc("workspace.commit_diff", { thread_id: thread.id, hash: "not-a-hash!!" }), /无效的提交哈希/);
  } finally {
    await daemon.stop();
  }
});

test("writeWorkspaceFile performs atomic writes with etag conflict detection, CRLF preservation and security guards", async () => {
  const root = await makeRepo("workspace-write-file");
  const outside = resolve(testRoot, `ws-outside-${randomUUID().slice(0, 8)}.txt`);
  writeFileSync(outside, "secret\n");
  mkdirSync(resolve(root, "src"), { recursive: true });
  writeFileSync(resolve(root, "src/app.ts"), "const a = 1;\n");
  writeFileSync(resolve(root, "src/win.txt"), "line1\r\nline2\r\n");
  writeFileSync(resolve(root, "src/bin.dat"), Buffer.from([1, 2, 0, 3]));
  writeFileSync(resolve(root, "src/huge.txt"), "x".repeat(MAX_EDITABLE_FILE_BYTES + 128));
  symlinkSync(outside, resolve(root, "src/escape.txt"));

  const initial = readWorkspaceFile(root, "src/app.ts");
  assert.equal(initial.editable, true);
  assert.equal(initial.readonly, false);
  assert.equal(initial.line_ending, "lf");
  assert.ok(initial.etag.length === 64);

  const saved = writeWorkspaceFile(root, "src/app.ts", "const a = 2;\n", { expected_etag: initial.etag });
  assert.equal(readFileSync(resolve(root, "src/app.ts"), "utf8"), "const a = 2;\n");
  assert.notEqual(saved.etag, initial.etag);
  assert.equal(readdirSync(resolve(root, "src")).some((name) => name.startsWith(".tomia-edit-")), false);

  // External change triggers structured conflict error unless forced
  writeFileSync(resolve(root, "src/app.ts"), "const a = 99;\n");
  let conflictErr: unknown;
  try {
    writeWorkspaceFile(root, "src/app.ts", "const a = 3;\n", { expected_etag: saved.etag });
  } catch (err) {
    conflictErr = err;
  }
  assert.ok(conflictErr instanceof WorkspaceFileConflictError);
  assert.equal(conflictErr.code, -32009);
  assert.equal(conflictErr.data.kind, "file_conflict");
  assert.equal(conflictErr.data.disk_content, "const a = 99;\n");

  const forced = writeWorkspaceFile(root, "src/app.ts", "const a = 3;\n", { expected_etag: saved.etag, force: true });
  assert.equal(readFileSync(resolve(root, "src/app.ts"), "utf8"), "const a = 3;\n");
  assert.equal(forced.path, "src/app.ts");

  // CRLF preservation
  const winRead = readWorkspaceFile(root, "src/win.txt");
  assert.equal(winRead.line_ending, "crlf");
  writeWorkspaceFile(root, "src/win.txt", "line1\nline2\nline3\n", { expected_etag: winRead.etag, line_ending: winRead.line_ending });
  assert.equal(readFileSync(resolve(root, "src/win.txt"), "utf8"), "line1\r\nline2\r\nline3\r\n");

  // Large file is truncated & read-only
  const hugeRead = readWorkspaceFile(root, "src/huge.txt");
  assert.equal(hugeRead.truncated, true);
  assert.equal(hugeRead.editable, false);
  assert.throws(() => writeWorkspaceFile(root, "src/huge.txt", "small"), /1MB/);

  // Security boundaries
  assert.throws(() => writeWorkspaceFile(root, "../outside.txt", "x"), /工作区外/);
  assert.throws(() => writeWorkspaceFile(root, "src/escape.txt", "x"), /工作区外/);
  assert.throws(() => writeWorkspaceFile(root, ".git/config", "x"), /\.git/);
  assert.throws(() => writeWorkspaceFile(root, "src/bin.dat", "x"), /二进制/);

  // Read-only file check
  const roPath = resolve(root, "src/ro.txt");
  writeFileSync(roPath, "locked\n");
  chmodSync(roPath, 0o444);
  try {
    const roRead = readWorkspaceFile(root, "src/ro.txt");
    assert.equal(roRead.readonly, true);
    assert.equal(roRead.editable, false);
    assert.throws(() => writeWorkspaceFile(root, "src/ro.txt", "edit"), /只读/);
  } finally {
    chmodSync(roPath, 0o644);
  }
});

test("workspace.write_file works via RPC and Web HTTP with conflict payload and standalone workspace guard", async () => {
  const repo = await makeRepo("workspace-write-rpc");
  writeFileSync(resolve(repo, "note.md"), "# initial\n");
  const daemon = new TomiaDaemon(repo);
  await daemon.start();
  try {
    const rpc = <T>(method: string, params: Record<string, unknown> = {}) => daemon.router.handle(method, params) as Promise<T>;
    const thread = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "project" });
    const standalone = await rpc<ThreadRecord>("thread.create", { engine: "codex", workspace_mode: "none" });

    await assert.rejects(
      rpc("workspace.write_file", { thread_id: standalone.id, path: "note.md", content: "x" }),
      /未绑定工作目录/,
    );

    const read = await rpc<{ path: string; content: string; etag: string; editable: boolean }>("workspace.read_file", {
      thread_id: thread.id,
      path: "note.md",
    });
    assert.equal(read.editable, true);

    const written = await rpc<{ path: string; etag: string }>("workspace.write_file", {
      thread_id: thread.id,
      path: "note.md",
      content: "# edited\n",
      expected_etag: read.etag,
    });
    assert.equal(readFileSync(resolve(repo, "note.md"), "utf8"), "# edited\n");
    assert.notEqual(written.etag, read.etag);

    // Verify Web HTTP /api/rpc forwards structured conflict data
    const { web } = await rpc<{ web: string }>("doctor");
    const webUrl = new URL(web);
    const token = webUrl.searchParams.get("token")!;
    const authRes = await fetch(`${webUrl.origin}/api/auth`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-client": "web" },
      body: JSON.stringify({ token }),
    });
    const cookie = authRes.headers.get("set-cookie")?.split(";")[0] ?? "";
    const conflictRes = await fetch(`${webUrl.origin}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-tomia-client": "web", cookie },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "conflict-1",
        method: "workspace.write_file",
        params: { thread_id: thread.id, path: "note.md", content: "# stale\n", expected_etag: read.etag },
      }),
    });
    const payload = await conflictRes.json() as { error?: { code: number; data?: { kind?: string; disk_content?: string } } };
    assert.equal(payload.error?.code, -32009);
    assert.equal(payload.error?.data?.kind, "file_conflict");
    assert.equal(payload.error?.data?.disk_content, "# edited\n");
  } finally {
    await daemon.stop();
  }
});
