import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute, sameRoute, serializeRoute } from "../src/ui/router.js";
import { reconcileBootstrapRoute, routeViewPatch } from "../src/ui/storeNavigation.js";
import type { AppRoute, WorkbenchRoute } from "../src/ui/router.js";
import type { TaskRecord, ThreadRecord } from "../src/types.js";

test("navigation routes parse serialize and compare safely", () => {
  const draft: AppRoute = { view: "workbench", kind: "draft" };
  const thread: AppRoute = { view: "workbench", kind: "thread", threadId: "th-1" };
  const task: AppRoute = { view: "workbench", kind: "task", taskId: "T-1" };
  const providers: AppRoute = { view: "settings", tab: "providers" };
  const policy: AppRoute = { view: "settings", tab: "policy" };
  const provider: AppRoute = { view: "settings", tab: "providers", providerId: "deepseek" };

  assert.deepEqual(parseRoute("/"), draft);
  assert.equal(serializeRoute(draft), "/");
  assert.ok(sameRoute(parseRoute("/"), draft));

  assert.deepEqual(parseRoute("/threads/th-1"), thread);
  assert.equal(serializeRoute(thread), "/threads/th-1");
  assert.ok(sameRoute(parseRoute("/threads/th-1"), thread));
  assert.equal(sameRoute(thread, { view: "workbench", kind: "thread", threadId: "th-2" }), false);

  const escapedThread: AppRoute = { view: "workbench", kind: "thread", threadId: "th/1" };
  assert.deepEqual(parseRoute("/threads/th%2F1"), escapedThread);
  assert.equal(serializeRoute(escapedThread), "/threads/th%2F1");
  assert.deepEqual(parseRoute(serializeRoute(escapedThread)), escapedThread);

  assert.deepEqual(parseRoute("/tasks/T-1"), task);
  assert.equal(serializeRoute(task), "/tasks/T-1");
  assert.ok(sameRoute(parseRoute("/tasks/T-1"), task));

  const general: AppRoute = { view: "settings", tab: "general" };
  assert.deepEqual(parseRoute("/settings"), general);
  assert.equal(serializeRoute(general), "/settings/general");
  assert.deepEqual(parseRoute("/settings/providers"), providers);
  assert.equal(serializeRoute(providers), "/settings/providers");
  assert.deepEqual(parseRoute("/settings/policy"), policy);
  assert.equal(serializeRoute(policy), "/settings/policy");
  assert.ok(sameRoute(parseRoute("/settings/providers"), providers));
  assert.deepEqual(parseRoute("/settings/providers/deepseek"), provider);
  assert.equal(serializeRoute(provider), "/settings/providers/deepseek");
  assert.ok(sameRoute(parseRoute("/settings/providers/deepseek"), provider));

  assert.deepEqual(parseRoute("/settings/unknown"), general);
  assert.deepEqual(parseRoute("/settings/templates"), general);
  assert.deepEqual(parseRoute("/settings/usage"), general);
  assert.deepEqual(parseRoute("/unknown/path"), draft);
  assert.deepEqual(parseRoute("/threads/"), draft);
  assert.deepEqual(parseRoute("/tasks/"), draft);
});

test("bootstrap reconciliation and route patches preserve restore context safely", () => {
  const threads = [{ id: "th-1" } as ThreadRecord];
  const tasks = [{ id: "T-1" } as TaskRecord];
  const lastWorkbenchRoute: AppRoute = { view: "workbench", kind: "thread", threadId: "th-1" };
  const settingsRoute: AppRoute = { view: "settings", tab: "providers" };

  const reconciled = reconcileBootstrapRoute({
    route: settingsRoute,
    lastWorkbenchRoute,
    lastThreadId: "th-1",
    activeKind: "thread",
    activeThreadId: null,
    activeTaskId: null,
    threads,
    tasks,
  });
  assert.deepEqual(reconciled.route, settingsRoute);
  assert.equal(reconciled.activeThreadId, "th-1");
  assert.equal(reconciled.replaceRoute, false);

  const restored = routeViewPatch(lastWorkbenchRoute, { open: true, maximized: false, content: { kind: "diff" } });
  assert.equal(restored.patch.activeKind, "thread");
  assert.equal(restored.patch.activeThreadId, "th-1");
  assert.equal(restored.threadToLoad, "th-1");

  for (const route of [
    { view: "workbench", kind: "thread", threadId: "missing" },
    { view: "workbench", kind: "task", taskId: "missing" },
  ] as WorkbenchRoute[]) {
    const invalid = reconcileBootstrapRoute({
      route,
      lastWorkbenchRoute: route,
      lastThreadId: null,
      activeKind: "thread",
      activeThreadId: null,
      activeTaskId: null,
      threads,
      tasks,
    });
    assert.deepEqual(invalid.route, { view: "workbench", kind: "draft" });
    assert.equal(invalid.replaceRoute, true);
    assert.equal(invalid.activeThreadId, null);
    assert.equal(invalid.activeTaskId, null);
  }

  const switched = routeViewPatch(
    { view: "workbench", kind: "thread", threadId: "th-2" },
    { open: true, maximized: false, content: { kind: "collab_doc", threadId: "th-1", itemSeq: 7, title: "终审报告" } },
  );
  assert.deepEqual(switched.patch.inspector?.content, { kind: "diff" });
});




