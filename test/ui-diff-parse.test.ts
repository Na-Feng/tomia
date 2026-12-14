import { test } from "node:test";
import assert from "node:assert/strict";
import { parseUnifiedDiff } from "../src/ui/diffParse.js";

test("parseUnifiedDiff keeps line numbers aligned across no-newline marker", () => {
  const raw = [
    "diff --git a/a.ts b/a.ts",
    "index 111..222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,2 +1,2 @@",
    " keep",
    "-old",
    "\\ No newline at end of file",
    "+new",
    "\\ No newline at end of file",
  ].join("\n");
  const [file] = parseUnifiedDiff(raw);
  assert.equal(file?.file, "a.ts");
  assert.deepEqual(file?.rows.map((r) => [r.kind, r.oldNo, r.newNo, r.content]), [
    ["hunk", undefined, undefined, "@@ -1,2 +1,2 @@"],
    ["ctx", 1, 1, "keep"],
    ["del", 2, undefined, "old"],
    ["meta", undefined, undefined, "文件末尾无换行"],
    ["add", undefined, 2, "new"],
    ["meta", undefined, undefined, "文件末尾无换行"],
  ]);
});

test("parseUnifiedDiff turns rename, mode and binary headers into notes", () => {
  const raw = [
    "diff --git a/old.ts b/new.ts",
    "similarity index 90%",
    "rename from old.ts",
    "rename to new.ts",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "diff --git a/logo.png b/logo.png",
    "index 333..444 100644",
    "Binary files a/logo.png and b/logo.png differ",
  ].join("\n");
  const files = parseUnifiedDiff(raw);
  assert.deepEqual(files.map((f) => f.file), ["new.ts", "run.sh", "logo.png"]);
  assert.deepEqual(files[0]?.rows.map((r) => r.kind), ["meta", "hunk", "del", "add"]);
  assert.equal(files[0]?.rows[0]?.content, "原路径：old.ts");
  assert.deepEqual(files[1]?.rows.map((r) => r.content), ["原权限：100644", "新权限：100755"]);
  assert.deepEqual(files[2]?.rows.map((r) => r.content), ["二进制文件，无法显示文本 Diff"]);
});

test("parseUnifiedDiff treats header-like content inside hunks as code", () => {
  const raw = ["diff --git a/a.md b/a.md", "@@ -1 +1 @@", "-index old", "+old mode on"].join("\n");
  const [file] = parseUnifiedDiff(raw);
  assert.deepEqual(file?.rows.map((r) => [r.kind, r.content]), [["hunk", "@@ -1 +1 @@"], ["del", "index old"], ["add", "old mode on"]]);
});


