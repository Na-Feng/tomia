import { test } from "node:test";
import assert from "node:assert/strict";
import type { EventRecord } from "../src/types.js";
import { buildEventNotification } from "../src/ui/desktop.js";

function event(type: string, payload: Record<string, unknown>): EventRecord {
  return { seq: 1, ts: new Date(0).toISOString(), type, payload };
}

test("buildEventNotification covers approval, failure and collaboration completion events", () => {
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
    title: "Tomia 多角色协作已完成",
    body: "协作迁移 已完成协作",
    threadId: "th-3",
  });
  assert.deepEqual(buildEventNotification(event("collab.failed", { thread_id: "th-4" }), "协作迁移"), {
    title: "Tomia 多角色协作失败",
    body: "协作迁移 协作失败",
    threadId: "th-4",
  });
  assert.deepEqual(buildEventNotification(event("approval.pending", { thread_id: "th-5", kind: "permission" }), "审批会话"), {
    title: "Tomia 需要审批",
    body: "审批会话：permission",
    threadId: "th-5",
  });
  assert.equal(buildEventNotification(event("collab.failed_delivery", { thread_id: "th-6" }), "交付会话")?.title, "Tomia 多角色协作失败");
  assert.equal(buildEventNotification(event("thread.item", { thread_id: "th-1" }), "迁移构建"), undefined);
});




