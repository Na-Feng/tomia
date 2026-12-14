import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ASSISTANT_PRESET_AVATARS } from "../src/assistant-schemas.js";
import { activeAssistantRuns, assistantRunCurrentAction, assistantStatusMeta, assistantWorkLabel, groupAssistantRuns, isActiveAssistantStatus } from "../src/ui/assistantTimeline.js";
import type { ThreadItemRecord } from "../src/types.js";

function item(seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord {
  return { seq, thread_id: "th-1", kind, data, created_at: new Date(2026, 0, 1, 0, 0, seq).toISOString() };
}

const actor = { kind: "assistant", assistant_id: "ast-1", run_id: "ar-1", dispatch_id: "ad-1", name: "审查员", avatar: { kind: "emoji", value: "🔍", tone: "blue" } };

test("every saved avatar preset and workbench scene has a transparent WebP", () => {
  for (const key of [...ASSISTANT_PRESET_AVATARS, "hero-idle", "hero-typing", "scene-team", "scene-pipeline"]) {
    const file = readFileSync(new URL(`../src/ui/assets/mascot/${key}.webp`, import.meta.url));
    assert.equal(file.toString("ascii", 8, 16), "WEBPVP8X", key);
    assert.ok(file[20]! & 0x10, `${key} needs alpha for dark backgrounds`);
    const width = file.readUIntLE(24, 3) + 1;
    const height = file.readUIntLE(27, 3) + 1;
    assert.equal(width / height, key.startsWith("hero-") ? 1.6 : 1, key);
  }
});

test("assistant timeline groups items into runs by actor run_id", () => {
  const items: ThreadItemRecord[] = [
    item(1, "user", { text: "任务" }),
    item(2, "assistant", { text: "正在看", completed: false, status: "generating", actor }),
    item(3, "tool", { name: "Read", status: "done", actor }),
    item(4, "assistant", { text: "完成", completed: true, status: "done", actor, changed_files: [{ status: "M", path: "a.ts" }], usage: { input_tokens: 10, output_tokens: 5, cost_usd: 0.01, duration_ms: 100, turns: 1 } }),
  ];
  const runs = groupAssistantRuns(items);
  assert.equal(runs.length, 1);
  const run = runs[0]!;
  assert.equal(run.runId, "ar-1");
  assert.equal(run.assistantId, "ast-1");
  assert.equal(run.name, "审查员");
  assert.equal(run.status, "done");
  assert.equal(run.completed, true);
  assert.equal(run.text, "完成");
  assert.deepEqual(run.changedFiles, ["a.ts"]);
  assert.equal(run.toolItems.length, 1);
  assert.equal(run.usage?.cost_usd, 0.01);
});

test("assistant status metadata and active filtering behave consistently", () => {
  assert.equal(assistantStatusMeta("running_tool").tone, "running");
  assert.equal(assistantStatusMeta("waiting_approval").tone, "waiting");
  assert.equal(assistantStatusMeta("done").tone, "done");
  assert.equal(assistantStatusMeta("unknown").tone, "idle");
  assert.equal(isActiveAssistantStatus("generating"), true);
  assert.equal(isActiveAssistantStatus("done"), false);
  const runs = groupAssistantRuns([
    item(1, "assistant", { text: "", completed: false, status: "queued", actor }),
    item(2, "assistant", { text: "x", completed: true, status: "done", actor: { ...actor, run_id: "ar-2" } }),
  ]);
  assert.equal(activeAssistantRuns(runs).length, 1);
  const toolRun = groupAssistantRuns([item(1, "assistant", { text: "", completed: false, status: "thinking", actor }), item(2, "tool", { name: "Shell", status: "running", actor })])[0]!;
  assert.match(assistantRunCurrentAction(toolRun), /Shell/);
});

test("assistant timeline exposes task and error for queued, skipped and failed runs", () => {
  const runs = groupAssistantRuns([
    item(1, "assistant", { text: "", completed: false, status: "queued", task: "原始任务", actor }),
    item(2, "assistant", { text: "", completed: true, status: "skipped", task: "原始任务", error: "前序助手「审查员」未完成", actor: { ...actor, run_id: "ar-2" } }),
  ]);
  assert.equal(runs[0]!.task, "原始任务");
  assert.equal(runs[0]!.error, undefined);
  assert.equal(assistantRunCurrentAction(runs[0]!), "排队中");
  assert.match(runs[1]!.error ?? "", /前序助手/);
  assert.equal(runs.find((run) => run.status === "skipped")?.dispatchId, "ad-1");
});

test("assistant saved/deleted events keep the assistant list in sync across tabs", async () => {
  const { applyDurableEvent } = await import("../src/ui/storeEvents.js");
  const record = { id: "ast-1", name: "审查员", updated_at: "2026-01-02T00:00:00.000Z" };
  const state = { appliedSeq: 0, threads: [], assistants: [{ id: "ast-0", name: "旧", updated_at: "2026-01-01T00:00:00.000Z" }] } as unknown as Parameters<typeof applyDurableEvent>[0]["state"];
  const host = { state, set(partial: Partial<typeof state>) { Object.assign(state, partial); } } as unknown as Parameters<typeof applyDurableEvent>[0];
  applyDurableEvent(host, { seq: 1, type: "assistant.saved", payload: { assistant: record }, created_at: "" } as never);
  assert.deepEqual(state.assistants.map((a) => a.id), ["ast-1", "ast-0"]);
  applyDurableEvent(host, { seq: 2, type: "assistant.deleted", payload: { assistant_id: "ast-0" }, created_at: "" } as never);
  assert.deepEqual(state.assistants.map((a) => a.id), ["ast-1"]);
});

test("active assistant work is summarized without tool noise", () => {
  const running = groupAssistantRuns([
    item(1, "assistant", { text: "", completed: false, status: "running_tool", actor }),
    item(2, "tool", { name: "Read", status: "running", actor }),
  ]);
  assert.equal(assistantWorkLabel(running), "审查员工作中…");
  const parallel = groupAssistantRuns([
    item(1, "assistant", { text: "", completed: false, status: "thinking", actor }),
    item(2, "assistant", { text: "", completed: false, status: "generating", actor: { ...actor, run_id: "ar-2", name: "写手" } }),
  ]);
  assert.equal(assistantWorkLabel(parallel), "2 个助手工作中…");
  assert.equal(assistantWorkLabel(groupAssistantRuns([item(1, "assistant", { text: "ok", completed: true, status: "done", actor })])), undefined);
  const live = readFileSync(new URL("../src/ui/components/LiveTurnStatus.tsx", import.meta.url), "utf8");
  assert.match(live, /assistantWorkLabel/);
  assert.match(live, /row\.data\.actor/);
});

test("assistant panel and settings wire per-run controls, focus, enable switch and invalid reasons", () => {
  const panel = readFileSync(new URL("../src/ui/components/AssistantPanel.tsx", import.meta.url), "utf8");
  assert.match(panel, /focusAssistantRunId/);
  assert.match(panel, /assistant\.run\.interrupt", \{ thread_id: threadId, run_id: run\.runId \}/);
  assert.match(panel, /assistant\.session\.reset", \{ thread_id: threadId, assistant_id: run\.assistantId \}/);
  assert.doesNotMatch(panel, /assistantRunCurrentAction/);
  assert.match(panel, /<details className=/);
  assert.match(panel, /执行细节（\{run\.toolItems\.length\} 个工具）/);
  assert.doesNotMatch(panel, /清空首个助手上下文/);
  const store = readFileSync(new URL("../src/ui/store.ts", import.meta.url), "utf8");
  assert.match(store, /delete inspector\.focusAssistantRunId/);
  const settings = readFileSync(new URL("../src/ui/components/AssistantsSettingsTab.tsx", import.meta.url), "utf8");
  assert.match(settings, /onPatch\(\{ enabled \}\)/);
  assert.match(settings, /record\.invalid/);
  const composer = readFileSync(new URL("../src/ui/components/Composer.tsx", import.meta.url), "utf8");
  assert.match(composer, /filter\(\(assistant\) => assistant\.enabled\)/);
  assert.match(composer, /disabled=\{Boolean\(assistant\.invalid\)\}/);
});

test("lead-delegated runs are labelled and fusion mode exposes the assistant picker", () => {
  const run = groupAssistantRuns([item(1, "assistant", { text: "ok", completed: true, status: "done", delegated_by: "lead", task: "简报", actor: { ...actor, delegated_by: "lead" } })])[0]!;
  assert.equal(run.delegatedBy, "lead");
  const card = readFileSync(new URL("../src/ui/components/AssistantReplyCard.tsx", import.meta.url), "utf8");
  assert.match(card, /主引擎委派/);
  const composer = readFileSync(new URL("../src/ui/components/Composer.tsx", import.meta.url), "utf8");
  assert.match(composer, /\{interactionMode !== "collab" && \(/);
  assert.match(composer, /由主引擎拆解并委派/);
});
