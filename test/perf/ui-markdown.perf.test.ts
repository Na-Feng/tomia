import { test } from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { parseMarkdownBlocks, splitStreamingMarkdown } from "../../src/ui/markdown.js";
import { buildCompositeMarkdown, buildLargeStreamingMarkdown } from "../markdown-fixture.js";

test("perf acceptance: character-by-character streaming slices stay within latency budget", () => {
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

test("perf acceptance: unclosed base64 image parse stays bounded", () => {
  const payload = "A".repeat(2048);
  const streaming = `![图](data:image/png;base64,${payload.slice(0, 100)}\n${payload.slice(100)}`;
  const started = performance.now();
  const blocks = parseMarkdownBlocks(streaming);
  assert.ok(performance.now() - started < 5);
  assert.equal(blocks.length, 1);
  assert.deepEqual(blocks[0], { kind: "image_loading", alt: "图" });
  assert.ok(!JSON.stringify(blocks).includes(payload.slice(0, 32)));
});

test("perf acceptance: streaming 100x6 table with 30 headings in 16-char chunks keeps frozen bytes stable and fast", () => {
  const raw = buildLargeStreamingMarkdown();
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
