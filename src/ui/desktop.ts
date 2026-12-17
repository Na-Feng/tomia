import type { EventRecord } from "../types.js";

export type DesktopConnectionKind = "local" | "ssh" | "https";
export type DesktopConnectionMeta = { id: string; name: string; kind: DesktopConnectionKind };
export type DesktopNotifyPayload = { title: string; body: string; threadId?: string };
export type DesktopConnectionStatus = { id: string; state: "idle" | "connecting" | "connected" | "reconnecting" | "error"; error?: string };
export type DesktopUpdatePhase = "idle" | "checking" | "available" | "up-to-date" | "downloading" | "downloaded" | "unsupported" | "error";
export type DesktopUpdateProgress = { percent: number; transferred: number; total: number; bytesPerSecond: number };
export interface DesktopUpdateState {
  phase: DesktopUpdatePhase;
  isPackaged: boolean;
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseDate?: string;
  releasesUrl: string;
  progress?: DesktopUpdateProgress;
  error?: string;
  checkedAt?: string;
}

export interface DesktopDiagnosticsMeta {
  appVersion: string;
  isPackaged: boolean;
  platform: string;
  arch: string;
  osRelease: string;
  electronVersion: string;
  nodeVersion: string;
  connectionKind: DesktopConnectionKind;
  desktopLogsDir: string;
}

export interface DesktopRendererErrorPayload {
  source: "error_boundary" | "window_error" | "unhandled_rejection";
  message: string;
  stack?: string;
  label?: string;
  route?: string;
  errorId?: string;
}

export interface DesktopExportDiagnosticsInput {
  daemonFiles?: Array<{ name: string; content: string }>;
  clientErrors?: Array<{ ts: string; errorId: string; source: string; message: string; label?: string; route?: string; stack?: string }>;
}

export interface DesktopExportDiagnosticsResult {
  saved: boolean;
  path?: string;
  fileCount?: number;
}

export interface TomiaDesktopBridge {
  platform: string;
  appVersion?: string;
  connection: DesktopConnectionMeta;
  pickDirectory?: (defaultPath?: string) => Promise<string | null>;
  revealInFileManager?: (targetPath: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getUpdateState?: () => Promise<DesktopUpdateState | null>;
  checkForUpdates?: () => Promise<DesktopUpdateState | boolean>;
  downloadUpdate?: () => Promise<DesktopUpdateState | null>;
  installUpdate?: () => Promise<boolean>;
  onUpdateState?: (handler: (state: DesktopUpdateState) => void) => () => void;
  onOpenUpdateModal?: (handler: () => void) => () => void;
  setTheme?: (theme: "system" | "light" | "dark") => Promise<boolean>;
  openLogsDir?: () => Promise<boolean>;
  exportDiagnostics?: (input?: DesktopExportDiagnosticsInput) => Promise<DesktopExportDiagnosticsResult>;
  reportRendererError?: (payload: DesktopRendererErrorPayload) => Promise<boolean>;
  getDiagnosticsMeta?: () => Promise<DesktopDiagnosticsMeta | null>;
  notify: (payload: DesktopNotifyPayload) => Promise<boolean>;
  onFocusThread: (handler: (threadId: string) => void) => () => void;
  openConnectionManager: () => Promise<boolean>;
  switchConnection: (id: string, newWindow?: boolean) => Promise<boolean>;
  onConnectionStatus: (handler: (status: DesktopConnectionStatus) => void) => () => void;
}

export function openExternalUrl(url: string): void {
  const bridge = getDesktopBridge();
  if (bridge?.openExternal) {
    void bridge.openExternal(url).catch(() => undefined);
    return;
  }
  if (typeof window !== "undefined") window.open(url, "_blank", "noopener,noreferrer");
}

export function getDesktopBridge(): TomiaDesktopBridge | undefined {
  return (globalThis as { tomiaDesktop?: TomiaDesktopBridge }).tomiaDesktop;
}

export function isRemoteDesktop(): boolean {
  const kind = getDesktopBridge()?.connection.kind;
  return kind === "ssh" || kind === "https";
}

export async function pickDesktopDirectory(defaultPath?: string): Promise<string | null | undefined> {
  const bridge = getDesktopBridge();
  if (!bridge || bridge.connection.kind !== "local" || !bridge.pickDirectory) return undefined;
  return bridge.pickDirectory(defaultPath);
}

export function buildEventNotification(event: EventRecord, threadTitle?: string): DesktopNotifyPayload | undefined {
  const threadId = typeof event.payload.thread_id === "string" ? event.payload.thread_id : undefined;
  const title = threadTitle || textValue(event.payload.title) || "Tomia 会话";
  if (event.type === "approval.requested" || event.type === "approval.pending") {
    const action = approvalAction(event.payload);
    return { title: "Tomia 需要审批", body: action ? `${title}：${action}` : `${title} 等待审批`, ...(threadId ? { threadId } : {}) };
  }
  if (event.type === "thread.failed") {
    const error = textValue(event.payload.error) || textValue(event.payload.message);
    return { title: "Tomia 会话执行失败", body: error ? `${title}：${error}` : `${title} 执行失败`, ...(threadId ? { threadId } : {}) };
  }
  if (event.type === "collab.completed") return { title: "Tomia 多角色协作已完成", body: `${title} 已完成协作`, ...(threadId ? { threadId } : {}) };
  if (event.type === "collab.failed" || event.type === "collab.failed_delivery") return { title: "Tomia 多角色协作失败", body: `${title} 协作失败`, ...(threadId ? { threadId } : {}) };
  return undefined;
}

export function notifyDesktopEvent(event: EventRecord, threadTitle?: string): void {
  const bridge = getDesktopBridge();
  if (!bridge?.notify || typeof document === "undefined" || !document.hidden) return;
  const payload = buildEventNotification(event, threadTitle);
  if (payload) void bridge.notify(payload).catch(() => undefined);
}

export function bindDesktopFocusThread(onSelectThread: (threadId: string) => void): () => void {
  const bridge = getDesktopBridge();
  return bridge?.onFocusThread ? bridge.onFocusThread(onSelectThread) : () => undefined;
}

function approvalAction(payload: Record<string, unknown>): string | undefined {
  for (const key of ["command", "tool", "title", "kind"]) {
    const value = textValue(payload[key]);
    if (value) return value;
  }
  const detail = payload.detail;
  if (typeof detail !== "object" || detail === null) return undefined;
  const record = detail as Record<string, unknown>;
  for (const key of ["command", "cmd", "tool", "name", "title"]) {
    const value = textValue(record[key]);
    if (value) return value;
  }
  return undefined;
}

function textValue(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\s+/g, " ").trim();
  return text ? text.slice(0, 160) : undefined;
}
