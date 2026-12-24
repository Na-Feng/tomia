export type ConnectionKind = "local" | "ssh" | "https" | "lan";
export type ConnectionStatus = "idle" | "connecting" | "connected" | "reconnecting" | "error";

export interface LanRouteEndpoint {
  kind: "lan" | "tailscale";
  host: string;
  port: number;
  lastOkAt?: string;
}

export interface LanDiscoveredHost {
  hostId: string;
  displayName: string;
  host: string;
  port: number;
  certFingerprint: string;
  version: string;
  pairingActive: boolean;
}

interface ConnectionProfileBase {
  id: string;
  name: string;
  kind: ConnectionKind;
}

export interface LocalConnectionProfile extends ConnectionProfileBase {
  kind: "local";
  dataDir?: string;
}

export interface SshConnectionProfile extends ConnectionProfileBase {
  kind: "ssh";
  host: string;
  user?: string;
  port?: number;
  identityFile?: string;
  remoteProjectDir?: string;
  remoteWebPort?: number;
  token?: string;
}

export interface HttpsConnectionProfile extends ConnectionProfileBase {
  kind: "https";
  baseUrl: string;
  token?: string;
  allowInsecureHttp?: boolean;
}

export interface LanConnectionProfile extends ConnectionProfileBase {
  kind: "lan";
  hostId: string;
  host: string;
  port: number;
  deviceId: string;
  certFingerprint: string;
  routes: LanRouteEndpoint[];
  token?: string;
}

export type ConnectionProfile = LocalConnectionProfile | SshConnectionProfile | HttpsConnectionProfile | LanConnectionProfile;

export interface SafeConnectionSummary {
  id: string;
  name: string;
  kind: ConnectionKind;
  status: ConnectionStatus;
  detail?: string;
  error?: string;
  hasToken: boolean;
  hostId?: string;
  certFingerprint?: string;
  routes?: LanRouteEndpoint[];
}

export interface DaemonReadyInfo {
  url: string;
  port: number;
  host: string;
  token: string;
  socket: string;
  pid: number;
  data_dir: string;
}

export interface WindowConnectionMeta {
  id: string;
  name: string;
  kind: ConnectionKind;
}

export interface DesktopNotifyPayload {
  title: string;
  body: string;
  threadId?: string;
  runId?: string;
  taskId?: string;
}

export interface DesktopFocusTarget {
  threadId?: string;
  runId?: string;
  taskId?: string;
}

export type DesktopAttentionLevel = "informational" | "critical" | null;

export type DesktopThemeMode = "system" | "light" | "dark";

export type DesktopUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "downloaded"
  | "installing"
  | "unsupported"
  | "error";

export interface DesktopUpdateProgress {
  percent: number;
  transferred: number;
  total: number;
  bytesPerSecond: number;
}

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

export interface TrayPopoverState {
  appVersion: string;
  theme: DesktopThemeMode;
  resolvedTheme: "light" | "dark";
  localStatus: ConnectionStatus;
  localPort?: number;
  localHost?: string;
  hasLocalUrl: boolean;
  restarting: boolean;
  connections: SafeConnectionSummary[];
  repoUrl: string;
  update?: {
    phase: DesktopUpdatePhase;
    latestVersion?: string;
    percent?: number;
  };
}

export interface DesktopDiagnosticsMeta {
  appVersion: string;
  isPackaged: boolean;
  platform: string;
  arch: string;
  osRelease: string;
  electronVersion: string;
  nodeVersion: string;
  connectionKind: ConnectionKind;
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
