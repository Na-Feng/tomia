import type { RunRecord, TaskRecord, ThreadRecord } from "../types.js";
import type { AppRoute, InspectorDoc, WorkbenchRoute } from "./router.js";
import type { InspectorTab } from "./storeTypes.js";

export type ActiveKind = "thread" | "pipeline_new" | "run" | "task";

export interface RouteReconciliation {
  route: AppRoute;
  lastWorkbenchRoute: WorkbenchRoute;
  lastThreadId: string | null;
  activeKind: ActiveKind;
  activeThreadId: string | null;
  activeRunId: string | null;
  activeTaskId: string | null;
  replaceRoute: boolean;
}

export function reconcileBootstrapRoute(input: {
  route: AppRoute;
  lastWorkbenchRoute: WorkbenchRoute;
  lastThreadId: string | null;
  activeKind: ActiveKind;
  activeThreadId: string | null;
  activeRunId?: string | null;
  activeTaskId: string | null;
  threads: ThreadRecord[];
  tasks: TaskRecord[];
  runs?: RunRecord[];
}): RouteReconciliation {
  const draft: WorkbenchRoute = { view: "workbench", kind: "draft" };
  let route = input.route;
  let activeKind = input.activeKind;
  let activeThreadId = input.activeThreadId && input.threads.some((t) => t.id === input.activeThreadId) ? input.activeThreadId : null;
  let activeTaskId = input.activeTaskId && input.tasks.some((t) => t.id === input.activeTaskId) ? input.activeTaskId : null;
  let activeRunId = input.activeRunId ?? null;
  let lastWorkbenchRoute = input.lastWorkbenchRoute;
  let lastThreadId = input.lastThreadId && input.threads.some((t) => t.id === input.lastThreadId) ? input.lastThreadId : null;
  let replaceRoute = false;

  if (route.view === "workbench") {
    const current = route;
    lastWorkbenchRoute = current;
    if (current.kind === "thread") {
      activeKind = "thread";
      activeTaskId = null;
      activeRunId = null;
      if (input.threads.some((t) => t.id === current.threadId)) {
        activeThreadId = current.threadId;
        lastThreadId = current.threadId;
      } else {
        route = draft;
        lastWorkbenchRoute = draft;
        activeThreadId = null;
        replaceRoute = true;
      }
    } else if (current.kind === "pipeline_new") {
      activeKind = "pipeline_new";
      activeThreadId = null;
      activeRunId = null;
      activeTaskId = null;
    } else if (current.kind === "run") {
      if ((input.runs ?? []).some((run) => run.id === current.runId)) {
        activeKind = "run";
        activeRunId = current.runId;
        activeThreadId = null;
        activeTaskId = null;
      } else {
        route = draft;
        lastWorkbenchRoute = draft;
        activeKind = "thread";
        activeThreadId = null;
        activeRunId = null;
        activeTaskId = null;
        replaceRoute = true;
      }
    } else if (current.kind === "task") {
      const matched = input.tasks.find((task) => task.id === current.taskId);
      if (matched) {
        activeKind = "task";
        activeTaskId = matched.id;
        activeRunId = current.runId ?? matched.run_id ?? null;
        activeThreadId = null;
      } else {
        route = draft;
        lastWorkbenchRoute = draft;
        activeKind = "thread";
        activeThreadId = null;
        activeRunId = null;
        activeTaskId = null;
        replaceRoute = true;
      }
    } else {
      activeKind = "thread";
      activeThreadId = null;
      activeRunId = null;
      activeTaskId = null;
    }
  } else {
    const returnThreadId = lastWorkbenchRoute.kind === "thread" ? lastWorkbenchRoute.threadId : null;
    const returnTaskId = lastWorkbenchRoute.kind === "task" ? lastWorkbenchRoute.taskId : null;
    const returnRunId = lastWorkbenchRoute.kind === "run" ? lastWorkbenchRoute.runId : null;
    activeThreadId = returnThreadId && input.threads.some((t) => t.id === returnThreadId) ? returnThreadId : null;
    activeTaskId = returnTaskId && input.tasks.some((t) => t.id === returnTaskId) ? returnTaskId : activeTaskId;
    activeRunId = returnRunId ?? (lastWorkbenchRoute.kind === "task" ? lastWorkbenchRoute.runId ?? activeRunId : null);
  }
  return { route, lastWorkbenchRoute, lastThreadId, activeKind, activeThreadId, activeRunId, activeTaskId, replaceRoute };
}

interface RoutePatch {
  activeKind?: ActiveKind;
  activeThreadId?: string | null;
  activeRunId?: string | null;
  activeTaskId?: string | null;
  lastWorkbenchRoute?: WorkbenchRoute;
  lastThreadId?: string;
  selectedFile?: null;
  inspector?: { open: boolean; maximized: boolean; content: InspectorDoc; tab?: InspectorTab; focusAssistantRunId?: string };
}

export function routeViewPatch(route: AppRoute, inspector: { open: boolean; maximized: boolean; content: InspectorDoc; tab?: InspectorTab; focusAssistantRunId?: string }): {
  patch: RoutePatch;
  threadToLoad: string | null;
  runToLoad: string | null;
  taskToLoad: string | null;
  loadPipelineLaunch: boolean;
} {
  const patch: RoutePatch = {};
  let threadToLoad: string | null = null;
  let runToLoad: string | null = null;
  let taskToLoad: string | null = null;
  let loadPipelineLaunch = false;
  if (route.view !== "workbench") return { patch, threadToLoad, runToLoad, taskToLoad, loadPipelineLaunch };
  patch.lastWorkbenchRoute = route;
  if (route.kind === "thread") {
    patch.activeKind = "thread";
    patch.activeThreadId = route.threadId;
    patch.activeRunId = null;
    patch.activeTaskId = null;
    patch.lastThreadId = route.threadId;
    patch.selectedFile = null;
    threadToLoad = route.threadId;
  } else if (route.kind === "pipeline_new") {
    patch.activeKind = "pipeline_new";
    patch.activeThreadId = null;
    patch.activeRunId = null;
    patch.activeTaskId = null;
    loadPipelineLaunch = true;
  } else if (route.kind === "run") {
    patch.activeKind = "run";
    patch.activeThreadId = null;
    patch.activeRunId = route.runId;
    patch.activeTaskId = null;
    runToLoad = route.runId;
  } else if (route.kind === "task") {
    patch.activeKind = "task";
    patch.activeThreadId = null;
    patch.activeRunId = route.runId ?? null;
    patch.activeTaskId = route.taskId;
    taskToLoad = route.taskId;
  } else {
    patch.activeKind = "thread";
    patch.activeThreadId = null;
    patch.activeRunId = null;
    patch.activeTaskId = null;
    patch.selectedFile = null;
  }
  const nextThreadId = route.kind === "thread" ? route.threadId : null;
  const content = inspector.content;
  if (content.kind === "collab_doc" && content.threadId !== nextThreadId) {
    patch.inspector = { ...inspector, content: { kind: "diff" } };
  }
  return { patch, threadToLoad, runToLoad, taskToLoad, loadPipelineLaunch };
}
