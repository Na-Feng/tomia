import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { countIndexedHeadings, parseMarkdownBlocks, splitStreamingMarkdown } from "../src/ui/markdown.js";

function buildCompositeMarkdown(): string {
  const tableHeader = "| " + Array.from({ length: 8 }, (_, c) => `H${c}`).join(" | ") + " |";
  const tableSep = "|" + Array.from({ length: 8 }, () => ":--").join("|") + "|";
  const tableRows = Array.from({ length: 50 }, (_, r) => "| " + Array.from({ length: 8 }, (_, c) => `r${r}c${c}`).join(" | ") + " |").join("\n");
  return [
    "# ",
    "## 标题二",
    "### ",
    "#### 标题四",
    "",
    "普通段落第一行",
    "普通段落第二行",
    "",
    "- ",
    "- alpha",
    "  - nested-a",
    "  - nested-b",
    "* ",
    "* beta",
    "1. ",
    "1. first",
    "2. second",
    "",
    "- [ ] ",
    "- [x] done-task",
    "- [ ] todo-task",
    "",
    "> 引用一",
    "> 引用二",
    "",
    "---",
    "",
    tableHeader,
    tableSep,
    tableRows,
    "",
    "```ts",
    "const a = 1;",
    "```",
    "",
    "```diff",
    "- old line",
    "+ new line",
    "",
    "结尾段落",
  ].join("\n") + "\r\n额外\r\n回车\rfixed\r";
}

test("character-by-character streaming slices never throw, never hang, and stay fast", () => {
  const raw = buildCompositeMarkdown();
  parseMarkdownBlocks(raw);
  splitStreamingMarkdown(raw);
  const totalStart = performance.now();
  for (let i = 1; i <= raw.length; i++) {
    const slice = raw.slice(0, i);
    const t0 = performance.now();
    parseMarkdownBlocks(slice);
    const t1 = performance.now();
    assert.ok(t1 - t0 < 50, `parseMarkdownBlocks prefix ${i} took ${t1 - t0}ms`);
    const t2 = performance.now();
    splitStreamingMarkdown(slice);
    const t3 = performance.now();
    assert.ok(t3 - t2 < 50, `splitStreamingMarkdown prefix ${i} took ${t3 - t2}ms`);
  }
  assert.ok(performance.now() - totalStart < 10_000, "full streaming slice sweep should complete quickly");
});

test("BUG-01 empty list markers parse as list items with empty text", () => {
  for (const src of ["- ", "* ", "1. ", "  - "]) {
    const blocks = parseMarkdownBlocks(src);
    assert.equal(blocks.length, 1, JSON.stringify(src));
    const kind = /^\s*\d/.test(src) ? "ol" : "ul";
    assert.equal(blocks[0]!.kind, kind, JSON.stringify(src));
    if (blocks[0]!.kind === "ul" || blocks[0]!.kind === "ol") {
      assert.equal(blocks[0]!.items[0]!.text, "");
    }
  }
  const task = parseMarkdownBlocks("- [ ] ");
  assert.equal(task[0]!.kind, "ul");
  if (task[0]!.kind === "ul") {
    assert.equal(task[0]!.items[0]!.checked, false);
    assert.equal(task[0]!.items[0]!.text, "");
  }
});

test("BUG-02 empty headings parse as headings with empty text", () => {
  for (const [src, level] of [["# ", 1], ["### ", 3], ["#### ", 4]] as const) {
    const blocks = parseMarkdownBlocks(src);
    assert.equal(blocks.length, 1, JSON.stringify(src));
    assert.equal(blocks[0]!.kind, "heading");
    if (blocks[0]!.kind === "heading") {
      assert.equal(blocks[0]!.level, level);
      assert.equal(blocks[0]!.text, "");
    }
  }
});

test("BUG-03 mixed crlf markers terminate and parse in order", () => {
  const blocks = parseMarkdownBlocks("- \r\n### \r\n1. \r\n");
  assert.deepEqual(blocks.map((b) => b.kind), ["ul", "heading", "ol"]);
});

test("splitStreamingMarkdown frozen blocks are append-only byte-identical while streaming", () => {
  const raw = "段落一\n\n# 标题\n\n```ts\ncode line\n```\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n结尾\n";
  let prevFrozen: string[] = [];
  for (let i = 1; i <= raw.length; i++) {
    const { frozen } = splitStreamingMarkdown(raw.slice(0, i));
    for (let j = 0; j < prevFrozen.length; j++) {
      assert.equal(frozen[j], prevFrozen[j], `frozen block ${j} mutated at prefix ${i}`);
    }
    prevFrozen = frozen;
  }
  assert.ok(prevFrozen.length >= 3, "expected multiple frozen blocks by the end");
});

test("splitStreamingMarkdown chunk parsing matches full parsing kinds and heading counts", () => {
  const raw = "# 一\n\n段落 abc\n\n## 二\n\n- a\n- b\n\n```ts\nx\n```\n\n### 三\n\n结尾\n";
  for (const i of [1, Math.floor(raw.length / 2), raw.length]) {
    const slice = raw.slice(0, i);
    const { frozen, active } = splitStreamingMarkdown(slice);
    const chunks = [...frozen, ...(active ? [active] : [])];
    const streamed = chunks.flatMap((chunk) => parseMarkdownBlocks(chunk));
    const full = parseMarkdownBlocks(slice);
    assert.deepEqual(streamed.map((b) => b.kind), full.map((b) => b.kind), `prefix ${i}`);
    assert.equal(countIndexedHeadings(streamed), countIndexedHeadings(full));
  }
});

test("partial streaming table separator stays a table without flickering to paragraph", () => {
  for (const tail of ["-", "--", "---", "--- ", "--- |", "--- | ", "--- | :", "--- | -"]) {
    const raw = `| A | B |\n| ${tail}`;
    const blocks = parseMarkdownBlocks(raw);
    assert.equal(blocks[0]!.kind, "table", JSON.stringify(raw));
  }
  const partial = parseMarkdownBlocks("| A | B |\n| --- | ");
  assert.equal(partial[0]!.kind, "table");
});

import { extractMarkdownHeadings } from "../src/ui/markdown.js";





test("multi-chunk heading offsets align with extractMarkdownHeadings anchor sequence", () => {
  const raw = "# 一\n\n段落\n\n## 二\n\n```ts\nx\n```\n\n### 三\n\n#### 四\n\n## 五\n\n结尾\n";
  const { frozen, active } = splitStreamingMarkdown(raw);
  const chunks = [...frozen, ...(active ? [active] : [])];
  const anchors: string[] = [];
  let offset = 0;
  for (const chunk of chunks) {
    const blocks = parseMarkdownBlocks(chunk);
    let hIdx = offset;
    for (const block of blocks) {
      if (block.kind === "heading" && block.level <= 3) {
        anchors.push(`turn-1-h-${hIdx}`);
        hIdx++;
      }
    }
    offset += countIndexedHeadings(blocks);
  }
  assert.deepEqual(anchors, extractMarkdownHeadings(raw, "turn-1").map((h) => h.anchorId));
});

import { buildConversationTurns, buildOutlineTicks, type TurnSection } from "../src/ui/outline.js";
import type { ThreadItemRecord } from "../src/types.js";

function makeTurn(seq: number, headings: number, extra?: Partial<TurnSection>): TurnSection {
  return {
    index: seq,
    seq,
    anchorId: `turn-section-${seq}`,
    title: `t${seq}`,
    userItem: { seq, thread_id: "t", kind: "user", data: {}, created_at: "" },
    bodyItems: [],
    headings: Array.from({ length: headings }, (_, i) => ({ level: 2 as const, title: `h${seq}-${i}`, anchorId: `turn-${seq}-h-${i}` })),
    toolCount: 0,
    hasPendingApproval: false,
    hasError: false,
    ...extra,
  };
}

function rec(seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord {
  return { seq, thread_id: "thread-1", kind, data, created_at: "" };
}

test("buildOutlineTicks tier 1 emits turn and heading ticks when entries fit", () => {
  const turns = [makeTurn(1, 3), makeTurn(2, 2)];
  const ticks = buildOutlineTicks(turns, 2, "turn-2-h-1");
  assert.equal(ticks.length, 7);
  assert.deepEqual(ticks.map((t) => t.kind), ["turn", "heading", "heading", "heading", "turn", "heading", "heading"]);
  assert.equal(ticks[4]!.active, true);
  assert.equal(ticks[6]!.active, true);
  assert.equal(ticks[0]!.active, false);
});

test("buildOutlineTicks tier 2 hides heading ticks for one turn with many headings", () => {
  const ticks = buildOutlineTicks([makeTurn(1, 60)], 1);
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0]!.kind, "turn");
});

test("buildOutlineTicks tier 2 emits one tick per turn for 25 turns", () => {
  const turns = Array.from({ length: 25 }, (_, i) => makeTurn(i + 1, i < 1 ? 10 : 0));
  const ticks = buildOutlineTicks(turns);
  assert.equal(ticks.length, 25);
  assert.ok(ticks.every((t) => t.kind === "turn"));
});

test("buildOutlineTicks tier 3 buckets 40 turns into 28 ticks preserving active and pending", () => {
  const turns = Array.from({ length: 40 }, (_, i) => makeTurn(i + 1, 0, {
    hasPendingApproval: i === 30,
  }));
  const ticks = buildOutlineTicks(turns, 20);
  assert.equal(ticks.length, 28);
  assert.equal(ticks.filter((t) => t.pending).length, 1);
  assert.equal(ticks.filter((t) => t.active).length, 1);
  assert.equal(ticks.find((t) => t.pending)?.turnSeq, 31);
  assert.equal(ticks.find((t) => t.active)?.active, true);
});

test("heading cache returns stable headings across rebuilds and updates on text change", () => {
  const items = [rec(1, "user", { text: "q" }), rec(2, "assistant", { text: "# Alpha\n## Beta" })];
  const first = buildConversationTurns(items).turns[0]!.headings;
  const second = buildConversationTurns(items).turns[0]!.headings;
  assert.deepEqual(second, first);
  assert.equal(second[0], first[0]);
  const changed = buildConversationTurns([rec(1, "user", { text: "q" }), rec(2, "assistant", { text: "# Alpha\n## Beta\n### Gamma" })]).turns[0]!.headings;
  assert.equal(changed.length, 3);
  assert.notDeepEqual(changed, first);
});



import { activeNowTickBuckets, getNowTickSnapshot, shallowEqual, subscribeNowTick } from "../src/ui/storeHooks.js";

test("shallowEqual handles primitives refs objects and null", () => {
  assert.ok(shallowEqual(1, 1));
  assert.ok(shallowEqual("a", "a"));
  const ref = { x: 1 };
  assert.ok(shallowEqual(ref, ref));
  assert.ok(shallowEqual({ a: 1, b: "x" }, { a: 1, b: "x" }));
  assert.ok(!shallowEqual({ a: 1 }, { a: 2 }));
  assert.ok(!shallowEqual({ a: 1 }, { a: 1, b: 2 }));
  assert.ok(!shallowEqual({ a: 1, b: 2 }, { a: 1 }));
  assert.ok(!shallowEqual(null, {}));
  assert.ok(!shallowEqual({ a: null }, { a: undefined }));
  assert.ok(shallowEqual(null, null));
  assert.ok(!shallowEqual<unknown>(0, false));
});

test("subscribeNowTick shares buckets advances time and fully unsubscribes", async () => {
  const base = activeNowTickBuckets();
  let ticksA = 0;
  let ticksB = 0;
  const offA = subscribeNowTick(20, () => ticksA++);
  const offB = subscribeNowTick(20, () => ticksB++);
  assert.equal(activeNowTickBuckets(), base + 1);
  const before = getNowTickSnapshot(20);
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.ok(ticksA >= 2, `expected multiple ticks, got ${ticksA}`);
  assert.ok(ticksB >= 2);
  assert.ok(getNowTickSnapshot(20) >= before);
  offA();
  assert.equal(activeNowTickBuckets(), base + 1);
  offB();
  assert.equal(activeNowTickBuckets(), base);
});



import { groupExecutionTraces, summarizeTraceHeader, truncateParamPreview } from "../src/ui/timelineUtils.js";

test("groupExecutionTraces folds process steps but keeps interactive items outside", () => {
  const items: ThreadItemRecord[] = [];
  let seq = 0;
  const push = (kind: ThreadItemRecord["kind"], data: Record<string, unknown>) => {
    seq += 1;
    items.push({ seq, thread_id: "t", kind, data, created_at: "" });
  };
  push("user", { text: "q" });
  for (let i = 0; i < 10; i++) {
    push("thinking", { text: `think ${i}` });
    push("tool", { name: "Bash", command: `cmd${i}`, status: "done" });
    push("tool", { name: "Read", file_path: `src/f${i}.ts`, status: "done" });
  }
  push("approval", { state: "APPROVED", kind: "permission" });
  push("approval", { state: "PENDING", kind: "permission", approval_id: "a1" });
  push("tool", { name: "Edit", file_path: "src/x.ts", status: "done" });
  push("approval", { state: "PENDING", kind: "question", approval_id: "q1" });
  push("approval", { state: "APPROVED", kind: "question", approval_id: "q0" });
  push("notice", { kind: "error", message: "e" });
  push("tool", { name: "Bash", command: "ls", status: "done" });
  push("notice", { kind: "info", message: "i" });
  push("assistant", { text: "done" });
  push("tool", { name: "Bash", command: "ls2", status: "done" });

  const blocks = groupExecutionTraces(items);
  assert.equal(blocks[0]!.type, "item");
  const trace1 = blocks[1]!;
  assert.equal(trace1.type, "trace");
  if (trace1.type === "trace") assert.equal(trace1.items.length, 31);
  const types = blocks.map((b) => b.type);
  const itemKinds = blocks.filter((b) => b.type === "item").map((b) => b.type === "item" ? `${b.item.kind}:${String(b.item.data.state ?? "")}:${String(b.item.data.kind ?? "")}` : "");
  assert.ok(itemKinds.some((k) => k.startsWith("approval:PENDING:permission")), "pending permission must stay outside");
  assert.ok(itemKinds.some((k) => k.startsWith("approval:PENDING:question")), "pending question must stay outside");
  assert.ok(itemKinds.some((k) => k.startsWith("approval:APPROVED:question")), "answered question must stay outside");
  assert.ok(itemKinds.some((k) => k.startsWith("notice::error")), "error notice must stay outside");
  assert.ok(itemKinds.some((k) => k.startsWith("notice::info")), "info notice must stay outside");
  assert.ok(itemKinds.some((k) => k.startsWith("assistant")), "assistant must stay outside");
  assert.ok(types.filter((t) => t === "trace").length >= 2, "traces split around interactive items");
});

test("summarizeTraceHeader computes counts duration running and clamped summary", () => {
  const items: ThreadItemRecord[] = [
    { seq: 1, thread_id: "t", kind: "thinking", data: { text: "plan\nsecond line", duration_ms: 1200 }, created_at: "" },
    { seq: 2, thread_id: "t", kind: "tool", data: { name: "Bash", command: "npm test", status: "done", duration_ms: 800 }, created_at: "" },
    { seq: 3, thread_id: "t", kind: "tool", data: { name: "Edit", file_path: "src/a.ts", status: "running" }, created_at: "" },
  ];
  const summary = summarizeTraceHeader(items, "/repo");
  assert.equal(summary.stepCount, 3);
  assert.equal(summary.totalDurationMs, 2000);
  assert.equal(summary.running, true);
  assert.ok(summary.latestSummary.includes("src/a.ts"), summary.latestSummary);
  const done = summarizeTraceHeader(items.slice(0, 1));
  assert.equal(done.running, false);
  assert.equal(done.latestSummary, "second line");
  const withLive = summarizeTraceHeader(items, "/repo", "line one\nlatest thought");
  assert.equal(withLive.stepCount, 4);
  assert.equal(withLive.latestSummary, "latest thought");
  const liveEmpty = summarizeTraceHeader(items, "/repo", "   ");
  assert.equal(liveEmpty.latestSummary, "思考中…");
  const approval = summarizeTraceHeader([{ seq: 9, thread_id: "t", kind: "approval", data: { state: "DENIED", kind: "permission" }, created_at: "" }]);
  assert.equal(approval.latestSummary, "已拒绝操作");
  const shell = summarizeTraceHeader([{ seq: 2, thread_id: "t", kind: "tool", data: { name: "Bash", command: "x".repeat(500), status: "done" }, created_at: "" }]);
  assert.ok(shell.latestSummary.length <= 120);
});

test("truncateParamPreview clamps long spaceless strings within budget", () => {
  const long = "x".repeat(2000);
  const out = truncateParamPreview(long);
  assert.equal(out.length, 160);
  assert.ok(out.endsWith("…"));
  assert.equal(truncateParamPreview(long, 120).length, 120);
  assert.equal(truncateParamPreview("  a   b\n\nc  "), "a b c");
  assert.equal(truncateParamPreview("short"), "short");
});





test("acceptance: streaming 100x6 table with 30 headings in 16-char chunks keeps frozen bytes stable and fast", () => {
  const parts: string[] = [];
  for (let h = 1; h <= 30; h++) {
    parts.push(`${"#".repeat((h % 3) + 1)} 章节 ${h}\n\n段落 ${h} 内容\n\n`);
  }
  const header = "| " + Array.from({ length: 6 }, (_, c) => `H${c}`).join(" | ") + " |";
  const sep = "|" + Array.from({ length: 6 }, () => " --- ").join("|") + "|";
  const rows = Array.from({ length: 100 }, (_, r) => "| " + Array.from({ length: 6 }, (_, c) => `r${r}c${c}`).join(" | ") + " |").join("\n");
  const raw = parts.join("") + header + "\n" + sep + "\n" + rows + "\n\n收尾\n";

  let prevFrozen: string[] = [];
  let mutations = 0;
  let maxSplitMs = 0;
  let maxParseMs = 0;
  for (let end = 16; end <= raw.length + 16; end += 16) {
    const slice = raw.slice(0, Math.min(end, raw.length));
    const t0 = performance.now();
    const { frozen, active } = splitStreamingMarkdown(slice);
    const t1 = performance.now();
    maxSplitMs = Math.max(maxSplitMs, t1 - t0);
    for (let j = 0; j < prevFrozen.length; j++) {
      if (frozen[j] !== prevFrozen[j]) mutations++;
    }
    prevFrozen = frozen;
    const t2 = performance.now();
    parseMarkdownBlocks(active);
    const t3 = performance.now();
    maxParseMs = Math.max(maxParseMs, t3 - t2);
  }
  assert.equal(mutations, 0, "frozen chunks must stay byte-identical");
  assert.ok(maxSplitMs < 5, `slowest split ${maxSplitMs}ms`);
  assert.ok(maxParseMs < 5, `slowest active parse ${maxParseMs}ms`);
});


