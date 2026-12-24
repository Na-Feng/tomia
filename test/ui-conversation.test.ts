import { test } from "node:test";
import assert from "node:assert/strict";
import { extractMarkdownHeadings, parseMarkdownBlocks, parseWorkspaceFileRef } from "../src/ui/markdown.js";
import { buildConversationTurns, filterOutlineTurns, shouldShowOutline } from "../src/ui/outline.js";
import { formatUserMessageText, parseUserMessageText } from "../src/ui/messageUtils.js";
import type { ThreadItemRecord } from "../src/types.js";
import { classifyTool, extractToolCompleteMeta, extractToolStartMeta, toRelativeWorkspacePath } from "../src/tool-meta.js";
import { groupTimelineEntries, isExploreTool, isTodoTool, resolvePendingApprovalQueue, shellCommandIntent, shellDisplayLabel, summarizeExploreGroup } from "../src/ui/timelineUtils.js";



function item(seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord {
  return { seq, thread_id: "thread-1", kind, data, created_at: new Date(seq * 1000).toISOString() };
}

test("streaming unclosed fenced code renders as a code block immediately", () => {
  const blocks = parseMarkdownBlocks("答案：\n```ts\nconst value = 1\n");
  const code = blocks.at(-1);
  assert.equal(code?.kind, "code");
  assert.ok(code?.kind === "code");
  assert.equal(code.lang, "ts");
  assert.equal(code.code, "const value = 1");
});

test("closed fenced code hides headings and horizontal rules parse as blocks", () => {
  const raw = "# 标题\n\n```md\n# 代码里的标题\n```\n\n## 二级\n\n---\n\n正文";
  const blocks = parseMarkdownBlocks(raw);
  assert.ok(blocks.some((block) => block.kind === "code" && block.code.includes("# 代码里的标题")));
  assert.ok(blocks.some((block) => block.kind === "hr"));
  assert.deepEqual(extractMarkdownHeadings(raw, "turn-7"), [
    { level: 1, text: "标题", anchorId: "turn-7-h-0" },
    { level: 2, text: "二级", anchorId: "turn-7-h-1" },
  ]);
});

test("markdown heading extraction indexes only h1 through h3 in document order", () => {
  const raw = "## 二\n#### 四\n### 三\n___\n# 一";
  assert.deepEqual(extractMarkdownHeadings(raw, "turn-9"), [
    { level: 2, text: "二", anchorId: "turn-9-h-0" },
    { level: 3, text: "三", anchorId: "turn-9-h-1" },
    { level: 1, text: "一", anchorId: "turn-9-h-2" },
  ]);
});

test("user message file tags parse and format without leaking the transport prefix into the body", () => {
  assert.deepEqual(parseUserMessageText("[参考文件] @src/a.ts @docs/spec.md\n请修改实现"), {
    files: ["src/a.ts", "docs/spec.md"],
    body: "请修改实现",
  });
  assert.deepEqual(parseUserMessageText("普通消息"), { files: [], body: "普通消息" });
  assert.deepEqual(parseUserMessageText("[参考文件] not-a-file\n正文"), { files: [], body: "[参考文件] not-a-file\n正文" });
  assert.equal(formatUserMessageText("请修改实现", ["src/a.ts", "docs/spec.md"]), "[参考文件] @src/a.ts @docs/spec.md\n请修改实现");
  assert.equal(formatUserMessageText("请修改实现", []), "请修改实现");
});

test("tool metadata paths categories start extraction and completion extraction are workspace aware", () => {
  assert.equal(toRelativeWorkspacePath("/repo/", "/repo/src/a.ts"), "src/a.ts");
  assert.equal(toRelativeWorkspacePath("/repo", "/repo"), ".");
  assert.equal(toRelativeWorkspacePath("C:\\repo", "C:\\repo\\src\\a.ts"), "src/a.ts");
  assert.equal(toRelativeWorkspacePath("/repo", "./src/a.ts"), "src/a.ts");

  assert.equal(classifyTool("TodoWrite"), "todo");
  assert.equal(classifyTool("MultiEdit"), "edit");
  assert.equal(classifyTool("commandExecution"), "shell");
  assert.equal(classifyTool("view_file"), "read");
  assert.equal(classifyTool("grep_search"), "search");
  assert.equal(classifyTool("WebFetch"), "web");
  assert.equal(classifyTool("custom_tool"), "other");

  const edit = extractToolStartMeta("Edit", {
    file_path: "/repo/src/a.ts",
    old_string: "one\ntwo\n",
    new_string: "one\nthree\n",
  }, "/repo");
  assert.equal(edit.category, "edit");
  assert.equal(edit.file_path, "src/a.ts");
  assert.equal(edit.additions, 1);
  assert.equal(edit.deletions, 1);
  assert.ok(String(edit.patch_preview).includes("- two"));
  assert.ok(String(edit.patch_preview).includes("+ three"));

  const todo = extractToolStartMeta("TodoWrite", { todos: [
    { content: "done", status: "done" },
    { step: "run", status: "running" },
    { title: "later" },
  ] }, "/repo");
  assert.deepEqual(todo.todos, [
    { content: "done", status: "completed" },
    { content: "run", status: "in_progress" },
    { content: "later", status: "pending" },
  ]);

  const shell = extractToolCompleteMeta("Bash", { exitCode: 0, durationMs: 21, stdout: "ok\n", stderr: "warn\n" }, {}, "/repo");
  assert.equal(shell.exit_code, 0);
  assert.equal(shell.duration_ms, 21);
  assert.equal(shell.output_text, "ok\nwarn\n");

  const completedEdit = extractToolCompleteMeta("fileChange", { changes: [{ path: "src/a.ts", diff: "--- a\n+++ b\n-old\n+new" }] }, {}, "/repo", 33);
  assert.equal(completedEdit.additions, 1);
  assert.equal(completedEdit.deletions, 1);
  assert.equal(completedEdit.duration_ms, 33);
  assert.ok(String(completedEdit.patch_preview).includes("+ new"));
});

test("timeline grouping merges only consecutive explore tools and summarizes reads plus searches", () => {
  const rows = [
    item(1, "tool", { name: "Read", category: "read", file_path: "src/a.ts", status: "done" }),
    item(2, "tool", { name: "Read", category: "read", file_path: "src/b.ts", status: "done" }),
    item(3, "tool", { name: "Grep", category: "search", pattern: "needle", status: "done" }),
    item(4, "assistant", { text: "text" }),
    item(5, "tool", { name: "Edit", category: "edit", file_path: "src/a.ts", status: "done" }),
    item(6, "tool", { name: "Read", category: "read", file_path: "src/c.ts", status: "done" }),
  ];
  const grouped = groupTimelineEntries(rows);
  assert.deepEqual(grouped.map((entry) => entry.type), ["explore", "single", "single", "explore"]);
  assert.equal(grouped[0]?.type === "explore" ? grouped[0].items.length : 0, 3);
  assert.equal(isExploreTool(rows[0]!), true);
  assert.equal(isTodoTool(item(7, "tool", { name: "TodoWrite", todos: [] })), true);
  assert.equal(summarizeExploreGroup([rows[0]!], "/repo"), "查阅了 src/a.ts");
  assert.equal(summarizeExploreGroup([rows[0]!, rows[1]!], "/repo"), "查阅了 a.ts 等 2 个文件");
  assert.equal(summarizeExploreGroup([rows[2]!], "/repo"), "搜索了 needle");
  assert.equal(summarizeExploreGroup([rows[0]!, rows[1]!, rows[2]!], "/repo"), "查阅了 a.ts 等 2 个文件，搜索了 needle");
});

test("read-only shell commands map to intent labels and fold into explore groups while mutations stay separate", () => {
  assert.equal(shellCommandIntent("ls -la")?.label, "浏览目录结构");
  assert.equal(shellCommandIntent("rg -n foo src/")?.label, "搜索代码引用");
  assert.equal(shellCommandIntent("cat src/app.ts")?.exploreKind, "read");
  assert.equal(shellCommandIntent("grep foo > out.txt")?.exploreKind, undefined);
  assert.equal(shellCommandIntent("npm test")?.label, "运行测试");
  assert.equal(shellCommandIntent("cd /repo && git diff")?.exploreKind, "read");

  const withSummary = item(1, "tool", { name: "Bash", category: "shell", command: "grep -rn foo src", summary: "查找鉴权入口", status: "done" });
  assert.equal(shellDisplayLabel(withSummary), "查找鉴权入口");

  const rows = [
    item(1, "tool", { name: "Bash", category: "shell", command: "ls -la", status: "done" }),
    item(2, "tool", { name: "Bash", category: "shell", command: "grep -rn needle src", status: "done" }),
    item(3, "tool", { name: "Bash", category: "shell", command: "npm test", status: "done" }),
    item(4, "tool", { name: "Bash", category: "shell", command: "ls -la", status: "done", exit_code: 2 }),
  ];
  assert.equal(isExploreTool(rows[0]!), true);
  assert.equal(isExploreTool(rows[2]!), false);
  assert.equal(isExploreTool(rows[3]!), false);
  const grouped = groupTimelineEntries(rows);
  assert.deepEqual(grouped.map((entry) => entry.type), ["explore", "single", "single"]);
  assert.equal(summarizeExploreGroup([rows[0]!, rows[1]!]), "探索代码库（搜索 2 项）");
});

test("cross-engine shell start metadata preserves descriptions and strips synthetic command prefixes", () => {
  const claudeMeta = extractToolStartMeta("Bash", { command: "grep -rn auth src", description: "搜索鉴权代码" }, "/repo");
  assert.equal(claudeMeta.summary, "搜索鉴权代码");
  assert.equal(shellDisplayLabel(item(1, "tool", { name: "Bash", ...claudeMeta, status: "done" })), "搜索鉴权代码");

  const agyMeta = extractToolStartMeta("run_command", { CommandLine: "ls -la", toolSummary: "列出工作区目录" }, "/repo");
  assert.equal(agyMeta.summary, "列出工作区目录");
  assert.equal(shellDisplayLabel(item(2, "tool", { name: "run_command", ...agyMeta, status: "done" })), "列出工作区目录");

  const codexMeta = extractToolStartMeta("commandExecution", { command: ["/bin/zsh", "-lc", "rg -n foo src"] }, "/repo");
  assert.equal(codexMeta.summary, "commandExecution");
  const codexItem = item(3, "tool", { name: "commandExecution", ...codexMeta, status: "done" });
  assert.equal(shellDisplayLabel(codexItem), "搜索代码引用");
  assert.equal(isExploreTool(codexItem), true);

  const piMeta = extractToolStartMeta("bash", { command: "cat src/a.ts" }, "/repo");
  assert.equal(piMeta.summary, "bash");
  const piItem = item(4, "tool", { name: "bash", ...piMeta, status: "done" });
  assert.equal(shellDisplayLabel(piItem), "查阅文件内容");
  assert.equal(isExploreTool(piItem), true);

  const acpMeta = extractToolStartMeta("execute", { command: "npm test", title: "运行单元测试" }, "/repo");
  assert.equal(acpMeta.category, "shell");
  assert.equal(acpMeta.summary, "运行单元测试");
  const acpItem = item(5, "tool", { name: "execute", ...acpMeta, status: "done" });
  assert.equal(shellDisplayLabel(acpItem), "运行单元测试");
  assert.equal(isExploreTool(acpItem), false);

  const longCmd = `grep -rn "very_long_pattern_${"x".repeat(130)}" src/`;
  const legacyItem = item(6, "tool", { name: "Bash", category: "shell", command: longCmd, summary: `Bash: ${longCmd.slice(0, 120)}`, status: "done" });
  assert.equal(shellDisplayLabel(legacyItem), "搜索代码引用");

  assert.equal(shellCommandIntent('/bin/bash -c "git status --short"')?.exploreKind, "read");
  assert.equal(shellCommandIntent('cmd.exe /d /s /c "dir /b"')?.label, "浏览目录结构");
  assert.equal(shellCommandIntent('powershell -NoProfile -Command "cat README.md"')?.exploreKind, "read");
});

test("conversation outline groups leading items turns headings approvals and errors", () => {
  const structure = buildConversationTurns([
    item(1, "notice", { kind: "info", message: "恢复会话" }),
    item(2, "user", { text: "[参考文件] @src/app.ts\n  第一个问题\n更多上下文" }),
    item(3, "assistant", { text: "# 总览\n正文\n### 细节" }),
    item(4, "tool", { name: "Read", status: "done" }),
    item(5, "approval", { approval_id: "approval-1", state: "PENDING" }),
    item(6, "notice", { kind: "error", message: "失败" }),
    item(7, "user", { text: "", images: [{ uri: "a" }, { uri: "b" }] }),
    item(8, "assistant", { text: "## 第二轮" }),
  ]);

  assert.equal(structure.leading.length, 1);
  assert.equal(structure.turns.length, 2);
  assert.equal(structure.turns[0]?.anchorId, "turn-section-2");
  assert.equal(structure.turns[0]?.title, "第一个问题");
  assert.equal(structure.turns[0]?.toolCount, 1);
  assert.equal(structure.turns[0]?.hasPendingApproval, true);
  assert.equal(structure.turns[0]?.pendingApprovalId, "approval-1");
  assert.equal(structure.turns[0]?.hasError, true);
  assert.deepEqual(structure.turns[0]?.headings, [
    { level: 1, title: "总览", anchorId: "turn-3-h-0" },
    { level: 3, title: "细节", anchorId: "turn-3-h-1" },
  ]);
  assert.equal(structure.turns[1]?.title, "图片提问 (2)");
  const fileOnly = buildConversationTurns([item(9, "user", { text: "[参考文件] @src/app.ts @README.md\n" })]).turns;
  assert.equal(fileOnly[0]?.title, "src/app.ts README.md");
  assert.equal(structure.turns[1]?.headings[0]?.anchorId, "turn-8-h-0");
});

test("outline filtering keeps matching turn titles or matching headings only", () => {
  const { turns } = buildConversationTurns([
    item(1, "user", { text: "数据库修复" }),
    item(2, "assistant", { text: "# 方案\n### 迁移步骤" }),
    item(3, "user", { text: "界面调整" }),
    item(4, "assistant", { text: "## 布局" }),
  ]);

  const titleMatches = filterOutlineTurns(turns, "数据库");
  assert.equal(titleMatches.length, 1);
  assert.equal(titleMatches[0]?.headings.length, 2);
  const headingMatches = filterOutlineTurns(turns, "迁移");
  assert.equal(headingMatches.length, 1);
  assert.deepEqual(headingMatches[0]?.headings.map((heading) => heading.title), ["迁移步骤"]);
  assert.equal(filterOutlineTurns(turns, "不存在").length, 0);
  assert.equal(filterOutlineTurns(turns, " ").length, 2);
});

test("outline visibility requires multiple turns or at least two headings", () => {
  const single = buildConversationTurns([
    item(1, "user", { text: "问题" }),
    item(2, "assistant", { text: "# 一节" }),
  ]).turns;
  assert.equal(shouldShowOutline(single), false);
  const headings = buildConversationTurns([
    item(1, "user", { text: "问题" }),
    item(2, "assistant", { text: "# 一节\n## 二节" }),
  ]).turns;
  assert.equal(shouldShowOutline(headings), true);
  assert.equal(shouldShowOutline([single[0]!, single[0]!]), true);
});

test("conversation outline tracks pendingApprovalKind for question items", () => {
  const structure = buildConversationTurns([
    item(1, "user", { text: "需求" }),
    item(2, "approval", { approval_id: "approval-q", state: "PENDING", kind: "question" }),
    item(3, "user", { text: "第二轮" }),
    item(4, "approval", { approval_id: "approval-p", state: "PENDING", kind: "permission" }),
  ]);
  assert.equal(structure.turns[0]?.pendingApprovalKind, "question");
  assert.equal(structure.turns[0]?.pendingApprovalId, "approval-q");
  assert.equal(structure.turns[1]?.pendingApprovalKind, "permission");
});

test("markdown parses nested and task lists", () => {
  const blocks = parseMarkdownBlocks("- 父级\n  - [x] 已完成\n  - [ ] 未完成\n    1. 孙子\n- 下项");
  const list = blocks[0];
  assert.equal(list?.kind, "ul");
  assert.ok(list?.kind === "ul");
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0]?.children?.[0]?.kind, "ul");
  assert.deepEqual(list.items[0]?.children?.[0]?.items.map((child) => child.checked), [true, false]);
  assert.equal(list.items[0]?.children?.[0]?.items[1]?.children?.[0]?.kind, "ol");
});

test("workspace file reference parser accepts relative refs and rejects unsafe or non-file text", () => {
  assert.deepEqual(parseWorkspaceFileRef("src/threads.ts:529"), { path: "src/threads.ts", line: 529 });
  assert.deepEqual(parseWorkspaceFileRef("src/a.ts:2-8"), { path: "src/a.ts", line: 2, endLine: 8 });
  assert.deepEqual(parseWorkspaceFileRef("README.md"), { path: "README.md" });
  assert.equal(parseWorkspaceFileRef("../secret.ts"), null);
  assert.equal(parseWorkspaceFileRef("/tmp/a.ts"), null);
  assert.equal(parseWorkspaceFileRef("https://example.com/a.ts"), null);
  assert.equal(parseWorkspaceFileRef("plainword"), null);
});

test("collab outline indexes plan execution review and delivery anchors", () => {
  const { turns } = buildConversationTurns([
    item(1, "user", { text: "实现协作模式" }),
    item(2, "assistant", { text: "方案", role: "analyst", card_kind: "plan", collab: { role: "analyst" } }),
    item(3, "assistant", { text: "执行完成", role: "executor", task_id: "T-1", collab: { role: "executor", task_id: "T-1" } }),
    item(4, "assistant", { text: "审查", role: "reviewer", task_id: "T-1", card_kind: "review", review_round: 2, collab: { role: "reviewer", task_id: "T-1" } }),
    item(5, "assistant", { text: "终审", role: "deliverer", card_kind: "delivery", delivery_round: 1, collab: { role: "deliverer" } }),
  ]);
  assert.deepEqual(turns[0]?.headings, [
    { level: 2, title: "落地方案与任务清单", anchorId: "collab-item-2" },
    { level: 2, title: "T-1 执行", anchorId: "collab-item-3" },
    { level: 2, title: "T-1 审查（第 2 轮）", anchorId: "collab-item-4" },
    { level: 2, title: "终审验收（第 1 轮）", anchorId: "collab-item-5" },
  ]);
  assert.equal(shouldShowOutline(turns), true);
});

test("resolvePendingApprovalQueue surfaces only the earliest pending item and advances sequentially", () => {
  const empty = resolvePendingApprovalQueue([
    item(1, "user", { text: "提交代码" }),
    item(2, "approval", { approval_id: "q-0", kind: "question", state: "APPROVED" }),
  ]);
  assert.equal(empty.activeId, undefined);
  assert.equal(empty.queuedCount, 0);
  assert.equal(empty.queuedSeqs.size, 0);

  const parallelQuestions = [
    item(1, "user", { text: "提交代码并打 tag" }),
    item(2, "approval", { approval_id: "q-1", kind: "question", state: "PENDING" }),
    item(3, "approval", { approval_id: "q-2", kind: "question", state: "PENDING" }),
    item(4, "approval", { approval_id: "q-3", kind: "question", state: "PENDING" }),
  ];
  const firstQueue = resolvePendingApprovalQueue(parallelQuestions);
  assert.equal(firstQueue.activeId, "q-1");
  assert.equal(firstQueue.activeSeq, 2);
  assert.equal(firstQueue.queuedCount, 2);
  assert.equal(firstQueue.queuedAllQuestions, true);
  assert.deepEqual([...firstQueue.queuedSeqs], [3, 4]);

  const afterFirstAnswered = resolvePendingApprovalQueue([
    parallelQuestions[0]!,
    item(2, "approval", { approval_id: "q-1", kind: "question", state: "APPROVED" }),
    parallelQuestions[2]!,
    parallelQuestions[3]!,
  ]);
  assert.equal(afterFirstAnswered.activeId, "q-2");
  assert.equal(afterFirstAnswered.activeSeq, 3);
  assert.equal(afterFirstAnswered.queuedCount, 1);
  assert.deepEqual([...afterFirstAnswered.queuedSeqs], [4]);

  const mixed = resolvePendingApprovalQueue([
    item(1, "approval", { approval_id: "q-1", kind: "question", state: "PENDING" }),
    item(2, "approval", { approval_id: "p-1", kind: "permission", state: "PENDING" }),
  ]);
  assert.equal(mixed.activeId, "q-1");
  assert.equal(mixed.queuedCount, 1);
  assert.equal(mixed.queuedAllQuestions, false);
});

test("conversation outline keeps the first pending approval in a turn as the jump anchor", () => {
  const { turns } = buildConversationTurns([
    item(1, "user", { text: "提交并发布" }),
    item(2, "approval", { approval_id: "q-first", state: "PENDING", kind: "question" }),
    item(3, "approval", { approval_id: "p-second", state: "PENDING", kind: "permission" }),
  ]);
  assert.equal(turns[0]?.hasPendingApproval, true);
  assert.equal(turns[0]?.pendingApprovalId, "q-first");
  assert.equal(turns[0]?.pendingApprovalKind, "question");
});
