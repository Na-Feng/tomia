import type { EventRecord } from "../types.js";
import { classifyNotificationEvent, dispatchNotificationEvent, type NotificationEventContext } from "./notifications.js";

export type DesktopConnectionKind = "local" | "ssh" | "https" | "lan";
export type DesktopConnectionMeta = { id: string; name: string; kind: DesktopConnectionKind };
export type DesktopNotifyPayload = { title: string; body: string; threadId?: string; runId?: string; taskId?: string };
export type DesktopFocusTarget = { threadId?: string; runId?: string; taskId?: string };
export type DesktopAttentionLevel = "informational" | "critical" | null;
export type DesktopConnectionStatus = { id: string; state: "idle" | "connecting" | "connected" | "reconnecting" | "error"; error?: string };
export type DesktopUpdatePhase = "idle" | "checking" | "available" | "up-to-date" | "downloading" | "downloaded" | "installing" | "unsupported" | "error";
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
  autoDownload: boolean;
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

export interface DesktopConnectionSummary {
  id: string;
  name: string;
  kind: DesktopConnectionKind;
  status: "idle" | "connecting" | "connected" | "reconnecting" | "error";
  detail?: string;
  error?: string;
  hasToken: boolean;
  hostId?: string;
  certFingerprint?: string;
  routes?: Array<{ kind: "lan" | "tailscale"; host: string; port: number; lastOkAt?: string }>;
}

export interface DesktopLanDiscoveredHost {
  hostId: string;
  displayName: string;
  host: string;
  port: number;
  certFingerprint: string;
  version: string;
  pairingActive: boolean;
  pairedConnectionId?: string;
}

export interface DesktopConnectionsBridge {
  list: () => Promise<DesktopConnectionSummary[]>;
  save: (input: Record<string, unknown>) => Promise<boolean>;
  remove: (id: string) => Promise<boolean>;
  test: (input: Record<string, unknown>) => Promise<{ ok?: boolean; latencyMs: number }>;
  pairLan: (input: Record<string, unknown>) => Promise<{ name: string; id: string }>;
  scanLan: () => Promise<DesktopLanDiscoveredHost[]>;
  open: (id: string, newWindow?: boolean) => Promise<boolean>;
  disconnect: (id: string) => Promise<boolean>;
  restartLocal: () => Promise<boolean>;
  onStatesChanged: (handler: (summaries: DesktopConnectionSummary[]) => void) => () => void;
}

export interface DesktopPetPref {
  enabled: boolean;
  quiet: boolean;
  alwaysOnTop: boolean;
  x?: number;
  y?: number;
}

export interface DesktopPetStatusSnapshot {
  runningCount: number;
  waitingCount: number;
  unreadCount: number;
  errorCount: number;
  headline?: string;
  targetThreadId?: string;
  targetTitle?: string;
  disconnected?: boolean;
}

export interface DesktopPetBridge {
  getPref?: () => Promise<DesktopPetPref>;
  setEnabled?: (enabled: boolean) => Promise<DesktopPetPref>;
  setQuiet?: (quiet: boolean) => Promise<DesktopPetPref>;
  resetPosition?: () => Promise<DesktopPetPref>;
  reportStatus: (snapshot: DesktopPetStatusSnapshot) => void;
}

export interface TomiaDesktopBridge {
  platform: string;
  appVersion?: string;
  isPackaged?: boolean;
  workspaceTab?: boolean;
  connection: DesktopConnectionMeta;
  connections?: DesktopConnectionsBridge;
  pet?: DesktopPetBridge;
  pickDirectory?: (defaultPath?: string) => Promise<string | null>;
  revealInFileManager?: (targetPath: string) => Promise<boolean>;
  openExternal: (url: string) => Promise<boolean>;
  getUpdateState?: () => Promise<DesktopUpdateState | null>;
  checkForUpdates?: () => Promise<DesktopUpdateState | boolean>;
  downloadUpdate?: () => Promise<DesktopUpdateState | null>;
  installUpdate?: () => Promise<boolean>;
  setUpdateAutoDownload?: (enabled: boolean) => Promise<DesktopUpdateState | null>;
  onUpdateState?: (handler: (state: DesktopUpdateState) => void) => () => void;
  onOpenUpdateModal?: (handler: () => void) => () => void;
  onOpenRemoteSettings?: (handler: () => void) => () => void;
  setTheme?: (theme: "system" | "light" | "dark") => Promise<boolean>;
  openLogsDir?: () => Promise<boolean>;
  exportDiagnostics?: (input?: DesktopExportDiagnosticsInput) => Promise<DesktopExportDiagnosticsResult>;
  reportRendererError?: (payload: DesktopRendererErrorPayload) => Promise<boolean>;
  getDiagnosticsMeta?: () => Promise<DesktopDiagnosticsMeta | null>;
  notify: (payload: DesktopNotifyPayload) => Promise<boolean>;
  requestAttention?: (level: DesktopAttentionLevel) => Promise<boolean>;
  setBadge?: (count: number) => Promise<boolean>;
  openNotificationSettings?: () => Promise<boolean>;
  onFocusThread: (handler: (threadId: string) => void) => () => void;
  onFocusTarget?: (handler: (target: DesktopFocusTarget) => void) => () => void;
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
  return kind === "ssh" || kind === "https" || kind === "lan";
}

export async function pickDesktopDirectory(defaultPath?: string): Promise<string | null | undefined> {
  const bridge = getDesktopBridge();
  if (!bridge || bridge.connection.kind !== "local" || !bridge.pickDirectory) return undefined;
  return bridge.pickDirectory(defaultPath);
}

export function buildEventNotification(event: EventRecord, threadTitle?: string, taskTitle?: string): DesktopNotifyPayload | undefined {
  return classifyNotificationEvent(event, {
    ...(threadTitle ? { threadTitle } : {}),
    ...(taskTitle ? { taskTitle } : {}),
  })?.payload;
}

export function notifyDesktopEvent(
  event: EventRecord,
  context?: string | NotificationEventContext,
  onClickTarget?: (target: DesktopFocusTarget) => void,
): void {
  const normalized = typeof context === "string" ? { threadTitle: context } : (context ?? {});
  dispatchNotificationEvent(event, normalized, onClickTarget ? { onClickTarget } : {});
}

export function bindDesktopFocusTarget(onTarget: (target: DesktopFocusTarget) => void): () => void {
  const bridge = getDesktopBridge();
  if (bridge?.onFocusTarget) return bridge.onFocusTarget(onTarget);
  if (bridge?.onFocusThread) return bridge.onFocusThread((threadId) => onTarget({ threadId }));
  return () => undefined;
}
