import { test } from "node:test";
import assert from "node:assert/strict";
import { parseRoute, sameRoute, serializeRoute, type AppRoute } from "../src/ui/router.js";
import { reconcileBootstrapRoute, routeViewPatch } from "../src/ui/storeNavigation.js";
import { computeDagLayout, findScopeOverlapPairs, DAG_CARD_HEIGHT, DAG_CARD_WIDTH, DAG_COL_GAP, DAG_PAD } from "../src/ui/pipelineLayout.js";
import type { RunRecord, TaskRecord, ThreadRecord } from "../src/types.js";

test("pipeline routes parse serialize compare and reconcile safely", () => {
  const cases: Array<[string, AppRoute, string]> = [
    ["/runs/new", { view: "workbench", kind: "pipeline_new" }, "/runs/new"],
    ["/runs/run-1", { view: "workbench", kind: "run", runId: "run-1" }, "/runs/run-1"],
    ["/runs/run-1/tasks/run-1%3AT-1", { view: "workbench", kind: "task", runId: "run-1", taskId: "run-1:T-1" }, "/runs/run-1/tasks/run-1%3AT-1"],
    ["/tasks/T-1", { view: "workbench", kind: "task", taskId: "T-1" }, "/tasks/T-1"],
    ["/settings/pipeline", { view: "settings", tab: "pipeline" }, "/settings/pipeline"],
  ];
  for (const [path, route, serialized] of cases) {
    assert.deepEqual(parseRoute(path), route);
    assert.equal(serializeRoute(route), serialized);
    assert.equal(sameRoute(parseRoute(path), route), true);
  }
  assert.equal(sameRoute(
    { view: "workbench", kind: "task", taskId: "T-1" },
    { view: "workbench", kind: "task", taskId: "T-1", runId: "run-1" },
  ), false);
  assert.deepEqual(parseRoute("/runs/"), { view: "workbench", kind: "draft" });
  assert.deepEqual(parseRoute("/runs/run-1/tasks/"), { view: "workbench", kind: "draft" });

  const threads = [{ id: "th-1" } as ThreadRecord];
  const runs = [{ id: "run-1" } as RunRecord];
  const tasks = [{ id: "run-1:T-1", run_id: "run-1" } as TaskRecord];
  const validRun = reconcileBootstrapRoute({
    route: { view: "workbench", kind: "run", runId: "run-1" },
    lastWorkbenchRoute: { view: "workbench", kind: "draft" }, lastThreadId: null,
    activeKind: "thread", activeThreadId: null, activeTaskId: null, threads, tasks, runs,
  });
  assert.equal(validRun.activeKind, "run");
  assert.equal(validRun.activeRunId, "run-1");
  assert.equal(validRun.replaceRoute, false);

  const validTask = reconcileBootstrapRoute({
    route: { view: "workbench", kind: "task", taskId: "run-1:T-1" },
    lastWorkbenchRoute: { view: "workbench", kind: "draft" }, lastThreadId: null,
    activeKind: "thread", activeThreadId: null, activeTaskId: null, threads, tasks, runs,
  });
  assert.equal(validTask.activeKind, "task");
  assert.equal(validTask.activeTaskId, "run-1:T-1");
  assert.equal(validTask.activeRunId, "run-1");

  const launch = reconcileBootstrapRoute({
    route: { view: "workbench", kind: "pipeline_new" },
    lastWorkbenchRoute: { view: "workbench", kind: "draft" }, lastThreadId: null,
    activeKind: "thread", activeThreadId: null, activeTaskId: null, threads, tasks, runs,
  });
  assert.equal(launch.activeKind, "pipeline_new");
  assert.equal(launch.replaceRoute, false);

  for (const route of [
    { view: "workbench", kind: "run", runId: "missing" },
    { view: "workbench", kind: "task", taskId: "missing" },
  ] as const) {
    const invalid = reconcileBootstrapRoute({
      route, lastWorkbenchRoute: route, lastThreadId: null,
      activeKind: "thread", activeThreadId: null, activeTaskId: null, threads, tasks, runs,
    });
    assert.deepEqual(invalid.route, { view: "workbench", kind: "draft" });
    assert.equal(invalid.replaceRoute, true);
  }

  const settings = reconcileBootstrapRoute({
    route: { view: "settings", tab: "pipeline" },
    lastWorkbenchRoute: { view: "workbench", kind: "run", runId: "run-1" }, lastThreadId: null,
    activeKind: "run", activeThreadId: null, activeRunId: "run-1", activeTaskId: null, threads, tasks, runs,
  });
  assert.equal(settings.activeRunId, "run-1");

  const inspector = { open: true, maximized: false, content: { kind: "diff" as const } };
  assert.deepEqual(routeViewPatch({ view: "workbench", kind: "pipeline_new" }, inspector), {
    patch: { lastWorkbenchRoute: { view: "workbench", kind: "pipeline_new" }, activeKind: "pipeline_new", activeThreadId: null, activeRunId: null, activeTaskId: null },
    threadToLoad: null, runToLoad: null, taskToLoad: null, loadPipelineLaunch: true,
  });
  const runPatch = routeViewPatch({ view: "workbench", kind: "run", runId: "run-1" }, inspector);
  assert.equal(runPatch.runToLoad, "run-1");
  assert.equal(runPatch.patch.activeRunId, "run-1");
  const taskPatch = routeViewPatch({ view: "workbench", kind: "task", runId: "run-1", taskId: "run-1:T-1" }, inspector);
  assert.equal(taskPatch.taskToLoad, "run-1:T-1");
  assert.equal(taskPatch.patch.activeRunId, "run-1");
});

test("computeDagLayout layers coordinates edges dependencies cycles and sorting", () => {
  const layout = computeDagLayout([
    { id: "run:C", briefId: "C", depends_on: ["A"], priority: 3 },
    { id: "run:B", briefId: "B", depends_on: [], priority: 2 },
    { id: "run:A", briefId: "A", depends_on: [], priority: 1 },
    { id: "run:D", briefId: "D", depends_on: ["run:B", "C"], priority: 1 },
  ]);
  assert.deepEqual(layout.layers, [["run:A", "run:B"], ["run:C"], ["run:D"]]);
  assert.equal(layout.cycleIds.length, 0);
  assert.equal(layout.missingDeps.length, 0);
  assert.equal(layout.nodes["run:A"]?.x, DAG_PAD);
  assert.equal(layout.nodes["run:C"]?.x, DAG_PAD + DAG_CARD_WIDTH + DAG_COL_GAP);
  assert.equal(layout.nodes["run:A"]?.width, DAG_CARD_WIDTH);
  assert.equal(layout.nodes["run:A"]?.height, DAG_CARD_HEIGHT);
  assert.ok((layout.nodes["run:A"]?.y ?? 0) < (layout.nodes["run:B"]?.y ?? 0), "priority sorts A before B");
  const edge = layout.edges.find((item) => item.from === "run:A" && item.to === "run:C");
  assert.ok(edge);
  assert.match(edge.path, /^M \d+ \d+ C \d+ \d+, \d+ \d+, \d+ \d+$/);

  const cyclic = computeDagLayout([
    { id: "X", depends_on: ["Y"] },
    { id: "Y", depends_on: ["X"] },
    { id: "Z", depends_on: ["missing"] },
  ]);
  assert.deepEqual(cyclic.cycleIds.sort(), ["X", "Y"]);
  assert.deepEqual(cyclic.missingDeps, [{ taskId: "Z", missing: "missing" }]);
  assert.ok(cyclic.nodes.X);
  assert.ok(cyclic.nodes.Y);
  assert.ok(cyclic.width > 0);
});

test("findScopeOverlapPairs detects disjoint exact directory and glob overlaps", () => {
  const briefs = [
    { id: "A", scope: { paths: ["src/**"] } },
    { id: "B", scope: { paths: ["src/ui/**"] } },
    { id: "C", scope: { paths: ["test/**"] } },
    { id: "D", scope: { paths: ["src/*.ts"] } },
    { id: "E", scope: { paths: ["src/a.ts"] } },
    { id: "F", scope: { paths: ["src/a.ts"] } },
  ];
  const pairs = findScopeOverlapPairs(briefs);
  assert.ok(pairs.some(([a, b]) => a === "A" && b === "B"));
  assert.ok(pairs.some(([a, b]) => a === "D" && b === "E"));
  assert.ok(pairs.some(([a, b]) => a === "E" && b === "F"));
  assert.equal(pairs.some(([a, b]) => a === "A" && b === "C"), false);
  assert.equal(pairs.some(([a, b]) => a === "B" && b === "C"), false);
});




