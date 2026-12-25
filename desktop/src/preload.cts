import type { ConnectionKind, DesktopAttentionLevel, DesktopFocusTarget, DesktopNotifyPayload } from "./types";

const { contextBridge, ipcRenderer } = require("electron");

function argumentValue(name: string, encoded = false): string {
  const prefix = `--${name}=`;
  const raw = process.argv.find((item) => item.startsWith(prefix));
  if (!raw) return "";
  const value = raw.slice(prefix.length);
  return encoded ? decodeURIComponent(value) : value;
}

function connectionKind(value: string): ConnectionKind {
  return value === "ssh" || value === "https" || value === "lan" ? value : "local";
}

const kind = connectionKind(argumentValue("tomia-conn-kind"));
const appVersion = argumentValue("tomia-app-version", true) || undefined;
const isPackaged = argumentValue("tomia-app-packaged") === "1";
const workspaceTab = argumentValue("tomia-workspace-tab") === "1";
const connection = {
  id: argumentValue("tomia-conn-id", true) || "local",
  name: argumentValue("tomia-conn-name", true) || "本机",
  kind,
};

const localApi = kind === "local" ? {
  pickDirectory: (defaultPath?: string) => ipcRenderer.invoke("desktop:pick-directory", defaultPath),
  revealInFileManager: (targetPath: string) => ipcRenderer.invoke("desktop:reveal-path", targetPath),
  pet: {
    getPref: () => ipcRenderer.invoke("desktop:pet-get-pref"),
    setEnabled: (enabled: boolean) => ipcRenderer.invoke("desktop:pet-set-enabled", enabled),
    setQuiet: (quiet: boolean) => ipcRenderer.invoke("desktop:pet-set-quiet", quiet),
    resetPosition: () => ipcRenderer.invoke("desktop:pet-reset-position"),
    reportStatus: (snapshot: unknown) => ipcRenderer.send("desktop:pet-status", snapshot),
  },
  connections: {
    list: () => ipcRenderer.invoke("manager:list"),
    save: (input: unknown) => ipcRenderer.invoke("manager:save", input),
    remove: (id: string) => ipcRenderer.invoke("manager:remove", id),
    test: (input: unknown) => ipcRenderer.invoke("manager:test", input),
    pairLan: (input: unknown) => ipcRenderer.invoke("manager:pair-lan", input),
    scanLan: () => ipcRenderer.invoke("manager:scan-lan"),
    open: (id: string, newWindow = false) => ipcRenderer.invoke("manager:open", id, newWindow),
    disconnect: (id: string) => ipcRenderer.invoke("manager:disconnect", id),
    restartLocal: () => ipcRenderer.invoke("manager:restart-local"),
    onStatesChanged: (handler: (summaries: unknown) => void) => {
      const listener = (_event: object, summaries: unknown) => handler(summaries);
      ipcRenderer.on("manager:states-changed", listener);
      return () => ipcRenderer.removeListener("manager:states-changed", listener);
    },
  },
} : {};

contextBridge.exposeInMainWorld("tomiaDesktop", {
  platform: process.platform,
  ...(appVersion ? { appVersion } : {}),
  isPackaged,
  workspaceTab,
  connection,
  pet: { reportStatus: (snapshot: unknown) => ipcRenderer.send("desktop:pet-status", snapshot) },
  ...localApi,
  openExternal: (url: string) => ipcRenderer.invoke("desktop:open-external", url),
  getUpdateState: () => ipcRenderer.invoke("desktop:update-get-state"),
  checkForUpdates: () => ipcRenderer.invoke("desktop:check-for-updates"),
  downloadUpdate: () => ipcRenderer.invoke("desktop:download-update"),
  installUpdate: () => ipcRenderer.invoke("desktop:install-update"),
  setUpdateAutoDownload: (enabled: boolean) => ipcRenderer.invoke("desktop:update-set-auto-download", enabled),
  onUpdateState: (handler: (state: unknown) => void) => {
    const listener = (_event: object, state: unknown) => handler(state);
    ipcRenderer.on("desktop:update-state", listener);
    return () => ipcRenderer.removeListener("desktop:update-state", listener);
  },
  onOpenUpdateModal: (handler: () => void) => {
    const listener = () => handler();
    ipcRenderer.on("desktop:open-update-modal", listener);
    return () => ipcRenderer.removeListener("desktop:open-update-modal", listener);
  },
  onOpenRemoteSettings: (handler: () => void) => {
    const listener = () => handler();
    ipcRenderer.on("desktop:open-remote-settings", listener);
    return () => ipcRenderer.removeListener("desktop:open-remote-settings", listener);
  },
  setTheme: (theme: "system" | "light" | "dark") => ipcRenderer.invoke("desktop:set-theme", theme),
  openLogsDir: () => ipcRenderer.invoke("desktop:open-logs-dir"),
  exportDiagnostics: (input?: unknown) => ipcRenderer.invoke("desktop:export-diagnostics", input),
  reportRendererError: (payload: unknown) => ipcRenderer.invoke("desktop:report-renderer-error", payload),
  getDiagnosticsMeta: () => ipcRenderer.invoke("desktop:get-diagnostics-meta"),
  notify: (payload: DesktopNotifyPayload) => ipcRenderer.invoke("desktop:notify", payload),
  requestAttention: (level: DesktopAttentionLevel) => ipcRenderer.invoke("desktop:request-attention", level),
  setBadge: (count: number) => ipcRenderer.invoke("desktop:set-badge", count),
  openNotificationSettings: () => ipcRenderer.invoke("desktop:open-notification-settings"),
  onFocusThread: (handler: (threadId: string) => void) => {
    const listener = (_event: object, threadId: string) => handler(threadId);
    ipcRenderer.on("desktop:focus-thread", listener);
    return () => ipcRenderer.removeListener("desktop:focus-thread", listener);
  },
  onFocusTarget: (handler: (target: DesktopFocusTarget) => void) => {
    const listener = (_event: object, target: DesktopFocusTarget) => handler(target);
    ipcRenderer.on("desktop:focus-target", listener);
    return () => ipcRenderer.removeListener("desktop:focus-target", listener);
  },
  openConnectionManager: () => ipcRenderer.invoke("desktop:open-connection-manager"),
  switchConnection: (id: string, newWindow?: boolean) => ipcRenderer.invoke("desktop:switch-connection", id, newWindow),
  onConnectionStatus: (handler: (status: unknown) => void) => {
    const listener = (_event: object, status: unknown) => handler(status);
    ipcRenderer.on("desktop:connection-status", listener);
    return () => ipcRenderer.removeListener("desktop:connection-status", listener);
  },
});
