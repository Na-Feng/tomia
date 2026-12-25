export type SettingsTab = "general" | "lan" | "notifications" | "storage" | "diagnostics" | "providers" | "fusion" | "collab" | "assistants" | "pipeline" | "policy" | "engines" | "shortcuts";

export type AppRoute =
  | { view: "workbench"; kind: "draft" }
  | { view: "workbench"; kind: "thread"; threadId: string }
  | { view: "workbench"; kind: "pipeline_new" }
  | { view: "workbench"; kind: "run"; runId: string }
  | { view: "workbench"; kind: "task"; taskId: string; runId?: string }
  | { view: "settings"; tab: SettingsTab; providerId?: string };

export type WorkbenchRoute = Exclude<AppRoute, { view: "settings" }>;

export type InspectorDoc =
  | { kind: "diff" }
  | { kind: "collab_doc"; threadId: string; itemSeq: number; title: string }
  | { kind: "file"; path: string; line?: number }
  | { kind: "preview"; title: string; lang: "html" | "svg"; code: string };

const SETTINGS_TABS = new Set<SettingsTab>(["general", "lan", "notifications", "storage", "diagnostics", "providers", "fusion", "collab", "assistants", "pipeline", "policy", "engines", "shortcuts"]);

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function isSettingsTab(value: string): value is SettingsTab {
  return SETTINGS_TABS.has(value as SettingsTab);
}

export function parseRoute(pathname: string): AppRoute {
  const clean = pathname.split(/[?#]/, 1)[0] ?? "/";
  const parts = clean.split("/").filter(Boolean);
  if (parts.length === 0) return { view: "workbench", kind: "draft" };
  const [head, second, third] = parts;
  if (head === "threads" && second) {
    return { view: "workbench", kind: "thread", threadId: decodeSegment(second) };
  }
  if (head === "runs" && second === "new" && parts.length === 2) {
    return { view: "workbench", kind: "pipeline_new" };
  }
  if (head === "runs" && second && third === "tasks" && parts[3] && parts.length === 4) {
    return { view: "workbench", kind: "task", runId: decodeSegment(second), taskId: decodeSegment(parts[3] ?? "") };
  }
  if (head === "runs" && second && parts.length === 2) {
    return { view: "workbench", kind: "run", runId: decodeSegment(second) };
  }
  if (head === "tasks" && second) {
    return { view: "workbench", kind: "task", taskId: decodeSegment(second) };
  }
  if (head === "settings") {
    const tab = second && isSettingsTab(second) ? second : "general";
    if (tab === "providers" && third) {
      return { view: "settings", tab: "providers", providerId: decodeSegment(third) };
    }
    return { view: "settings", tab };
  }
  return { view: "workbench", kind: "draft" };
}

export function serializeRoute(route: AppRoute): string {
  if (route.view === "settings") {
    if (route.tab === "providers" && route.providerId) {
      return `/settings/providers/${encodeURIComponent(route.providerId)}`;
    }
    return `/settings/${route.tab}`;
  }
  if (route.kind === "thread") return `/threads/${encodeURIComponent(route.threadId)}`;
  if (route.kind === "pipeline_new") return "/runs/new";
  if (route.kind === "run") return `/runs/${encodeURIComponent(route.runId)}`;
  if (route.kind === "task") {
    return route.runId
      ? `/runs/${encodeURIComponent(route.runId)}/tasks/${encodeURIComponent(route.taskId)}`
      : `/tasks/${encodeURIComponent(route.taskId)}`;
  }
  return "/";
}

export function sameRoute(a: AppRoute, b: AppRoute): boolean {
  if (a.view !== b.view) return false;
  if (a.view === "settings" && b.view === "settings") {
    return a.tab === b.tab && a.providerId === b.providerId;
  }
  if (a.view === "workbench" && b.view === "workbench") {
    if (a.kind !== b.kind) return false;
    if (a.kind === "thread" && b.kind === "thread") return a.threadId === b.threadId;
    if (a.kind === "run" && b.kind === "run") return a.runId === b.runId;
    if (a.kind === "task" && b.kind === "task") return a.taskId === b.taskId && a.runId === b.runId;
    return true;
  }
  return false;
}

export function readBrowserRoute(): AppRoute {
  if (typeof window === "undefined") return { view: "workbench", kind: "draft" };
  return parseRoute(window.location.pathname);
}

export function syncBrowserUrl(route: AppRoute, mode: "push" | "replace" = "push"): void {
  if (typeof window === "undefined") return;
  const target = serializeRoute(route);
  if (window.location.pathname === target) return;
  const url = `${target}${window.location.search}${window.location.hash}`;
  if (mode === "replace") window.history.replaceState(null, "", url);
  else window.history.pushState(null, "", url);
}
