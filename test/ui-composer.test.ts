import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildEffortStops, buildFluidSpectrumGradient, effortIndexFromRatio, effortRatioForIndex,
  effortTone, formatEffortLabel, interpolateEffortAccent, resolveSelectionEffortOptions,
} from "../src/ui/effortUtils.js";
import type { DiscoverySnapshot, ThreadUsage } from "../src/types.js";
import { formatCacheUsageSummary, resolveComposerPlaceholder } from "../src/ui/composerStatusUtils.js";
import { pathBaseName } from "../src/ui/directoryPickerUtils.js";
import { resolveBootstrapWorkspaceCandidates, resolveDraftStateWhenNoWorkspace, resolveOptimisticDraftWorkspace } from "../src/ui/storeTypes.js";
import { formatLiveElapsed, formatSmartDuration, formatTokenCount } from "../src/ui/formatUtils.js";
import { composeUserMessageWithPastes, createPastedSnippet, parsePastedContentBlocks, shouldCollapsePaste, stripPastedMarkersForPlainText } from "../src/ui/pasteUtils.js";
import { predictNextPrompt } from "../src/prompt-suggestion.js";
import { applyClaudeSdkMessage, type ClaudeMessageState } from "../src/adapters/claude-code.js";
import { AsyncQueue } from "../src/adapters/util.js";
import type { EngineEvent } from "../src/types.js";

test("effort slider math and multi-tier warm paper color scale work across engines", () => {
  const stops4 = buildEffortStops(["low", "medium", "high"]);
  assert.deepEqual(stops4, [undefined, "low", "medium", "high"]);
  assert.equal(effortIndexFromRatio(0, stops4.length), 0);
  assert.equal(effortIndexFromRatio(0.16, stops4.length), 0);
  assert.equal(effortIndexFromRatio(0.18, stops4.length), 1);
  assert.equal(effortIndexFromRatio(0.65, stops4.length), 2);
  assert.equal(effortIndexFromRatio(0.85, stops4.length), 3);
  assert.equal(effortIndexFromRatio(1.5, stops4.length), 3);
  assert.equal(effortIndexFromRatio(-0.4, stops4.length), 0);
  assert.equal(effortRatioForIndex(2, 5), 0.5);
  assert.equal(formatEffortLabel(undefined), "自动");
  assert.equal(formatEffortLabel("xhigh"), "超高");

  const tiers = [undefined, "low", "medium", "high", "xhigh"].map((lvl) => effortTone(lvl));
  assert.deepEqual(tiers.map((t) => t.tier), ["auto", "low", "medium", "high", "xhigh"]);
  assert.equal(new Set(tiers.map((t) => t.color)).size, 5);
  assert.equal(new Set(tiers.map((t) => t.accent)).size, 5);
  assert.equal(new Set(tiers.map((t) => t.track)).size, 5);
  for (const t of tiers) {
    const joined = `${t.color} ${t.accent} ${t.track} ${t.soft} ${t.border}`;
    assert.doesNotMatch(joined, /#[0-9a-fA-F]{3,8}/);
    assert.doesNotMatch(joined, /var\(--(?:ok|warn|err)\)/);
    if (t.tier !== "auto") assert.match(t.color, /var\(--brand(?:-step-4)?\)/);
  }

  const grad3 = buildFluidSpectrumGradient(["low", "medium", "high"]);
  const grad4 = buildFluidSpectrumGradient(["low", "medium", "high", "xhigh"]);
  assert.ok(grad3.includes("var(--brand) 100%"));
  assert.ok(grad4.includes("var(--brand) 75%, var(--brand-step-4) 100%"));
  assert.doesNotMatch(`${grad3} ${grad4}`, /var\(--(?:ok|warn|err)\)/);
  assert.equal(interpolateEffortAccent(0, ["low", "medium", "high", "xhigh"]), "var(--border-strong)");
  assert.match(interpolateEffortAccent(0.62, ["low", "medium", "high", "xhigh"]), /^color-mix\(in srgb, var\(--brand\) \d+%, var\(--brand-step-2\)\)$/);
  assert.equal(interpolateEffortAccent(1, ["low", "medium", "high", "xhigh"]), "var(--brand-step-4)");

  const discovery: DiscoverySnapshot = {
    detected_at: "2026-12-04T00:00:00Z",
    magpie: {
      status: "online",
      base_url: "http://127.0.0.1:3425",
      configured_providers: [],
      models: [
        { id: "m-reason", label: "Reason", provider_id: "p1", source: "magpie", reasoning: true, reasoning_levels: ["low", "high"], supports_image: true },
        { id: "m-plain", label: "Plain", provider_id: "p1", source: "magpie", reasoning: false, reasoning_levels: [], supports_image: true },
      ],
    },
    engines: [
      { engine: "antigravity", installed: true, native_authenticated: true, capabilities: {}, native_models: [{ id: "gemini-4-neon", label: "Neon", provider_id: "antigravity", source: "native", reasoning: true, reasoning_levels: ["low", "medium", "high", "xhigh"], supports_image: true }] },
    ],
  };
  assert.deepEqual(resolveSelectionEffortOptions({ engine: "codex", provider_source: "native" }, discovery), ["low", "medium", "high"]);
  assert.deepEqual(resolveSelectionEffortOptions({ engine: "antigravity", provider_source: "native", model: "gemini-4-neon" }, discovery), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(resolveSelectionEffortOptions({ engine: "codex", provider_source: "magpie", provider_id: "p1", model: "m-reason" }, discovery), ["low", "high"]);
  assert.deepEqual(resolveSelectionEffortOptions({ engine: "codex", provider_source: "magpie", provider_id: "p1", model: "m-plain" }, discovery), []);
});
const testFormatTokens = (value: number): string => value >= 1000 ? `${value / 1000}K` : String(value);

test("formatCacheUsageSummary covers cumulative, recent-only and missing cache data", () => {
  const base = { input_tokens: 10000, output_tokens: 500, cost_usd: 0, updated_at: new Date().toISOString() } satisfies ThreadUsage;
  assert.equal(formatCacheUsageSummary({ ...base, cached_input_tokens: 6000, cache_write_input_tokens: 1000 }, testFormatTokens), "缓存命中 60%（复用 6K / 新输入 3K）");
  assert.equal(formatCacheUsageSummary({ ...base, last_cache_hit_rate: 0.42 }, testFormatTokens), "最近缓存命中 42%");
  assert.equal(formatCacheUsageSummary(base, testFormatTokens), undefined);
});

test("smart duration and compact token formatters scale across s/m/h and K/M", () => {
  assert.equal(formatTokenCount(0), "0");
  assert.equal(formatTokenCount(842), "842");
  assert.equal(formatTokenCount(1000), "1K");
  assert.equal(formatTokenCount(1520), "1.5K");
  assert.equal(formatTokenCount(128 * 1024), "128K");
  assert.equal(formatTokenCount(999_950), "1M");
  assert.equal(formatTokenCount(2_450_000), "2.5M");

  assert.equal(formatLiveElapsed(0), "0s");
  assert.equal(formatLiveElapsed(45_000), "45s");
  assert.equal(formatLiveElapsed(65_000), "1m 5s");
  assert.equal(formatLiveElapsed(3_665_000), "1h 1m 5s");

  assert.equal(formatSmartDuration(420, { subsecond: true }), "420ms");
  assert.equal(formatSmartDuration(420, { wholeSeconds: true }), "<1s");
  assert.equal(formatSmartDuration(420), "0.4s");
  assert.equal(formatSmartDuration(12_340), "12.3s");
  assert.equal(formatSmartDuration(60_000), "1m");
  assert.equal(formatSmartDuration(155_000), "2m 35s");
  assert.equal(formatSmartDuration(3_600_000), "1h");
  assert.equal(formatSmartDuration(3_660_000), "1h 1m");
  assert.equal(formatSmartDuration(3_665_000), "1h 1m 5s");
});

test("large paste utilities collapse long text into structured snippets and round-trip cleanly", () => {
  assert.equal(shouldCollapsePaste("short line"), false);
  assert.equal(shouldCollapsePaste("a\n".repeat(10)), true);
  assert.equal(shouldCollapsePaste("x".repeat(650)), true);

  const codePaste = Array.from({ length: 12 }, (_, i) => `export const line${i} = ${i};`).join("\n");
  const snippet = createPastedSnippet(codePaste, 0);
  assert.equal(snippet.label, "代码片段 #1");
  assert.equal(snippet.lineCount, 12);
  assert.equal(snippet.charCount, codePaste.length);

  const composed = composeUserMessageWithPastes("帮我看看这段代码", ["src/a.ts"], [snippet]);
  assert.ok(composed.startsWith("[参考文件] @src/a.ts\n"));
  assert.ok(composed.includes("<pasted-content "));
  const bodyOnly = composed.slice("[参考文件] @src/a.ts\n".length);
  const parsed = parsePastedContentBlocks(bodyOnly);
  assert.equal(parsed.text, "帮我看看这段代码");
  assert.equal(parsed.snippets.length, 1);
  assert.equal(parsed.snippets[0]?.text, codePaste);
  assert.equal(parsed.snippets[0]?.label, "代码片段 #1");
  assert.equal(stripPastedMarkersForPlainText(bodyOnly), `帮我看看这段代码\n\n${codePaste}`);
});

test("prompt suggestion predictor and Claude SDK prompt_suggestion event work across contexts", async () => {
  assert.equal(predictNextPrompt({ assistantText: "完整方案如下", interactionMode: "plan" }), "按上述方案开始实施");
  assert.equal(
    predictNextPrompt({
      assistantText: "测试失败了。",
      items: [{ seq: 1, thread_id: "t", kind: "tool", data: { category: "shell", exit_code: 1 }, created_at: "" }],
    }),
    "定位失败原因并修复后重新验证",
  );
  assert.equal(
    predictNextPrompt({ assistantText: "实现完成。需要我帮你补充单元测试吗？" }),
    "补充单元测试",
  );
  assert.equal(
    predictNextPrompt({
      assistantText: "已修改完成。",
      items: [{ seq: 1, thread_id: "t", kind: "tool", data: { category: "edit" }, created_at: "" }],
    }),
    "运行测试并检查本次改动",
  );
  assert.equal(
    predictNextPrompt({ assistantText: "```ts\nconst x = 1;\n```", workspaceMode: "none" }),
    "补充使用示例和边界情况处理",
  );
  assert.equal(
    resolveComposerPlaceholder({ hasSuggestion: true, interactionMode: "code", isRunning: false, isStandalone: false }),
    "",
  );
  assert.ok(
    resolveComposerPlaceholder({ hasSuggestion: false, interactionMode: "code", isRunning: false, isStandalone: true }).includes("直接开始对话"),
  );

  const events = new AsyncQueue<EngineEvent>();
  const state: ClaudeMessageState = {
    text: "", costSeen: 0, resumed: false, streamedInMessage: false, toolNames: new Map(), events, compactWaiters: [],
  };
  applyClaudeSdkMessage(state, {
    type: "prompt_suggestion",
    suggestion: "Run the test suite now",
    uuid: "00000000-0000-0000-0000-000000000001",
    session_id: "s1",
  });
  events.close();
  const received: EngineEvent[] = [];
  for await (const ev of events) received.push(ev);
  assert.deepEqual(received, [{ type: "prompt.suggestion", suggestion: "Run the test suite now" }]);
});

test("pathBaseName and desktop draft workspace fallback handle Windows and empty project state", () => {
  assert.equal(pathBaseName("/Users/alice/dev/tomia"), "tomia");
  assert.equal(pathBaseName("/Users/alice/dev/tomia/"), "tomia");
  assert.equal(pathBaseName("/"), "/");
  assert.equal(pathBaseName("C:\\Users\\alice\\repo"), "repo");
  assert.equal(pathBaseName("C:\\Users\\alice\\repo\\"), "repo");
  assert.equal(pathBaseName("C:\\"), "C:\\");
  assert.equal(pathBaseName("C:/"), "C:\\");
  assert.equal(pathBaseName(""), "");

  const optimistic = resolveOptimisticDraftWorkspace("C:\\Users\\alice\\my-app", null, []);
  assert.equal(optimistic.name, "my-app");
  assert.equal(optimistic.path, "C:\\Users\\alice\\my-app");

  assert.deepEqual(resolveBootstrapWorkspaceCandidates({ project: "", recent_workspaces: [] }), []);
  assert.deepEqual(
    resolveBootstrapWorkspaceCandidates({
      project: "/repo/default",
      recent_workspaces: [
        { path: "/repo/a", name: "a", is_git: true, last_used_at: "2026-12-10T00:00:00Z" },
        { path: "/repo/default", name: "default", is_git: true, last_used_at: "2026-12-09T00:00:00Z" },
      ],
    }),
    ["/repo/a", "/repo/default"],
  );

  assert.deepEqual(resolveDraftStateWhenNoWorkspace("code"), { draftWorkspace: null, draftMode: "none", draftInteractionMode: "code" });
  assert.deepEqual(resolveDraftStateWhenNoWorkspace("plan"), { draftWorkspace: null, draftMode: "none", draftInteractionMode: "plan" });
  assert.deepEqual(resolveDraftStateWhenNoWorkspace("fusion"), { draftWorkspace: null, draftMode: "none", draftInteractionMode: "code" });
  assert.deepEqual(resolveDraftStateWhenNoWorkspace("collab"), { draftWorkspace: null, draftMode: "none", draftInteractionMode: "code" });
});
