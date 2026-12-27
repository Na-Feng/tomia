import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { captureWorkingTreeOid } from "../src/git-turn-snapshot.js";
import { runGit } from "../src/git.js";
import { cleanup, makeRepo } from "./helpers.js";

after(cleanup);

test("seeded snapshot index captures current files, excludes tracked runtime, and preserves the real index", async () => {
  const root = await makeRepo("snapshot-index");
  const runtime = resolve(root, ".tomia/runtime");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(resolve(runtime, "state.txt"), "runtime");
  writeFileSync(resolve(root, "tracked.txt"), "staged");
  writeFileSync(resolve(root, "deleted.txt"), "deleted");
  await runGit(root, ["add", "-A"]);
  const index = resolve(root, ".git/index");
  const before = readFileSync(index);
  writeFileSync(resolve(root, "tracked.txt"), "working tree");
  writeFileSync(resolve(root, "untracked.txt"), "new");
  const tree = await captureWorkingTreeOid(root, runtime);
  assert.ok(tree);
  assert.deepEqual(readFileSync(index), before);
  const listing = await runGit(root, ["ls-tree", "-r", "--name-only", tree!]);
  assert.match(listing.stdout, /untracked.txt/);
  assert.doesNotMatch(listing.stdout, /runtime/);
  assert.equal((await runGit(root, ["show", `${tree}:tracked.txt`])).stdout, "working tree");
  assert.equal(readFileSync(resolve(runtime, "state.txt"), "utf8"), "runtime");
  assert.deepEqual(readdirSync(resolve(runtime, "tmp")), []);
});

test("snapshot index is captured when .tomia/runtime is gitignored and untracked, as in projects Tomia initializes", async () => {
  const root = await makeRepo("snapshot-index-ignored");
  const runtime = resolve(root, ".tomia/runtime");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(resolve(root, ".tomia/.gitignore"), "runtime/\n");
  writeFileSync(resolve(root, "tracked.txt"), "staged");
  await runGit(root, ["add", "-A"]);
  const index = resolve(root, ".git/index");
  const before = readFileSync(index);
  writeFileSync(resolve(root, "tracked.txt"), "working tree");
  writeFileSync(resolve(root, "untracked.txt"), "new");
  writeFileSync(resolve(runtime, "state.txt"), "runtime");
  const tree = await captureWorkingTreeOid(root, runtime);
  assert.ok(tree);
  assert.deepEqual(readFileSync(index), before);
  const listing = await runGit(root, ["ls-tree", "-r", "--name-only", tree!]);
  assert.match(listing.stdout, /untracked.txt/);
  assert.doesNotMatch(listing.stdout, /runtime/);
  assert.equal((await runGit(root, ["show", `${tree}:tracked.txt`])).stdout, "working tree");
});
