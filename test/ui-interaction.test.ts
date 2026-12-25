import { RpcError } from "../src/ui/api.js";
import { buildConflictDiffLines, extractFileConflict, isEditorContentDirty, normalizeEditorText, resolveEditorLanguageId } from "../src/ui/editorLanguages.js";
import { buildSplitDiffRows, parseUnifiedDiff } from "../src/ui/diffParse.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyAcpSessionUpdate } from "../src/adapters/acp-shared.js";
import { applyCodexNotification } from "../src/adapters/codex.js";
import { AsyncQueue } from "../src/adapters/util.js";
import { extractToolCompleteMeta, extractToolStartMeta } from "../src/tool-meta.js";
import type { EngineEvent, EventRecord, ThreadItemRecord, ThreadRecord } from "../src/types.js";
import { buildEventNotification } from "../src/ui/desktop.js";
import { buildConversationTurns } from "../src/ui/outline.js";
import {
  appendPromptHistory, clearThreadDraft, draftKey, loadThreadDraft,
  resetDraftMemoryForTest, saveThreadDraft, stepPromptHistory,
} from "../src/ui/composerDrafts.js";
import {
  dispatchComposerCommand, formatQuoteSnippet, mergeComposerText, subscribeComposerCommand,
} from "../src/ui/composerBridge.js";
import { clearToasts, dismissToast, getToastsSnapshot, pushToast, subscribeToasts } from "../src/ui/toast.js";
import {
  computeDocumentTitle, extractLatestTodos, extractTurnFileChanges,
  searchConversationTurns, summarizeThreadAttention,
} from "../src/ui/turnInsights.js";
import { resolveOptimisticDraftWorkspace } from "../src/ui/storeTypes.js";
import { applyDurableEvent, reconcileThreadsList, refreshThreadsListOp, type StoreEventsHost } from "../src/ui/storeEvents.js";
import { resolvePopoverPlacement } from "../src/ui/popoverPlacement.js";
import {
  abbreviateHomePath, buildBreadcrumbs, disambiguateWorkspaceLabels, filterDirectoryEntries, filterRecentWorkspaces,
  formatParentLocation, isDirectPathInput,
} from "../src/ui/directoryPickerUtils.js";

function makeItem(seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord {
  return { seq, thread_id: "th-1", kind, data, created_at: new Date(seq * 1000).toISOString() };
}

function makeThread(id: string, status: ThreadRecord["status"], title = id): ThreadRecord {
  return {
    id, title, engine: "codex", cwd: "/repo", project_root: "/repo", workspace_mode: "project",
    base_commit: "abc123", worker_id: "w-1",
    status, created_at: "2026-12-08T00:00:00Z", updated_at: "2026-12-08T00:00:00Z",
  };
}


function makeEventsHost(threads: ThreadRecord[]) {
  const calls = { refresh: 0, reloads: [] as string[] };
  const host = {
    state: {
      appliedSeq: 0,
      threads,
      activeThreadId: threads[0]?.id ?? null,
      itemsByThread: {},
      liveDeltaByThread: {},
      livePhaseByThread: {},
      liveThinkingByThread: {},
      liveToolOutputByKey: {},
      streamStatsByThread: {},
      promptSuggestionByThread: {},
      queuedByThread: {},
    } as StoreEventsHost["state"],
    set(partial: Partial<StoreEventsHost["state"]>) {
      host.state = { ...host.state, ...partial };
    },
    lastStreamActivityAt: 0,
    deltaQueue: new Map<string, string>(),
    thinkingQueue: new Map<string, { text: string; startedAt: number }>(),
    toolOutputQueue: new Map<string, string>(),
    pipeline: { scheduleEventRefresh: () => undefined },
    startStreamStats: () => undefined,
    clearStreamStats: () => undefined,
    loadThread: async () => undefined,
    refreshWorkspace: async () => undefined,
    startNewThreadDraft: () => undefined,
    threadsVersion: 0,
    scheduleThreadsRefresh: () => { calls.refresh += 1; },
    scheduleThreadReload: (threadId: string) => { calls.reloads.push(threadId); },
  } as StoreEventsHost;
  return { host, calls };
}

test("reconcileThreadsList returns stable array and unchanged thread references", () => {
  const first = makeThread("th-a", "IDLE", "甲");
  const second = makeThread("th-b", "RUNNING", "乙");
  const prev = [first, second];
  assert.equal(reconcileThreadsList(prev, [first, second]), prev);

  const changedFirst = { ...first, status: "RUNNING" as const };
  const clonedSecond = { ...second };
  const next = reconcileThreadsList(prev, [changedFirst, clonedSecond]);
  assert.notEqual(next, prev);
  assert.equal(next[0], changedFirst);
  assert.equal(next[1], second);
});

test("thread.usage patches usage without scheduling list or thread refreshes", () => {
  const { host, calls } = makeEventsHost([makeThread("th-1", "RUNNING")]);
  const usage = { input_tokens: 10, output_tokens: 4, cost_usd: 0.01, updated_at: "2026-12-08T00:00:01Z" };
  applyDurableEvent(host, { seq: 1, ts: "2026-12-08T00:00:01Z", type: "thread.usage", payload: { thread_id: "th-1", usage } });
  assert.equal(host.state.threads[0]!.usage, usage);
  assert.equal(calls.refresh, 0);
  assert.deepEqual(calls.reloads, []);
});

test("known-thread assistant, tool, and thinking items do not refresh the thread list", () => {
  for (const kind of ["assistant", "tool", "thinking"] as const) {
    const { host, calls } = makeEventsHost([makeThread("th-1", "RUNNING")]);
    applyDurableEvent(host, {
      seq: 1,
      ts: "2026-12-08T00:00:01Z",
      type: "thread.item",
      payload: { thread_id: "th-1", item: makeItem(1, kind, kind === "assistant" ? { text: "完成" } : kind === "thinking" ? { text: "思考" } : { name: "Read", status: "done" }) },
    });
    assert.equal(calls.refresh, 0, kind);
    assert.deepEqual(calls.reloads, [], kind);
  }
});

test("thread.idle patches status synchronously and schedules coalesced refresh and reload", () => {
  const { host, calls } = makeEventsHost([makeThread("th-1", "RUNNING")]);
  const before = host.threadsVersion;
  applyDurableEvent(host, { seq: 1, ts: "2026-12-08T00:00:01Z", type: "thread.idle", payload: { thread_id: "th-1" } });
  assert.equal(host.state.threads[0]!.status, "IDLE");
  assert.ok(host.threadsVersion > before);
  assert.equal(calls.refresh, 1);
  assert.deepEqual(calls.reloads, ["th-1"]);
});

test("thread.compacted clears compacting live phase on idle thread", () => {
  const { host, calls } = makeEventsHost([makeThread("th-1", "IDLE")]);
  host.set({ livePhaseByThread: { "th-1": { phase: "compacting" } } });
  applyDurableEvent(host, { seq: 1, ts: "2026-12-08T00:00:01Z", type: "thread.compacted", payload: { thread_id: "th-1" } });
  assert.equal(host.state.livePhaseByThread["th-1"], undefined);
  assert.equal(calls.refresh, 1);
  assert.deepEqual(calls.reloads, ["th-1"]);
});

test("stale thread.list response cannot revert a synchronously idle thread to running", async () => {
  const running = makeThread("th-1", "RUNNING");
  const { host } = makeEventsHost([running]);
  let resolveFetch!: (threads: ThreadRecord[]) => void;
  const pending = refreshThreadsListOp(host, () => new Promise<ThreadRecord[]>((resolve) => { resolveFetch = resolve; }));
  applyDurableEvent(host, { seq: 1, ts: "2026-12-08T00:00:01Z", type: "thread.idle", payload: { thread_id: "th-1" } });
  resolveFetch([{ ...running, status: "RUNNING" }]);
  await pending;
  assert.equal(host.state.threads[0]!.status, "IDLE");
});

test("per-thread composer drafts isolate per thread, clear cleanly, and preserve attachments", () => {
  resetDraftMemoryForTest();
  assert.equal(draftKey(undefined), "__draft__");
  assert.equal(draftKey("th-a"), "th-a");
  saveThreadDraft("th-a", { text: "修复构建", attachedFiles: ["src/a.ts"], contextAttachments: [] });
  saveThreadDraft("th-b", { text: "审查重构", attachedFiles: ["src/b.ts"], contextAttachments: [] });
  assert.deepEqual(loadThreadDraft("th-a"), { text: "修复构建", attachedFiles: ["src/a.ts"], contextAttachments: [] });
  assert.deepEqual(loadThreadDraft("th-b"), { text: "审查重构", attachedFiles: ["src/b.ts"], contextAttachments: [] });
  clearThreadDraft("th-a");
  assert.deepEqual(loadThreadDraft("th-a"), { text: "", attachedFiles: [], contextAttachments: [] });
  assert.equal(loadThreadDraft("th-b").text, "审查重构");
});

test("prompt history deduplicates consecutive entries and navigates prev/next restoring stashed draft", () => {
  let history: string[] = [];
  history = appendPromptHistory(history, "first prompt");
  history = appendPromptHistory(history, "first prompt");
  history = appendPromptHistory(history, "second prompt");
  assert.deepEqual(history, ["first prompt", "second prompt"]);

  const up1 = stepPromptHistory(history, -1, "unsent draft", "", "prev");
  assert.equal(up1.changed, true);
  assert.equal(up1.cursor, 1);
  assert.equal(up1.text, "second prompt");
  assert.equal(up1.stashed, "unsent draft");

  const up2 = stepPromptHistory(history, up1.cursor, up1.text, up1.stashed, "prev");
  assert.equal(up2.cursor, 0);
  assert.equal(up2.text, "first prompt");

  const upBound = stepPromptHistory(history, up2.cursor, up2.text, up2.stashed, "prev");
  assert.equal(upBound.changed, false);

  const down1 = stepPromptHistory(history, up2.cursor, up2.text, up2.stashed, "next");
  assert.equal(down1.cursor, 1);
  assert.equal(down1.text, "second prompt");

  const down2 = stepPromptHistory(history, down1.cursor, down1.text, down1.stashed, "next");
  assert.equal(down2.cursor, -1);
  assert.equal(down2.text, "unsent draft");
});

test("composerBridge formats file/line quotes, merges text cleanly, and notifies subscribers", () => {
  assert.equal(formatQuoteSnippet("const x = 1;\nconst y = 2;", "src/a.ts", 42), "关于 `src/a.ts:42`：\n> const x = 1;\n> const y = 2;\n\n");
  assert.equal(formatQuoteSnippet("关键结论"), "> 关键结论\n\n");
  assert.equal(mergeComposerText("", "> quote\n\n"), "> quote\n\n");
  assert.equal(mergeComposerText("已有内容", "> quote\n\n"), "已有内容\n\n> quote\n\n");

  const received: string[] = [];
  const off = subscribeComposerCommand((cmd) => received.push(cmd.type));
  dispatchComposerCommand({ type: "focus" });
  dispatchComposerCommand({ type: "quote", quote: "hi" });
  off();
  dispatchComposerCommand({ type: "focus" });
  assert.deepEqual(received, ["focus", "quote"]);
});

test("toast store deduplicates, caps at 4 items, and notifies listeners", () => {
  clearToasts();
  let ticks = 0;
  const off = subscribeToasts(() => { ticks += 1; });
  const id1 = pushToast("已复制", "ok", 60_000);
  const id1Dup = pushToast("已复制", "ok", 60_000);
  assert.equal(id1, id1Dup);
  assert.equal(getToastsSnapshot().length, 1);
  for (let i = 0; i < 5; i++) pushToast(`msg-${i}`, "info", 60_000);
  assert.equal(getToastsSnapshot().length, 4);
  dismissToast(getToastsSnapshot()[0]!.id);
  assert.equal(getToastsSnapshot().length, 3);
  assert.ok(ticks >= 4);
  off();
  clearToasts();
  assert.equal(getToastsSnapshot().length, 0);
});

test("turnInsights aggregates changed files, extracts live todos, searches turns and computes attention/title", () => {
  const items: ThreadItemRecord[] = [
    makeItem(1, "user", { text: "重构路由与认证" }),
    makeItem(2, "tool", { name: "TodoWrite", status: "done", todos: [{ content: "梳理路由", status: "completed" }, { content: "实现鉴权", status: "in_progress" }, { content: "补单测", status: "pending" }] }),
    makeItem(3, "tool", { name: "Edit", file_path: "/repo/src/router.ts", additions: 10, deletions: 2, status: "done" }),
    makeItem(4, "tool", { name: "Edit", file_path: "src/router.ts", additions: 4, deletions: 1, status: "done" }),
    makeItem(5, "tool", { name: "Write", file_path: "/repo/src/auth.ts", additions: 25, deletions: 0, status: "done" }),
    makeItem(6, "assistant", { text: "已完成鉴权中间件与路由守卫。" }),
  ];

  const changes = extractTurnFileChanges(items, "/repo");
  assert.deepEqual(changes, [
    { path: "src/router.ts", additions: 14, deletions: 3, edits: 2, created: false },
    { path: "src/auth.ts", additions: 25, deletions: 0, edits: 1, created: true },
  ]);

  const todos = extractLatestTodos(items);
  assert.ok(todos);
  assert.equal(todos.done, 1);
  assert.equal(todos.total, 3);
  assert.equal(todos.current?.content, "实现鉴权");

  const { turns } = buildConversationTurns(items);
  const hits = searchConversationTurns(turns, "鉴权");
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.turnSeq, 1);
  assert.ok(hits[0]!.snippet.includes("鉴权"));

  const tWait = makeThread("t1", "WAITING_APPROVAL", "等待审批");
  const tRun = makeThread("t2", "RUNNING", "执行中");
  const tIdle = makeThread("t3", "IDLE", "重构任务");
  const summary = summarizeThreadAttention([tWait, tRun, tIdle]);
  assert.equal(summary.waiting.length, 1);
  assert.equal(summary.running.length, 1);
  assert.equal(computeDocumentTitle([tWait, tRun, tIdle], tIdle), "(1 待处理) Tomia");
  assert.equal(computeDocumentTitle([tRun, tIdle], tIdle), "● 运行中 (1) · Tomia");
  assert.equal(computeDocumentTitle([tIdle], tIdle), "重构任务 · Tomia");
  assert.equal(computeDocumentTitle([]), "Tomia");
});

test("multi-engine plan events (Codex, ACP, Pi, Claude TaskCreate/TaskUpdate) normalize into live todo snapshots", async () => {
  const codexEvents = new AsyncQueue<EngineEvent>();
  applyCodexNotification({ text: "", events: codexEvents }, "turn/plan/updated", {
    explanation: "Proceeding with migration",
    plan: [
      { step: "检查协议结构", status: "completed" },
      { step: "修改适配器", status: "inProgress" },
      { step: "运行全量验证", status: "pending" },
    ],
  });
  codexEvents.close();
  const codexList: EngineEvent[] = [];
  for await (const ev of codexEvents) codexList.push(ev);
  assert.equal(codexList.length, 2);
  assert.equal(codexList[0]?.type, "tool.started");
  if (codexList[0]?.type === "tool.started") {
    assert.equal(codexList[0].name, "update_plan");
    assert.equal(codexList[0].toolCallId, "plan");
    const meta = extractToolStartMeta(codexList[0].name, codexList[0].input, "/repo");
    const snap = extractLatestTodos([makeItem(1, "tool", { name: "update_plan", status: "done", ...meta })]);
    assert.deepEqual(snap?.todos, [
      { content: "检查协议结构", status: "completed" },
      { content: "修改适配器", status: "in_progress" },
      { content: "运行全量验证", status: "pending" },
    ]);
  }

  const acpEvents = new AsyncQueue<EngineEvent>();
  applyAcpSessionUpdate({ text: "", costSeen: 0, toolNames: new Map(), events: acpEvents }, {
    sessionUpdate: "plan",
    entries: [
      { content: "读取源码", status: "completed", priority: "high" },
      { content: "编写界面", status: "in_progress", priority: "medium" },
    ],
  });
  acpEvents.close();
  const acpList: EngineEvent[] = [];
  for await (const ev of acpEvents) acpList.push(ev);
  assert.equal(acpList.length, 2);
  if (acpList[0]?.type === "tool.started") {
    const meta = extractToolStartMeta(acpList[0].name, acpList[0].input, "/repo");
    const snap = extractLatestTodos([makeItem(2, "tool", { name: "update_plan", status: "done", ...meta })]);
    assert.equal(snap?.done, 1);
    assert.equal(snap?.total, 2);
    assert.equal(snap?.current?.content, "编写界面");
  }

  const piMeta = extractToolStartMeta("update_plan", {
    steps: [
      { title: "核对数据库", status: "completed" },
      { title: "补齐单测", status: "in_progress" },
    ],
  }, "/repo");
  const piSnap = extractLatestTodos([makeItem(3, "tool", { name: "update_plan", status: "done", ...piMeta })]);
  assert.equal(piSnap?.done, 1);
  assert.equal(piSnap?.current?.content, "补齐单测");

  const create1Start = extractToolStartMeta("TaskCreate", { subject: "分析日志" }, "/repo");
  const create1Done = extractToolCompleteMeta("TaskCreate", { text: "Task #10 created successfully" }, create1Start, "/repo");
  const create2Start = extractToolStartMeta("TaskCreate", { subject: "修复竞争条件" }, "/repo");
  const create2Done = extractToolCompleteMeta("TaskCreate", { taskId: "11" }, create2Start, "/repo");
  const create3Start = extractToolStartMeta("TaskCreate", { subject: "临时草稿" }, "/repo");
  const create3Done = extractToolCompleteMeta("TaskCreate", { taskId: "12" }, create3Start, "/repo");
  const update1 = extractToolStartMeta("TaskUpdate", { taskId: "10", status: "completed" }, "/repo");
  const update2 = extractToolStartMeta("TaskUpdate", { taskId: "11", status: "in_progress" }, "/repo");
  const delete3 = extractToolStartMeta("TaskUpdate", { taskId: "12", status: "deleted" }, "/repo");

  const claudeSnap = extractLatestTodos([
    makeItem(10, "tool", { name: "TaskCreate", status: "done", ...create1Start, ...create1Done }),
    makeItem(11, "tool", { name: "TaskCreate", status: "done", ...create2Start, ...create2Done }),
    makeItem(12, "tool", { name: "TaskCreate", status: "done", ...create3Start, ...create3Done }),
    makeItem(13, "tool", { name: "TaskUpdate", status: "done", ...update1 }),
    makeItem(14, "tool", { name: "TaskUpdate", status: "done", ...update2 }),
    makeItem(15, "tool", { name: "TaskUpdate", status: "done", ...delete3 }),
  ]);
  assert.deepEqual(claudeSnap?.todos, [
    { content: "分析日志", status: "completed" },
    { content: "修复竞争条件", status: "in_progress" },
  ]);
  assert.equal(claudeSnap?.done, 1);
  assert.equal(claudeSnap?.total, 2);
});

test("optimistic draft workspace resolution reuses valid state and recent metadata", () => {
  const current = { valid: true, path: "/repo/alpha", name: "alpha-custom", is_git: false, branch: "main" };
  assert.equal(resolveOptimisticDraftWorkspace("/repo/alpha", current, []), current);

  const recent = [{ path: "/repo/beta", name: "Beta", is_git: false, last_used_at: "2026-12-08T00:00:00Z" }];
  assert.deepEqual(resolveOptimisticDraftWorkspace("/repo/beta", null, recent), {
    valid: true, path: "/repo/beta", name: "Beta", is_git: false,
  });
  assert.deepEqual(resolveOptimisticDraftWorkspace("/tmp/omega", null, []), {
    valid: true, path: "/tmp/omega", name: "omega", is_git: true,
  });
});







test("popover placement constrains height to the available space above the anchor", () => {
  const placement = resolvePopoverPlacement({
    anchor: { left: 100, right: 300, top: 300, bottom: 340, width: 200 },
    panel: { width: 320, height: 520 },
    viewport: { width: 800, height: 600 },
    side: "top",
    align: "end",
    offset: 6,
  });
  assert.equal(placement.side, "top");
  assert.equal(placement.maxHeight, 286);
  assert.equal(placement.top, 8);
});

test("popover placement flips to the roomier side when neither side fits", () => {
  const placement = resolvePopoverPlacement({
    anchor: { left: 100, right: 300, top: 100, bottom: 140, width: 200 },
    panel: { width: 320, height: 300 },
    viewport: { width: 800, height: 600 },
    side: "top",
    align: "end",
    offset: 6,
  });
  assert.equal(placement.side, "bottom");
  assert.equal(placement.maxHeight, 446);
  assert.equal(placement.top, 146);
});

test("buildEventNotification covers approval, failure and collaboration completion events", () => {
  const event = (type: string, payload: Record<string, unknown>): EventRecord => ({ seq: 1, ts: new Date(0).toISOString(), type, payload });
  assert.deepEqual(buildEventNotification(event("approval.requested", { thread_id: "th-1", command: "rm -rf build" }), "迁移构建"), {
    title: "Tomia 需要审批",
    body: "迁移构建：rm -rf build",
    threadId: "th-1",
  });
  assert.deepEqual(buildEventNotification(event("thread.failed", { thread_id: "th-2", error: "engine exited" }), "修复登录"), {
    title: "Tomia 会话执行失败",
    body: "修复登录：engine exited",
    threadId: "th-2",
  });
  assert.deepEqual(buildEventNotification(event("collab.completed", { thread_id: "th-3" }), "协作迁移"), {
    title: "Tomia Ensemble 已完成",
    body: "协作迁移 已完成 Ensemble 交付",
    threadId: "th-3",
  });
  assert.deepEqual(buildEventNotification(event("collab.failed", { thread_id: "th-4" }), "协作迁移"), {
    title: "Tomia Ensemble 失败",
    body: "协作迁移 Ensemble 执行失败",
    threadId: "th-4",
  });
  assert.deepEqual(buildEventNotification(event("approval.pending", { thread_id: "th-5", kind: "permission" }), "审批会话"), {
    title: "Tomia 需要审批",
    body: "审批会话：permission",
    threadId: "th-5",
  });
  assert.equal(buildEventNotification(event("collab.failed_delivery", { thread_id: "th-6" }), "交付会话")?.title, "Tomia Ensemble 失败");
  assert.equal(buildEventNotification(event("thread.item", { thread_id: "th-1" }), "迁移构建"), undefined);
});

test("directoryPickerUtils formats compact home paths, breadcrumbs and filters cleanly", () => {
  const home = "/Users/chenzz";
  assert.equal(abbreviateHomePath("/Users/chenzz/dev/project/tomia", home), "~/dev/project/tomia");
  assert.equal(abbreviateHomePath("/Users/chenzz", home), "~");
  assert.equal(abbreviateHomePath("/opt/apps/demo", home), "/opt/apps/demo");

  assert.equal(formatParentLocation("/Users/chenzz/dev/project/tomia", home), "~/dev/project");
  assert.equal(formatParentLocation("/Users/chenzz/tomia", home), "~");
  assert.equal(formatParentLocation("/opt", home), "/");

  assert.deepEqual(buildBreadcrumbs("/Users/chenzz/dev/tomia", home), [
    { label: "~", path: "/Users/chenzz" },
    { label: "dev", path: "/Users/chenzz/dev" },
    { label: "tomia", path: "/Users/chenzz/dev/tomia" },
  ]);
  assert.deepEqual(buildBreadcrumbs("/opt/work", home), [
    { label: "/", path: "/" },
    { label: "opt", path: "/opt" },
    { label: "work", path: "/opt/work" },
  ]);

  assert.equal(isDirectPathInput("~/dev/app"), true);
  assert.equal(isDirectPathInput("/Users/chenzz"), true);
  assert.equal(isDirectPathInput("C:\\work\\app"), true);
  assert.equal(isDirectPathInput("tomia"), false);

  const recents = [
    { path: "/Users/chenzz/dev/tomia", name: "tomia", is_git: true, last_used_at: "2026-12-10T00:00:00Z" },
    { path: "/Users/chenzz/work/api", name: "api-server", is_git: true, last_used_at: "2026-12-09T00:00:00Z" },
  ];
  assert.deepEqual(filterRecentWorkspaces(recents, "API").map((r) => r.name), ["api-server"]);
  assert.deepEqual(
    filterDirectoryEntries([{ name: "desktop" }, { name: "landing" }], "land").map((e) => e.name),
    ["landing"],
  );
  assert.equal(filterDirectoryEntries([{ name: "desktop" }, { name: "landing" }], "~/dev").length, 2);

  assert.deepEqual(
    disambiguateWorkspaceLabels(["/Users/a/proj/web", "/Users/a/other/web", "/Users/a/tomia"]),
    {
      "/Users/a/proj/web": "proj/web",
      "/Users/a/other/web": "other/web",
      "/Users/a/tomia": "tomia",
    },
  );
});

test("toast supports action buttons and durable thread lifecycle events keep archivedCount synced", () => {
  clearToasts();
  let undone = false;
  const id = pushToast("已归档「你好」", "ok", 5000, { label: "撤销", onClick: () => { undone = true; } });
  const snap = getToastsSnapshot();
  assert.equal(snap.length, 1);
  assert.equal(snap[0]!.id, id);
  assert.equal(snap[0]!.action?.label, "撤销");
  snap[0]!.action?.onClick();
  assert.equal(undone, true);
  clearToasts();

  const { host, calls } = makeEventsHost([makeThread("th-1", "IDLE"), makeThread("th-2", "IDLE")]);
  host.state.archivedCount = 1;
  host.state.archivedRevision = 0;

  applyDurableEvent(host, { seq: 1, ts: "2026-12-08T00:00:01Z", type: "thread.archived", payload: { thread_id: "th-1" } });
  assert.deepEqual(host.state.threads.map((t) => t.id), ["th-2"]);
  assert.equal(host.state.archivedCount, 2);
  assert.equal(host.state.archivedRevision, 1);
  assert.equal(calls.refresh, 1);

  applyDurableEvent(host, { seq: 2, ts: "2026-12-08T00:00:02Z", type: "thread.restored", payload: { thread_id: "th-1" } });
  assert.equal(host.state.archivedCount, 1);
  assert.equal(host.state.archivedRevision, 2);

  applyDurableEvent(host, { seq: 3, ts: "2026-12-08T00:00:03Z", type: "thread.deleted", payload: { thread_id: "th-old", was_archived: true } });
  assert.equal(host.state.archivedCount, 0);
  assert.equal(host.state.archivedRevision, 3);

  applyDurableEvent(host, { seq: 4, ts: "2026-12-08T00:00:04Z", type: "thread.deleted", payload: { thread_id: "th-2", was_archived: false } });
  assert.deepEqual(host.state.threads, []);
  assert.equal(host.state.archivedCount, 0);
  assert.equal(host.state.archivedRevision, 4);
});

test("buildSplitDiffRows pairs deletions and additions side by side with empty padding", () => {
  const sample = [
    "diff --git a/a.ts b/a.ts",
    "@@ -1,3 +1,4 @@",
    " const a = 1;",
    "-const b = 2;",
    "+const b = 20;",
    "+const c = 30;",
    " export { a, b };",
  ].join("\n");
  const parsed = parseUnifiedDiff(sample);
  assert.equal(parsed.length, 1);
  const split = buildSplitDiffRows(parsed[0]!.rows);
  assert.equal(split[0]!.kind, "hunk");
  assert.equal(split[1]!.kind, "pair");
  if (split[1]!.kind === "pair") {
    assert.equal(split[1]!.left.kind, "ctx");
    assert.equal(split[1]!.right.kind, "ctx");
  }
  assert.equal(split[2]!.kind, "pair");
  if (split[2]!.kind === "pair") {
    assert.equal(split[2]!.left.kind, "del");
    assert.equal(split[2]!.left.content, "const b = 2;");
    assert.equal(split[2]!.right.kind, "add");
    assert.equal(split[2]!.right.content, "const b = 20;");
  }
  assert.equal(split[3]!.kind, "pair");
  if (split[3]!.kind === "pair") {
    assert.equal(split[3]!.left.kind, "empty");
    assert.equal(split[3]!.right.kind, "add");
    assert.equal(split[3]!.right.content, "const c = 30;");
  }
});

test("editor language resolution, dirty comparison and conflict helpers work deterministically", () => {
  assert.equal(resolveEditorLanguageId("src/app.tsx"), "tsx");
  assert.equal(resolveEditorLanguageId("src/main.ts"), "ts");
  assert.equal(resolveEditorLanguageId("config/policy.yaml"), "yaml");
  assert.equal(resolveEditorLanguageId("README.md"), "markdown");
  assert.equal(resolveEditorLanguageId("Makefile"), null);

  assert.equal(normalizeEditorText("a\r\nb\r\n"), "a\nb\n");
  assert.equal(isEditorContentDirty("a\nb\n", "a\r\nb\r\n"), false);
  assert.equal(isEditorContentDirty("a\nc\n", "a\r\nb\r\n"), true);

  const conflictError = new RpcError("conflict", -32009, {
    kind: "file_conflict",
    path: "src/a.ts",
    disk_etag: "abc",
    disk_mtime_ms: 123,
    disk_content: "line1\nline2\n",
    disk_line_ending: "lf",
  });
  const parsed = extractFileConflict(conflictError);
  assert.deepEqual(parsed, {
    path: "src/a.ts",
    diskEtag: "abc",
    diskMtimeMs: 123,
    diskContent: "line1\nline2\n",
    diskLineEnding: "lf",
  });
  assert.equal(extractFileConflict(new RpcError("other", -32000)), null);

  const diffRows = buildConflictDiffLines("a\nb\nc", "a\nB\nc");
  assert.deepEqual(diffRows, [
    { kind: "ctx", text: "a" },
    { kind: "del", text: "b" },
    { kind: "add", text: "B" },
    { kind: "ctx", text: "c" },
  ]);
});
