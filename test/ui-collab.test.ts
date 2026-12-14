import { test } from "node:test";
import assert from "node:assert/strict";
import { buildConversationTurns, shouldShowOutline } from "../src/ui/outline.js";
import type { ThreadItemRecord } from "../src/types.js";


function item(seq: number, kind: ThreadItemRecord["kind"], data: Record<string, unknown>): ThreadItemRecord {
  return { seq, thread_id: "thread-collab", kind, data, created_at: new Date(seq * 1000).toISOString() };
}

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
