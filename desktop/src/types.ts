export type ConnectionKind = "local" | "ssh" | "https";
export type ConnectionStatus = "idle" | "connecting" | "connected" | "reconnecting" | "error";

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

export type ConnectionProfile = LocalConnectionProfile | SshConnectionProfile | HttpsConnectionProfile;

export interface SafeConnectionSummary {
  id: string;
  name: string;
  kind: ConnectionKind;
  status: ConnectionStatus;
  detail?: string;
  error?: string;
  hasToken: boolean;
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
}

export type DesktopThemeMode = "system" | "light" | "dark";

export type DesktopUpdatePhase =
  | "idle"
  | "checking"
  | "available"
  | "up-to-date"
  | "downloading"
  | "downloaded"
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
}
