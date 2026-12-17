import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { browseLocalDirectories, inspectWorkspaceDirectory, isEphemeralWorkspacePath, isForbiddenWorkspacePath, listWorkspaceChanges, listWorkspaceFiles, readWorkspaceFile, validateWorkspaceDirectory } from "../src/workspace.js";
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

    const draftChanges = await rpc<{ branch: string; files: unknown[] }>("workspace.changes");
    assert.deepEqual(draftChanges, { branch: "", files: [] });
    const draftFiles = await rpc<{ files: string[] }>("workspace.files");
    assert.deepEqual(draftFiles, { files: [] });
    const draftDiff = await rpc<{ diff: string }>("workspace.diff");
    assert.deepEqual(draftDiff, { diff: "" });
    const draftGitSources = await rpc<{ sources: unknown[] }>("context.git_sources");
    assert.deepEqual(draftGitSources, { sources: [] });
    const draftSkills = await rpc<unknown[]>("skills.list");
    assert.deepEqual(draftSkills, []);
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
