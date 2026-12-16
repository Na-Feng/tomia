import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ASSISTANT_PRESET_AVATARS } from "../src/assistant-schemas.js";
import { activeAssistantRuns, assistantRunCurrentAction, assistantStatusMeta, assistantWorkLabel, groupAssistantRuns, isActiveAssistantStatus } from "../src/ui/assistantTimeline.js";
import { countAssistantsByStatus, filterAndSortAssistants, filterComposerAssistants, type AssistantListItem } from "../src/ui/assistantListUtils.js";
import type { ThreadItemRecord } from "../src/types.js";

function item(seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord {
  return { seq, thread_id: "th-1", kind, data, created_at: new Date(2026, 0, 1, 0, 0, seq).toISOString() };
}

const actor = { kind: "assistant", assistant_id: "ast-1", run_id: "ar-1", dispatch_id: "ad-1", name: "审查员", avatar: { kind: "emoji", value: "🔍", tone: "blue" } };

test("every saved avatar preset and workbench scene has a transparent WebP", () => {
  for (const key of [...ASSISTANT_PRESET_AVATARS, "hero-idle", "hero-typing", "scene-team", "scene-pipeline", "scene-update"]) {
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

test("active assistant work is summarized without tool noise and tracks lead delegation", () => {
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
  const delegated = groupAssistantRuns([item(1, "assistant", { text: "ok", completed: true, status: "done", delegated_by: "lead", task: "简报", actor: { ...actor, delegated_by: "lead" } })])[0]!;
  assert.equal(delegated.delegatedBy, "lead");
});

test("assistant list utilities count status buckets, sort stably, and filter settings and composer lists", () => {
  const base = (id: string, name: string, patch: Partial<AssistantListItem> = {}): AssistantListItem => ({
    id, name, avatar: { kind: "emoji", value: "🤖", tone: "blue" },
    profile: { engine: "claude-code", provider_source: "native", model: "claude-sonnet" },
    system_prompt: "", access: "write", enabled: true,
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...patch,
  });
  const list: AssistantListItem[] = [
    base("a1", "写手", { enabled: false, description: "润色文档" }),
    base("a2", "审查员", { description: "检查边界条件", profile: { engine: "codex", provider_source: "native", model: "gpt-5" } }),
    base("a3", "断联助手", { invalid: "供应商已删除" }),
    base("a4", "架构师", { description: "设计系统" }),
  ];

  assert.deepEqual(countAssistantsByStatus(list), { all: 4, enabled: 2, disabled: 1, invalid: 1 });
  assert.deepEqual(filterAndSortAssistants(list, "", "all").map((row) => row.id), ["a3", "a4", "a2", "a1"]);
  assert.deepEqual(filterAndSortAssistants(list, "", "enabled").map((row) => row.id), ["a4", "a2"]);
  assert.deepEqual(filterAndSortAssistants(list, "", "disabled").map((row) => row.id), ["a1"]);
  assert.deepEqual(filterAndSortAssistants(list, "", "invalid").map((row) => row.id), ["a3"]);
  assert.deepEqual(filterAndSortAssistants(list, "gpt-5", "all").map((row) => row.id), ["a2"]);
  assert.deepEqual(filterAndSortAssistants(list, "润色", "all").map((row) => row.id), ["a1"]);

  assert.deepEqual(filterComposerAssistants(list, "").map((row) => row.id), ["a4", "a2", "a3"]);
  assert.deepEqual(filterComposerAssistants(list, "边界").map((row) => row.id), ["a2"]);
});
