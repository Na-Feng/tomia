import test from "node:test";
import assert from "node:assert/strict";
import type { EventRecord, ThreadRecord } from "../src/types.js";
import {
  DEFAULT_NOTIFICATION_SETTINGS,
  applyPrivacyToPayload,
  classifyNotificationEvent,
  dispatchNotificationEvent,
  parseNotificationSettings,
  resetNotificationCooldownsForTest,
  shouldPlayNotificationSound,
  shouldShowDesktopNotification,
  type NotificationSettings,
} from "../src/ui/notifications.js";
import { applyDurableEvent, type StoreEventsHost } from "../src/ui/storeEvents.js";
import { computeDocumentTitle } from "../src/ui/turnInsights.js";
import { isSettingsTab, parseRoute, serializeRoute } from "../src/ui/router.js";
import type { WorkbenchState } from "../src/ui/storeTypes.js";

function ev(type: string, payload: Record<string, unknown>, extra: Partial<EventRecord> = {}): EventRecord {
  return { seq: 1, ts: "2026-12-18T00:00:00.000Z", type, payload, ...extra };
}

function thread(id: string, status: ThreadRecord["status"], title = "示例会话"): ThreadRecord {
  return {
    id,
    title,
    engine: "codex",
    cwd: "/tmp/demo",
    workspace_mode: "project",
    base_commit: "HEAD",
    worker_id: `w-${id}`,
    status,
    created_at: "2026-12-18T00:00:00.000Z",
    updated_at: "2026-12-18T00:00:00.000Z",
  };
}

test("parseNotificationSettings merges defaults, clamps volume, and ignores invalid values", () => {
  const parsed = parseNotificationSettings({
    desktop: { enabled: false, when: "always", hideBody: true, events: { turn_complete: false, bogus: true } },
    sound: { enabled: false, volume: 2.5, onlyWhenUnfocused: false, tones: { approval: "pop", error: "nope" } },
    attention: { enabled: true, badgeEnabled: false, levels: { question: "off", pipeline: "invalid" } },
  });
  assert.equal(parsed.desktop.enabled, false);
  assert.equal(parsed.desktop.when, "always");
  assert.equal(parsed.desktop.hideBody, true);
  assert.equal(parsed.desktop.events.turn_complete, false);
  assert.equal(parsed.desktop.events.approval, true);
  assert.equal(parsed.sound.enabled, false);
  assert.equal(parsed.sound.volume, 1);
  assert.equal(parsed.sound.onlyWhenUnfocused, false);
  assert.equal(parsed.sound.tones.approval, "pop");
  assert.equal(parsed.sound.tones.error, DEFAULT_NOTIFICATION_SETTINGS.sound.tones.error);
  assert.equal(parsed.attention.badgeEnabled, false);
  assert.equal(parsed.attention.levels.question, "off");
  assert.equal(parsed.attention.levels.pipeline, DEFAULT_NOTIFICATION_SETTINGS.attention.levels.pipeline);
});

test("classifyNotificationEvent covers turn completion, questions, approvals, errors, and pipeline runs", () => {
  assert.deepEqual(
    classifyNotificationEvent(ev("thread.idle", { thread_id: "th-1", outcome: "done" }), { threadTitle: "修复提醒" }),
    { kind: "turn_complete", payload: { title: "Tomia 回复已完成", body: "修复提醒 已完成回复", threadId: "th-1" } },
  );
  assert.equal(classifyNotificationEvent(ev("thread.idle", { thread_id: "th-1", outcome: "interrupted" })), undefined);
  assert.equal(classifyNotificationEvent(ev("thread.idle", { thread_id: "th-1" })), undefined);
  assert.equal(classifyNotificationEvent(ev("thread.idle", { thread_id: "ptask:t-1", outcome: "done" })), undefined);

  assert.deepEqual(
    classifyNotificationEvent(ev("approval.pending", { thread_id: "th-2", kind: "question" }), { threadTitle: "架构确认" }),
    { kind: "question", payload: { title: "Tomia 需要你的回答", body: "架构确认 等待你的回答", threadId: "th-2" } },
  );
  assert.deepEqual(
    classifyNotificationEvent(ev("approval.pending", { thread_id: "th-2", kind: "permission", command: "npm test" }), { threadTitle: "架构确认" }),
    { kind: "approval", payload: { title: "Tomia 需要审批", body: "架构确认：npm test", threadId: "th-2" } },
  );
  assert.deepEqual(
    classifyNotificationEvent(ev("task.done", { run_id: "run-1", task_id: "t-1" }), { taskTitle: "补充通知测试" }),
    { kind: "pipeline", payload: { title: "Tomia 流水线任务已完成", body: "补充通知测试 已完成", runId: "run-1", taskId: "t-1" } },
  );
  assert.deepEqual(
    classifyNotificationEvent(ev("task.failed", { run_id: "run-1", task_id: "t-2", error: "gate failed" }), { taskTitle: "执行门禁" }),
    { kind: "error", payload: { title: "Tomia 流水线任务失败", body: "执行门禁：gate failed", runId: "run-1", taskId: "t-2" } },
  );
  assert.deepEqual(
    classifyNotificationEvent(ev("run.finished", { run_id: "run-1", status: "DONE" })),
    { kind: "pipeline", payload: { title: "Tomia 流水线已完成", body: "运行 run-1 已全部完成", runId: "run-1" } },
  );
  assert.deepEqual(
    classifyNotificationEvent(ev("run.finished", { run_id: "run-2", status: "PAUSED" })),
    { kind: "pipeline", payload: { title: "Tomia 流水线已暂停", body: "运行 run-2 等待人工介入", runId: "run-2" } },
  );
});

test("visibility gating handles dual-monitor unfocused windows and privacy redaction", () => {
  const visibleFocused = { hidden: false, focused: true };
  const dualMonitorUnfocused = { hidden: false, focused: false };
  const hidden = { hidden: true, focused: false };

  assert.equal(shouldShowDesktopNotification("always", visibleFocused), true);
  assert.equal(shouldShowDesktopNotification("unfocused", visibleFocused), false);
  assert.equal(shouldShowDesktopNotification("unfocused", dualMonitorUnfocused), true);
  assert.equal(shouldShowDesktopNotification("hidden", dualMonitorUnfocused), false);
  assert.equal(shouldShowDesktopNotification("hidden", hidden), true);

  assert.equal(shouldPlayNotificationSound(true, visibleFocused), false);
  assert.equal(shouldPlayNotificationSound(true, dualMonitorUnfocused), true);
  assert.equal(shouldPlayNotificationSound(false, visibleFocused), true);

  const redacted = applyPrivacyToPayload("approval", { title: "Tomia 需要审批", body: "机密项目：rm -rf /secret", threadId: "th-1" }, true);
  assert.equal(redacted.body, "有一项操作等待你的审批");
  assert.equal(redacted.threadId, "th-1");
});

test("dispatchNotificationEvent coordinates desktop, sound, attention, and cooldown throttling", () => {
  resetNotificationCooldownsForTest();
  const sent: Array<{ title: string; body: string }> = [];
  const sounds: Array<{ tone: string; volume: number }> = [];
  const attentions: string[] = [];

  const settings: NotificationSettings = parseNotificationSettings({
    desktop: { enabled: true, when: "unfocused", hideBody: false },
    sound: { enabled: true, volume: 0.6, onlyWhenUnfocused: true },
    attention: { enabled: true, badgeEnabled: true },
  });

  const first = dispatchNotificationEvent(
    ev("thread.idle", { thread_id: "th-1", outcome: "done" }),
    { threadTitle: "重构模块" },
    {
      settings,
      visibility: { hidden: false, focused: false },
      now: 10_000,
      sendDesktop: (payload) => sent.push({ title: payload.title, body: payload.body }),
      playTone: (tone, volume) => { sounds.push({ tone, volume }); return true; },
      requestAttention: (level) => attentions.push(level),
    },
  );
  assert.equal(first.kind, "turn_complete");
  assert.equal(first.desktopSent, true);
  assert.equal(first.soundPlayed, true);
  assert.equal(first.attentionRequested, "informational");
  assert.equal(sent.length, 1);
  assert.deepEqual(sounds, [{ tone: "chime", volume: 0.6 }]);
  assert.deepEqual(attentions, ["informational"]);

  // Duplicate event within 1500ms suppresses repeat desktop toast and repeat sound
  const dup = dispatchNotificationEvent(
    ev("thread.idle", { thread_id: "th-1", outcome: "done" }),
    { threadTitle: "重构模块" },
    {
      settings,
      visibility: { hidden: false, focused: false },
      now: 10_500,
      sendDesktop: (payload) => sent.push({ title: payload.title, body: payload.body }),
      playTone: (tone, volume) => { sounds.push({ tone, volume }); return true; },
      requestAttention: (level) => attentions.push(level),
    },
  );
  assert.equal(dup.desktopSent, false);
  assert.equal(dup.soundPlayed, false);

  // Different event kind after global 250ms cooldown fires critical attention and alert tone
  const approval = dispatchNotificationEvent(
    ev("approval.pending", { thread_id: "th-2", kind: "permission", command: "git push" }),
    { threadTitle: "发布分支" },
    {
      settings,
      visibility: { hidden: false, focused: false },
      now: 10_800,
      sendDesktop: (payload) => sent.push({ title: payload.title, body: payload.body }),
      playTone: (tone, volume) => { sounds.push({ tone, volume }); return true; },
      requestAttention: (level) => attentions.push(level),
    },
  );
  assert.equal(approval.kind, "approval");
  assert.equal(approval.desktopSent, true);
  assert.equal(approval.soundPlayed, true);
  assert.equal(approval.attentionRequested, "critical");
  assert.equal(sounds[1]?.tone, "alert");
});

test("applyDurableEvent tracks unread completed threads and computeDocumentTitle reflects unread count", () => {
  const th1 = thread("th-1", "RUNNING", "前端优化");
  const th2 = thread("th-2", "IDLE", "当前会话");
  const state = {
    appliedSeq: 0,
    threads: [th1, th2],
    unreadCompletedThreadIds: [] as string[],
    tasks: [],
    activeKind: "thread",
    activeThreadId: "th-2",
    route: { view: "workbench", kind: "thread", threadId: "th-2" },
    livePhaseByThread: {},
    liveThinkingByThread: {},
    liveToolOutputByKey: {},
    promptSuggestionByThread: {},
    streamStatsByThread: {},
  } as unknown as WorkbenchState;

  const host: StoreEventsHost = {
    state,
    set(partial) { Object.assign(state, partial); },
    lastStreamActivityAt: 0,
    deltaQueue: new Map(),
    thinkingQueue: new Map(),
    toolOutputQueue: new Map(),
    pipeline: { scheduleEventRefresh() {} },
    startStreamStats() {},
    clearStreamStats() {},
    async loadThread() {},
    async refreshWorkspace() {},
    startNewThreadDraft() {},
    threadsVersion: 0,
    scheduleThreadsRefresh() {},
    scheduleThreadReload() {},
  };

  applyDurableEvent(host, ev("thread.idle", { thread_id: "th-1", outcome: "done" }, { seq: 1 }));
  assert.deepEqual(state.unreadCompletedThreadIds, ["th-1"]);
  assert.equal(computeDocumentTitle(state.threads, th2, state.unreadCompletedThreadIds.length), "(1 已完成) Tomia");

  // Waiting approval takes precedence over unread completed count in document title
  const waitingThread = thread("th-3", "WAITING_APPROVAL", "审批中");
  assert.equal(computeDocumentTitle([...state.threads, waitingThread], th2, state.unreadCompletedThreadIds.length), "(1 待处理) Tomia");

  // Starting a new turn clears unread flag on that thread
  applyDurableEvent(host, ev("thread.running", { thread_id: "th-1" }, { seq: 2 }));
  assert.deepEqual(state.unreadCompletedThreadIds, []);

  // Interrupted turn completion does not mark unread
  applyDurableEvent(host, ev("thread.idle", { thread_id: "th-1", outcome: "interrupted" }, { seq: 3 }));
  assert.deepEqual(state.unreadCompletedThreadIds, []);

  // Collab completion marks unread, and archive clears it
  applyDurableEvent(host, ev("collab.completed", { thread_id: "th-1" }, { seq: 4 }));
  assert.deepEqual(state.unreadCompletedThreadIds, ["th-1"]);
  applyDurableEvent(host, ev("thread.archived", { thread_id: "th-1" }, { seq: 5 }));
  assert.deepEqual(state.unreadCompletedThreadIds, []);
});

test("notifications settings tab is registered in router", () => {
  assert.equal(isSettingsTab("notifications"), true);
  assert.deepEqual(parseRoute("/settings/notifications"), { view: "settings", tab: "notifications" });
  assert.equal(serializeRoute({ view: "settings", tab: "notifications" }), "/settings/notifications");
});
